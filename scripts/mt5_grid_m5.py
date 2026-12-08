#!/usr/bin/env python3
"""REYBOT — grid round three: the same predictor on the M5 chart.

Round one and two proved the M1 families lose to the spread on the broker's
own history. The M5 family attacks the one number that killed them: the spread
is a fixed ~36-48 points per trade, so the target has to grow. Same predictor
code (src/strategy/candle_prediction.py) fed 46 M5 candles instead of 46 M1
candles, targets and stops scaled up, trailing and breakeven scaled with them,
and every fill still pays the real spread of its bars. Scored the same way:
the second half of the trades must stay net positive, PF >= 1.15.
"""

import itertools
import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src" / "strategy"))
sys.path.insert(0, str(ROOT / "scripts"))
from candle_prediction import predict  # noqa: E402
from mt5_grid_search import load, stats  # noqa: E402

OUT = ROOT / "config" / "mt5_grid_m5.json"

TPS = [150, 250, 400, 600]
SLS = [120, 200, 300]
BODIES = [0.30, 0.50]
BOUNCES = [(30, 70), (35, 65)]
BES = [50, 100]
SLOPES = [0, -1000]

BE_OFFSET = 25.0
TRAIL_START = 225
TRAIL_DIST = 150
TIME_STOP_BARS = 15          # 75 minutes
COOLDOWN_BARS = 12           # one hour
MAX_TRADES_PER_DAY = 30


def aggregate(m1, bucket, spread_mode):
    """M5 (or M25) bars from M1 dict rows; the spread a fill pays is the worst
    of the bucket's bars, which keeps the cost honest."""
    rows = []
    for start in range(0, len(m1) - bucket + 1, bucket):
        chunk = m1[start:start + bucket]
        spread = max(c["spread"] for c in chunk) if spread_mode == "max" else \
            sum(c["spread"] for c in chunk) // len(chunk)
        rows.append([chunk[0]["time"], chunk[0]["open"],
                     max(c["high"] for c in chunk), min(c["low"] for c in chunk),
                     chunk[-1]["close"], sum(c.get("vol", 0) for c in chunk), spread])
    return rows


def engulfing(window, side):
    if len(window) < 3:
        return False
    prev, last = window[-3], window[-2]
    p_top = max(prev["open"], prev["close"])
    p_bot = min(prev["open"], prev["close"])
    l_open, l_close = last["open"], last["close"]
    if l_close == l_open or p_top <= p_bot:
        return False
    if l_close > l_open:
        return l_open <= p_bot and l_close >= p_top and side == "SELL"
    return l_open >= p_top and l_close <= p_bot and side == "BUY"


def replay(m5, m25_buckets, point, cfg):
    n = len(m5)
    i = 80
    cooldown_until = -1
    results = []
    day_counts = {}
    while i < n - 1:
        day = m5[i]["time"] // 86400
        if day_counts.get(day, 0) >= MAX_TRADES_PER_DAY or i < cooldown_until:
            i += 1
            continue
        window = m5[max(0, i - 46):i + 1]
        if len(window) < 46:
            i += 1
            continue
        full = i // 5
        forming_start = full * 5
        m25_window = m25_buckets[:full]
        if forming_start < i:
            chunk = m5[forming_start:i]
            m25_window = m25_window + [{
                "open": chunk[0]["open"], "high": max(c["high"] for c in chunk),
                "low": min(c["low"] for c in chunk), "close": chunk[-1]["close"],
            }]
        decision = predict(window, m25_window, point, cfg)
        side = decision.get("side")
        if not side:
            i += 1
            continue
        entry = m5[i]["open"]
        spread_pts = m5[i]["spread"]
        is_buy = side == "BUY"
        sl = entry - cfg["_sl"] * point if is_buy else entry + cfg["_sl"] * point
        tp = entry + cfg["_tp"] * point if is_buy else entry - cfg["_tp"] * point
        entry_bar = i
        j = i
        closed = None
        while j < n:
            bar = m5[j]
            gain_pts = ((bar["high"] - entry) if is_buy else (entry - bar["low"])) / point
            hit_stop = (bar["low"] <= sl) if is_buy else (bar["high"] >= sl)
            if hit_stop:
                kind = "BE" if abs(sl - entry) <= BE_OFFSET * point + 1e-9 and j > entry_bar else "SL"
                closed = (j, sl, kind)
                break
            if (bar["high"] >= tp) if is_buy else (bar["low"] <= tp):
                closed = (j, tp, "TP")
                break
            if gain_pts >= cfg["_be"] and (
                (is_buy and sl < entry) or ((not is_buy) and sl > entry)
            ):
                sl = entry + BE_OFFSET * point if is_buy else entry - BE_OFFSET * point
            if gain_pts >= TRAIL_START:
                trail = (bar["close"] - TRAIL_DIST * point) if is_buy else (bar["close"] + TRAIL_DIST * point)
                if (is_buy and trail > sl) or ((not is_buy) and trail < sl):
                    sl = trail
            if j > i and engulfing(m5[max(0, j - 3):j + 1], side):
                float_pts = ((bar["close"] - entry) if is_buy else (entry - bar["close"])) / point
                if float_pts <= 0:
                    closed = (j, bar["close"], "FLIP")
                    break
            if j - entry_bar >= TIME_STOP_BARS:
                closed = (j, bar["close"], "TIME")
                break
            j += 1
        if closed is None:
            break
        j, exit_px, kind = closed
        raw_pts = ((exit_px - entry) if is_buy else (entry - exit_px)) / point
        pnl_usc = (raw_pts - spread_pts) * 0.01
        results.append({"day": day, "pnl": round(pnl_usc, 2), "kind": kind})
        day_counts[day] = day_counts.get(day, 0) + 1
        if pnl_usc < 0:
            cooldown_until = j + COOLDOWN_BARS
        i = j + 1
    return results


def main():
    point, bars = load()          # m1 tuples from the dump
    dict_rows = [{"open": b[1], "high": b[2], "low": b[3], "close": b[4],
                  "spread": b[6], "time": b[0], "vol": b[5]} for b in bars]
    m5_tuples = aggregate(dict_rows, 5, "max")
    m5 = [{"open": b[1], "high": b[2], "low": b[3], "close": b[4],
           "spread": b[6], "time": b[0], "vol": b[5]} for b in m5_tuples]
    m25_buckets = []
    for start in range(0, len(m5) - 4, 5):
        chunk = m5[start:start + 5]
        m25_buckets.append({"open": chunk[0]["open"], "high": max(c["high"] for c in chunk),
                            "low": min(c["low"] for c in chunk), "close": chunk[-1]["close"]})
    print(f"{len(m5)} M5 bars from {len(bars)} M1 bars", flush=True)
    rows = []
    count = 0
    for tp, sl, body, bounce, be, slope in itertools.product(TPS, SLS, BODIES, BOUNCES, BES, SLOPES):
        count += 1
        cfg = {
            "m1_fast_ema": 9, "m5_fast_ema": 9,
            "m5_min_slope_points": slope,
            "min_body_ratio": body,
            "rsi_period": 7, "rsi_overbought": 85, "rsi_oversold": 15,
            "rsi_bounce_buy_max": bounce[0], "rsi_bounce_sell_min": bounce[1],
            "min_rejection_wick": 0.5, "min_atr_points": 20,
            "_tp": tp, "_sl": sl, "_be": be,
        }
        results = replay(m5, m25_buckets, point, cfg)
        total = stats(results)
        oos = stats(results, start=len(results) // 2)
        row = {"tp": tp, "sl": sl, "min_body": body, "bounce_rsi": f"{bounce[0]}/{bounce[1]}",
               "breakeven": be, "slope_gate": slope == 0,
               "total": total, "oos": oos}
        rows.append(row)
        print(f"[{count:3d}] tp{tp} sl{sl} body{body} bounce{bounce[0]}/{bounce[1]} be{be} "
              f"slope{'on' if slope == 0 else 'off'} · {total['trades']} trades "
              f"net {total['net']:+.2f} (OOS {oos['net']:+.2f}) pf {total['pf']}", flush=True)
    survivors = [r for r in rows
                 if r["total"]["trades"] >= 40 and r["total"]["net"] > 0
                 and r["oos"]["net"] > 0 and r["total"]["pf"] >= 1.15]
    survivors.sort(key=lambda r: r["oos"]["net"], reverse=True)
    OUT.write_text(json.dumps({
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "family": "M5 momentum/bounce, one position, worst-spread-of-bucket cost",
        "combos": len(rows),
        "survivor_rule": ">= 40 trades, total net > 0, out-of-sample net > 0, PF >= 1.15",
        "survivors": survivors[:15],
        "best_by_oos_when_no_survivor": sorted(rows, key=lambda r: r["oos"]["net"], reverse=True)[:5],
    }, indent=1))
    print("survivors:", len(survivors))
    for s in survivors[:10]:
        print("  tp", s["tp"], "sl", s["sl"], "body", s["min_body"], "bounce", s["bounce_rsi"],
              "be", s["breakeven"], "· OOS net", s["oos"]["net"], "USC · pf", s["total"]["pf"],
              "· win", s["total"]["win_rate"], "% ·", s["total"]["trades"], "trades")
    if not survivors:
        print("NO CONFIGURATION SURVIVED THE OUT-OF-SAMPLE FILTER")


if __name__ == "__main__":
    main()
