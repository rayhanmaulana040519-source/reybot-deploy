"""REYBOT — the per-candle trigger for XAUUSDc (MT5 HFM cent).

One job: read the M1 candle that just closed and answer with a side for the
candle that opens now, or with the code that says why not. Every rule is
arithmetic on candles the terminal already delivered, so the same inputs always
answer the same way and a refusal is a code (`DOJI_BLOCK`, `M5_TREND_BLOCK`, …)
rather than a silent skip.

The rules, in the order the adapter asks for them:

  1. warm-up: fewer closed M1/M5 candles than the EMA, RSI and ATR need.
  2. direction: the last CLOSED M1 candle — its open-to-close direction is the
     candidate side for the candle now opening. A flat candle is refused.
  3. fast trend: the candle's close must sit on the EMA9-of-M5 side the side
     needs — above it for a BUY, below it for a SELL. That is the one trend
     filter: no slow EMA, no multi-timeframe alignment. A slope check on the
     EMA exists but is off by default (`m5_use_slope`).
  4. candle quality: body / total range of that M1 candle must reach
     `min_body_ratio` (0.35), so a doji or a needle both ways is never an entry.
  5. momentum: RSI(7) on closed M1 candles must already lean the side's way
     (>= 50 for a BUY, <= 50 for a SELL) without being saturated (beyond 85 /
     below 15, a candle that has already spent its move).
  6. range: the 14-bar M1 range must reach `min_atr_points`, so the target is
     reachable inside the candle's own noise.

A position may be scaled into only while the book has room, at least
`min_distance_points` (25) away from the last entry, and never twice on the
same candle.

`opposite_engulfing` answers the exit side: the last closed M1 candle
swallowing the one before it in the opposite direction, the early cut-loss
signal that closes the minus or thin part of the book before the hard stop.
"""

from __future__ import annotations

from typing import Any, Sequence

DEFAULTS: dict[str, Any] = {
    "min_atr_points": 12,
    "m5_fast_ema": 9,
    "m5_use_slope": False,
    "m5_min_slope_points": 0.0,
    "rsi_period": 7,
    "rsi_buy_min": 50.0,
    "rsi_sell_max": 50.0,
    "rsi_overbought": 85.0,
    "rsi_oversold": 15.0,
    "min_body_ratio": 0.35,
}

PYRAMID_DEFAULTS: dict[str, Any] = {
    "enabled": True,
    "max_positions": 3,
    "min_distance_points": 25.0,
    "require_first_in_profit": False,
}


def setting(cfg: dict[str, Any] | None, name: str) -> Any:
    if cfg and name in cfg and cfg[name] is not None:
        return cfg[name]
    return DEFAULTS[name]


def ema(values: Sequence[float], period: int) -> list[float]:
    """The whole EMA series, seeded with the first value (a candle series)."""
    if not values or period <= 0:
        return []
    k = 2.0 / (period + 1.0)
    out = [float(values[0])]
    for value in values[1:]:
        out.append(out[-1] + k * (float(value) - out[-1]))
    return out


def body_ratio(bar: Any) -> float:
    """body / total range of one candle: 0 is a doji, 1 is a marubozu."""
    high = float(bar["high"])
    low = float(bar["low"])
    span = high - low
    if span <= 0:
        return 0.0
    return abs(float(bar["close"]) - float(bar["open"])) / span


def rsi(closes: Sequence[float], period: int = 7) -> float:
    """Wilder's RSI on closed candles; 50 when there is nothing to measure."""
    if len(closes) <= period:
        return 50.0
    gains = 0.0
    losses = 0.0
    for i in range(-period, 0):
        change = float(closes[i]) - float(closes[i - 1])
        if change >= 0:
            gains += change
        else:
            losses -= change
    if losses == 0:
        return 100.0
    rs = (gains / period) / (losses / period)
    return 100.0 - (100.0 / (1.0 + rs))


def m5_side(
    m5_closes: Sequence[float],
    price: float,
    fast: int = 9,
    use_slope: bool = False,
    min_slope_points: float = 0.0,
    point: float = 0.01,
) -> tuple[str, dict[str, float]]:
    """UP, DOWN or FLAT from one price against the fast EMA of the closed M5
    candles. `price` is the M1 close the entry would ride; the one trend filter
    is which side of the EMA it is on. With `use_slope` on, the EMA must also
    lean the same way by at least `min_slope_points`."""
    if len(m5_closes) < fast + 2:
        return "FLAT", {"ema": 0.0, "slope_points": 0.0}
    series = ema(list(m5_closes), fast)
    if len(series) < 2:
        return "FLAT", {"ema": 0.0, "slope_points": 0.0}
    now = series[-1]
    slope_points = (series[-1] - series[-2]) / point if point else 0.0
    detail = {"ema": now, "slope_points": slope_points}
    if use_slope and abs(slope_points) < min_slope_points:
        return "FLAT", detail
    if price > now and (not use_slope or slope_points > 0):
        return "UP", detail
    if price < now and (not use_slope or slope_points < 0):
        return "DOWN", detail
    return "FLAT", detail


def predict(
    m1_rates: Sequence[Any] | None,
    m5_rates: Sequence[Any] | None,
    point: float,
    cfg: dict[str, Any] | None = None,
    pyramid: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """The side for the M1 candle now opening, or the reason there is none.

    `m1_rates` and `m5_rates` are the terminal's own rows, whose last row is
    the candle still forming; every read here is on the closed candles before
    it, so an answer never changes while the candle it came from runs."""
    if not m1_rates or not m5_rates \
            or len(m1_rates) < 46 or len(m5_rates) < int(setting(cfg, "m5_fast_ema")) + 6:
        return {"side": None, "reason": "WARMUP", "quality": {}}

    m1_closed = m1_rates[:-1]
    closes = [float(r["close"]) for r in m1_closed]
    highs = [float(r["high"]) for r in m1_closed]
    lows = [float(r["low"]) for r in m1_closed]
    last = m1_closed[-1]
    open_ = float(last["open"])
    close = closes[-1]

    side = "BUY" if close > open_ else "SELL" if close < open_ else None
    if side is None:
        return {"side": None, "reason": "FLAT_CANDLE", "quality": {}}

    quality: dict[str, Any] = {"candle_close": round(close, 2)}

    body = body_ratio(last)
    quality["body_ratio"] = round(body, 3)
    if body < float(setting(cfg, "min_body_ratio")):
        return {"side": None, "reason": "DOJI_BLOCK", "quality": quality}

    trend, trend_detail = m5_side(
        [float(r["close"]) for r in m5_rates[:-1]],
        close,
        int(setting(cfg, "m5_fast_ema")),
        bool(setting(cfg, "m5_use_slope")),
        float(setting(cfg, "m5_min_slope_points")),
        point,
    )
    quality["trend"] = trend
    quality["trend_ema"] = round(trend_detail.get("ema", 0.0), 2)
    quality["trend_slope_points"] = round(trend_detail.get("slope_points", 0.0), 1)
    if (side == "BUY" and trend != "UP") or (side == "SELL" and trend != "DOWN"):
        return {"side": None, "reason": "M5_TREND_BLOCK", "quality": quality}

    atr_points = sum(highs[i] - lows[i] for i in range(-14, 0)) / 14.0 / point
    quality["atr_points"] = round(atr_points, 1)
    if atr_points < float(setting(cfg, "min_atr_points")):
        return {"side": None, "reason": "ATR_BLOCK", "quality": quality}

    value = rsi(closes, int(setting(cfg, "rsi_period")))
    quality["rsi"] = round(value, 1)
    if side == "BUY":
        if value < float(setting(cfg, "rsi_buy_min")):
            return {"side": None, "reason": "RSI_BLOCK", "quality": quality}
        if value > float(setting(cfg, "rsi_overbought")):
            return {"side": None, "reason": "RSI_EXTREME", "quality": quality}
    else:
        if value > float(setting(cfg, "rsi_sell_max")):
            return {"side": None, "reason": "RSI_BLOCK", "quality": quality}
        if value < float(setting(cfg, "rsi_oversold")):
            return {"side": None, "reason": "RSI_EXTREME", "quality": quality}

    quality["points_from_open"] = round((close - open_) / point, 1)
    return {"side": side, "reason": "PREDICT_" + side, "quality": quality}


def opposite_engulfing(m1_rates: Sequence[Any], side: str) -> bool:
    """Whether the last closed M1 candle swallowed the one before it against
    `side` — a full-bodied opposite candle, the early cut-loss signal."""
    if len(m1_rates) < 3:
        return False
    prev, last = m1_rates[-3], m1_rates[-2]
    p_top = max(float(prev["open"]), float(prev["close"]))
    p_bot = min(float(prev["open"]), float(prev["close"]))
    l_open = float(last["open"])
    l_close = float(last["close"])
    if l_close == l_open or p_top <= p_bot:
        return False
    if l_close > l_open:
        engulf = l_open <= p_bot and l_close >= p_top
        return bool(engulf) and side == "SELL"
    engulf = l_open >= p_top and l_close <= p_bot
    return bool(engulf) and side == "BUY"


def can_pyramid(
    positions: Sequence[dict[str, Any]] | None,
    side: str,
    price: float,
    point: float,
    pyramid: dict[str, Any] | None = None,
    candle_time: float = 0.0,
) -> tuple[bool, str]:
    """Whether one more 0.01 lot may join the book, and why not if not."""
    cfg = dict(PYRAMID_DEFAULTS)
    if pyramid:
        cfg.update(pyramid)
    if not cfg.get("enabled", True):
        return False, "PYRAMID_DISABLED"
    if not positions:
        return False, "NO_BASE_POSITION"
    if len(positions) >= int(cfg.get("max_positions", 3)):
        return False, "MAX_POSITIONS"
    base = positions[0]
    if str(base.get("side")) != side:
        return False, "SIDE_MISMATCH"
    if bool(cfg.get("require_first_in_profit", False)):
        working = float(base.get("profit") or 0) > 0
        opened = float(base.get("open") or 0)
        stop = float(base.get("sl") or 0)
        at_breakeven = (stop >= opened) if side == "BUY" else (stop > 0 and stop <= opened)
        if not (working or at_breakeven):
            return False, "BASE_NOT_IN_PROFIT"
    last = positions[-1]
    distance_points = abs(float(price) - float(last.get("open") or 0)) / point
    if distance_points < float(cfg.get("min_distance_points", 25)):
        return False, "TOO_CLOSE"
    last_candle = float(last.get("time") or last.get("candle_time") or 0)
    if candle_time and last_candle and last_candle == float(candle_time):
        return False, "SAME_CANDLE"
    return True, "PYRAMID_OK"
