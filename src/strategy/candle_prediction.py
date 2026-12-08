"""REYBOT — the candle prediction engine for XAUUSDc (MT5 HFM cent).

One job: turn the last few M1 and M5 candles into a side, or into the reason
there is no side. Every rule here is arithmetic on candles the terminal already
delivered, so the same inputs always answer the same way and a refusal is a code
(`DOJI_BLOCK`, `M5_TREND_BLOCK`, …) rather than a silent skip.

The rules, in the order the adapter asks for them:

  1. warm-up: fewer M1/M5 candles than the EMA and RSI need.
  2. breakout: the last M1 close left the range of the previous `breakout_bars`.
  3. M5 trend: EMA9 against EMA21 plus the slope of EMA9, on the last closed M5
     candle. A BUY needs UP, a SELL needs DOWN; FLAT blocks both.
  4. candle quality: body / total range of that M1 candle must reach
     `min_body_ratio` (0.45), so a doji or an indecision bar is never an entry.
  5. momentum: micro RSI(14) on M1 and the push of the close away from the
     candle's midpoint, so the entry needs thrust and not only a poke through.
  6. range: the 14-bar M1 range must reach `min_atr_points`.

A position may be scaled into only while the base position is working (in profit
or already at breakeven), in the same direction as the trend, at least
`min_distance_points` away from the last entry, and never on the candle that
opened it.
"""

from __future__ import annotations

from typing import Any, Iterable, Sequence

DEFAULTS: dict[str, Any] = {
    "breakout_bars": 10,
    "min_atr_points": 12,
    "m5_fast_ema": 9,
    "m5_slow_ema": 21,
    "m5_require_cross": True,
    "m5_min_slope_points": 0.0,
    "rsi_period": 14,
    "rsi_buy_min": 52.0,
    "rsi_sell_max": 48.0,
    "min_body_ratio": 0.45,
    "min_push_ratio": 0.25,
}

PYRAMID_DEFAULTS: dict[str, Any] = {
    "enabled": True,
    "max_positions": 3,
    "min_distance_points": 70.0,
    "require_first_in_profit": True,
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


def rsi(closes: Sequence[float], period: int = 14) -> float:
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


def m5_trend(
    m5_closes: Sequence[float],
    fast: int = 9,
    slow: int = 21,
    min_slope_points: float = 0.0,
    point: float = 0.01,
    require_cross: bool = True,
) -> tuple[str, dict[str, float]]:
    """UP, DOWN or FLAT from the last two closed M5 candles' EMAs.

    `require_cross` is the slow gate: with it off, the fast EMA's own slope and
    the price on the fast EMA's side decide, which is the light reading the
    operator asked for."""
    if len(m5_closes) < slow + 2:
        return "FLAT", {"fast": 0.0, "slow": 0.0, "slope_points": 0.0}
    fast_series = ema(list(m5_closes)[:-1], fast)
    slow_series = ema(list(m5_closes)[:-1], slow)
    if len(fast_series) < 2 or len(slow_series) < 2:
        return "FLAT", {"fast": 0.0, "slow": 0.0, "slope_points": 0.0}
    fast_now = fast_series[-1]
    slow_now = slow_series[-1]
    slope = fast_series[-1] - fast_series[-2]
    slope_points = slope / point if point else 0.0
    price = float(m5_closes[-2])
    detail = {
        "fast": fast_now,
        "slow": slow_now,
        "slope_points": slope_points,
    }
    if not require_cross:
        if slope_points > min_slope_points and price >= fast_now:
            return "UP", detail
        if slope_points < -min_slope_points and price <= fast_now:
            return "DOWN", detail
        return "FLAT", detail
    if fast_now > slow_now and slope_points > min_slope_points:
        return "UP", detail
    if fast_now < slow_now and slope_points < -min_slope_points:
        return "DOWN", detail
    return "FLAT", detail


def predict(
    m1_rates: Sequence[Any] | None,
    m5_rates: Sequence[Any] | None,
    point: float,
    cfg: dict[str, Any] | None = None,
    pyramid: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """The side for the next M1 candle, or the reason there is none.

    `m1_rates` and `m5_rates` are the terminal's own rows (the last row may be
    the candle still forming, so M5 is read up to the last closed one)."""
    span = int(setting(cfg, "breakout_bars"))
    if not m1_rates or not m5_rates or len(m1_rates) < span + 25 or len(m5_rates) < 30:
        return {"side": None, "reason": "WARMUP", "quality": {}}

    highs = [float(r["high"]) for r in m1_rates]
    lows = [float(r["low"]) for r in m1_rates]
    closes = [float(r["close"]) for r in m1_rates]
    last = m1_rates[-1]
    close = closes[-1]

    prior_high = max(highs[-(span + 1):-1])
    prior_low = min(lows[-(span + 1):-1])
    side = "BUY" if close > prior_high else "SELL" if close < prior_low else None
    if side is None:
        return {"side": None, "reason": "NO_BREAKOUT", "quality": {}}

    atr_points = sum(highs[i] - lows[i] for i in range(-14, 0)) / 14.0 / point
    if atr_points < float(setting(cfg, "min_atr_points")):
        return {"side": None, "reason": "ATR_BLOCK", "quality": {"atr_points": atr_points}}

    trend, trend_detail = m5_trend(
        [float(r["close"]) for r in m5_rates],
        int(setting(cfg, "m5_fast_ema")),
        int(setting(cfg, "m5_slow_ema")),
        float(setting(cfg, "m5_min_slope_points")),
        point,
        bool(setting(cfg, "m5_require_cross")),
    )
    quality: dict[str, Any] = {
        "atr_points": round(atr_points, 1),
        "trend": trend,
        "trend_fast": round(trend_detail.get("fast", 0.0), 2),
        "trend_slow": round(trend_detail.get("slow", 0.0), 2),
        "trend_slope_points": round(trend_detail.get("slope_points", 0.0), 1),
    }
    if (side == "BUY" and trend != "UP") or (side == "SELL" and trend != "DOWN"):
        return {"side": None, "reason": "M5_TREND_BLOCK", "quality": quality}

    body = body_ratio(last)
    quality["body_ratio"] = round(body, 3)
    if body < float(setting(cfg, "min_body_ratio")):
        return {"side": None, "reason": "DOJI_BLOCK", "quality": quality}

    value = rsi(closes, int(setting(cfg, "rsi_period")))
    quality["rsi"] = round(value, 1)
    if side == "BUY" and value < float(setting(cfg, "rsi_buy_min")):
        return {"side": None, "reason": "RSI_BLOCK", "quality": quality}
    if side == "SELL" and value > float(setting(cfg, "rsi_sell_max")):
        return {"side": None, "reason": "RSI_BLOCK", "quality": quality}

    high = float(last["high"])
    low = float(last["low"])
    candle_range = high - low
    push = abs(close - (high + low) / 2.0) / candle_range if candle_range > 0 else 0.0
    quality["push_ratio"] = round(push, 3)
    pushing = (close > (high + low) / 2.0) if side == "BUY" else (close < (high + low) / 2.0)
    if not pushing or push < float(setting(cfg, "min_push_ratio")):
        return {"side": None, "reason": "PUSH_BLOCK", "quality": quality}

    quality["breakout_points"] = round(
        (close - prior_high) / point if side == "BUY" else (prior_low - close) / point, 1
    )
    return {"side": side, "reason": "PREDICT_" + side, "quality": quality}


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
    if bool(cfg.get("require_first_in_profit", True)):
        working = float(base.get("profit") or 0) > 0
        opened = float(base.get("open") or 0)
        stop = float(base.get("sl") or 0)
        at_breakeven = (stop >= opened) if side == "BUY" else (stop > 0 and stop <= opened)
        if not (working or at_breakeven):
            return False, "BASE_NOT_IN_PROFIT"
    last = positions[-1]
    distance_points = abs(float(price) - float(last.get("open") or 0)) / point
    if distance_points < float(cfg.get("min_distance_points", 70)):
        return False, "TOO_CLOSE"
    last_candle = float(last.get("time") or last.get("candle_time") or 0)
    if candle_time and last_candle and last_candle == float(candle_time):
        return False, "SAME_CANDLE"
    return True, "PYRAMID_OK"
