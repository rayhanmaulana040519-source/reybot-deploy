"""REYBOT — the two-sided per-candle trigger for XAUUSDc (MT5 HFM cent).

One job: read the M1 candle that just closed and answer with a side for the
candle that opens now, or with the code that says why not. The side is never
locked to one direction: both a trend continuation and a bounce from
exhaustion can call either BUY or SELL, so a falling M5 cannot veto a BUY
forever.

The rules, in the order the adapter asks for them:

  1. warm-up: fewer closed M1/M5 candles than the EMA, RSI and ATR need.
  2. the candidate side, from the last CLOSED M1 candle, one of two paths:

       a) trend follow: a bullish candle closing above the fast EMA of M1
          while the fast EMA of M5 is rising is a BUY; the mirrored bearish
          pair is a SELL.
       b) bounce / micro reversal: RSI(7) on closed M1 candles touched the
          sold-out zone (<= rsi_bounce_buy_max, 30) within the last three
          closed candles and the new candle is green and closes above the
          previous candle's open — a bullish engulfing or a long lower-wick
          rejection both qualify. The mirrored sold-out-at-the-top pair is a
          SELL. This path needs no EMA agreement at all.

  3. candle quality: the trend path asks body / range >= min_body_ratio
     (0.35); the bounce path asks instead for the engulfing body or the
     rejection wick itself, so a hammer is not thrown away for being light.
  4. exhaustion guard (trend path only): RSI(7) beyond 85 must not be chased
     long, below 15 must not be chased short — a move that already spent
     itself is the bounce path's job, not the trend path's.
  5. range: the 14-bar M1 range must reach `min_atr_points`, so the target is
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
    "m1_fast_ema": 9,
    "m5_fast_ema": 9,
    "m5_min_slope_points": 0.0,
    "rsi_period": 7,
    "rsi_overbought": 85.0,
    "rsi_oversold": 15.0,
    "rsi_bounce_buy_max": 30.0,
    "rsi_bounce_sell_min": 70.0,
    "min_body_ratio": 0.35,
    "min_rejection_wick": 0.5,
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


def wick_ratios(bar: Any) -> tuple[float, float]:
    """(upper wick, lower wick) as a share of the candle's total range."""
    high = float(bar["high"])
    low = float(bar["low"])
    span = high - low
    if span <= 0:
        return 0.0, 0.0
    top = max(float(bar["open"]), float(bar["close"]))
    bottom = min(float(bar["open"]), float(bar["close"]))
    return (high - top) / span, (bottom - low) / span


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
    prev = m1_closed[-2]
    open_ = float(last["open"])
    close = closes[-1]
    high = highs[-1]
    low = lows[-1]
    candle_range = high - low

    quality: dict[str, Any] = {"candle_close": round(close, 2)}

    # the two paths are evaluated symmetrically, whichever side they call
    ema9_m1 = ema(closes, int(setting(cfg, "m1_fast_ema")))
    m5_closes = [float(r["close"]) for r in m5_rates[:-1]]
    ema9_m5 = ema(m5_closes, int(setting(cfg, "m5_fast_ema")))
    ema9_m1_now = ema9_m1[-1] if ema9_m1 else 0.0
    ema9_m5_now = ema9_m5[-1] if ema9_m5 else 0.0
    slope_m5_points = ((ema9_m5[-1] - ema9_m5[-2]) / point) if len(ema9_m5) > 1 and point else 0.0
    quality["m1_ema9"] = round(ema9_m1_now, 2)
    quality["m5_ema9"] = round(ema9_m5_now, 2)
    quality["m5_slope_points"] = round(slope_m5_points, 1)

    side: str | None = None
    path = ""
    min_slope = float(setting(cfg, "m5_min_slope_points"))
    if close > open_ and close > ema9_m1_now and slope_m5_points > min_slope:
        side, path = "BUY", "TREND_FOLLOW"
    elif close < open_ and close < ema9_m1_now and slope_m5_points < -min_slope:
        side, path = "SELL", "TREND_FOLLOW"

    if side is None:
        # the bounce path: exhaustion in the sold-out or bought-out zone, then
        # a candle that closes back over the previous one's open
        wick_up, wick_dn = wick_ratios(last)
        p_open = float(prev["open"])
        p_top = max(float(prev["open"]), float(prev["close"]))
        p_bot = min(float(prev["open"]), float(prev["close"]))
        bull_engulf = close > open_ and open_ <= p_bot and close >= p_top
        bear_engulf = close < open_ and open_ >= p_top and close <= p_bot
        rsi_window = [rsi(closes[:-k], int(setting(cfg, "rsi_period"))) for k in (1, 2, 3)]
        rsi_low = min(rsi_window)
        rsi_high = max(rsi_window)
        quality["rsi_low"] = round(rsi_low, 1)
        quality["rsi_high"] = round(rsi_high, 1)
        if candle_range > 0:
            quality["wick_up"] = round(wick_up, 2)
            quality["wick_dn"] = round(wick_dn, 2)
        bounce_buy = (rsi_low <= float(setting(cfg, "rsi_bounce_buy_max")) and close > open_
                      and (close > p_open or bull_engulf
                           or wick_dn >= float(setting(cfg, "min_rejection_wick"))))
        bounce_sell = (rsi_high >= float(setting(cfg, "rsi_bounce_sell_min")) and close < open_
                       and (close < p_open or bear_engulf
                            or wick_up >= float(setting(cfg, "min_rejection_wick"))))
        if bounce_buy:
            side, path = "BUY", "BOUNCE"
        elif bounce_sell:
            side, path = "SELL", "BOUNCE"
    if side is None:
        quality["body_ratio"] = round(body_ratio(last), 3)
        return {"side": None, "reason": "NO_SIGNAL", "quality": quality}

    quality["path"] = path
    quality["body_ratio"] = round(body_ratio(last), 3)

    value = rsi(closes, int(setting(cfg, "rsi_period")))
    quality["rsi"] = round(value, 1)
    if path == "TREND_FOLLOW":
        body = float(quality["body_ratio"])
        if body < float(setting(cfg, "min_body_ratio")):
            return {"side": None, "reason": "DOJI_BLOCK", "quality": quality}
        if side == "BUY" and value > float(setting(cfg, "rsi_overbought")):
            return {"side": None, "reason": "RSI_EXTREME", "quality": quality}
        if side == "SELL" and value < float(setting(cfg, "rsi_oversold")):
            return {"side": None, "reason": "RSI_EXTREME", "quality": quality}

    atr_points = sum(highs[i] - lows[i] for i in range(-14, 0)) / 14.0 / point
    quality["atr_points"] = round(atr_points, 1)
    if atr_points < float(setting(cfg, "min_atr_points")):
        return {"side": None, "reason": "ATR_BLOCK", "quality": quality}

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
