#!/usr/bin/env python3
"""REYBOT — the second round of the worldwide settings search.

Round one proved that every per-candle entry variant loses on the broker's own
history (192/192 negative out-of-sample), so round two searches the other
aggressive family: fewer but stronger candles, only inside the liquid
sessions, only while the spread is at its tightest, with a real cooldown.
Same replay engine rules as the live book (breakeven snap, trailing,
engulfing flip, time stop), scored the same way: the later half of the trades
must stay net positive with a profit factor of 1.15 or better.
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
from mt5_grid_search import build_series, engulfing, load, stats  # noqa: E402

OUT = ROOT / "config" / "mt5_grid_selective.json"

MAX_SPREAD = 36          # points: only the tightest hours
SESSIONS = [(9, 21), (7, 23)]
BODIES = [0.50, 0.65]
BOUNCES = [(30, 70)]
TPS = [70, 90, 120]
SLS = [60, 90]
ATRS = [20, 35]
SLOPES = [0, -1000]

BE_OFFSET = 5.0
TRAIL_START = 45
TRAIL_DIST = 30
TIME_STOP_BARS = 20
COOLDOWN_BARS = 60       # an hour between entries
MAX_TRADES_PER_DAY = 10


def replay(m1, m5_buckets, point, cfg):
    n = len(m1)
    i = 80
    cooldown_until = -1
    results = []
    day_counts = {}
    while i < n - 1:
        day = m1[i]["time"] // 86400
        hour = (m1[i]["time"] % 86400) / 3600.0
        if day_counts.get(day, 0) >= MAX_TRADES_PER_DAY or i < cooldown_until \
                or m1[i]["spread"] > MAX_SPREAD \
                or hour < cfg["_hours"][0] or hour >= cfg["_hours"][1]:
            i += 1
            continue
        m1_window = m1[max(0, i - 46):i + 1]
        if len(m1_window) < 46:
            i += 1
            continue
        full = i // 5
        forming_start = full * 5
        m5_window = m5_buckets[:full]
        if forming_start < i:
            chunk = m1[forming_start:i]
            m5_window = m5_window + [{
                "open": chunk[0]["open"], "high": max(c["high"] for c in chunk),
                "low": min(c["low"] for c in chunk), "close": chunk[-1]["close"],
            }]
        decision = predict(m1_window, m5_window, point, cfg)
        side = decision.get("side")
        if not side:
            i += 1
            continue
        entry = m1[i]["open"]
        spread_pts = m1[i]["spread"]
        is_buy = side == "BUY"
        sl = entry - cfg["_sl"] * point if is_buy else entry + cfg["_sl"] * point
        tp = entry + cfg["_tp"] * point if is_buy else entry - cfg["_tp"] * point
        entry_bar = i
        j = i
        closed = None
        while j < n:
            bar = m1[j]
            gain_pts = ((bar["high"] - entry) if is_buy else (entry - bar["low"])) / point
            hit_stop = (bar["low"] <= sl) if is_buy else (bar["high"] >= sl)
            if hit_stop:
                closed = (j, sl, "BE" if abs(sl - entry) <= BE_OFFSET * point + 1e-9 and j > entry_bar else "SL")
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
            if j > i and engulfing(m1[max(0, j - 3):j + 1], side):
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
    point, bars = load()
    m1, m5_buckets = build_series(bars)
    print(f"{len(m1)} M1 bars · selective family", flush=True)
    rows = []
    count = 0
    for body, tp, sl, be, hours, atr, slope in itertools.product(
            BODIES, TPS, SLS, [25, 50], SESSIONS, ATRS, SLOPES):
        count += 1
        cfg = {
            "m1_fast_ema": 9, "m5_fast_ema": 9,
            "m5_min_slope_points": slope,
            "min_body_ratio": body,
            "rsi_period": 7, "rsi_overbought": 85, "rsi_oversold": 15,
            "rsi_bounce_buy_max": BOUNCES[0][0], "rsi_bounce_sell_min": BOUNCES[0][1],
            "min_rejection_wick": 0.5, "min_atr_points": atr,
            "_tp": tp, "_sl": sl, "_be": be, "_hours": hours,
        }
        results = replay(m1, m5_buckets, point, cfg)
        total = stats(results)
        oos = stats(results, start=len(results) // 2)
        row = {
            "min_body": body, "tp": tp, "sl": sl, "breakeven": be,
            "session_hours": f"{hours[0]}-{hours[1]}", "min_atr": atr,
            "slope_gate": slope == 0,
            "total": total, "oos": oos,
        }
        rows.append(row)
        print(f"[{count:3d}] body{body} tp{tp} sl{sl} be{be} {hours[0]}-{hours[1]}h "
              f"atr{atr} slope{'on' if slope == 0 else 'off'} · {total['trades']} trades "
              f"net {total['net']:+.2f} (OOS {oos['net']:+.2f}) pf {total['pf']}", flush=True)
    survivors = [r for r in rows
                 if r["total"]["trades"] >= 40 and r["total"]["net"] > 0
                 and r["oos"]["net"] > 0 and r["total"]["pf"] >= 1.15]
    survivors.sort(key=lambda r: r["oos"]["net"], reverse=True)
    doc = {
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "family": "strong-candle, tight-spread, session-filtered, one position",
        "max_spread_points": MAX_SPREAD,
        "combos": len(rows),
        "survivor_rule": ">= 40 trades, total net > 0, out-of-sample net > 0, PF >= 1.15",
        "survivors": survivors[:15],
        "best_by_oos_when_no_survivor": sorted(rows, key=lambda r: r["oos"]["net"], reverse=True)[:5],
    }
    OUT.write_text(json.dumps(doc, indent=1))
    print("survivors:", len(survivors))
    for s in survivors[:10]:
        print("  body", s["min_body"], "tp", s["tp"], "sl", s["sl"], "be", s["breakeven"],
              s["session_hours"], "h · OOS net", s["oos"]["net"], "USC · pf", s["total"]["pf"],
              "· win", s["total"]["win_rate"], "% ·", s["total"]["trades"], "trades")
    if not survivors:
        print("NO CONFIGURATION SURVIVED THE OUT-OF-SAMPLE FILTER")


if __name__ == "__main__":
    main()
