#!/usr/bin/env python3
"""REYBOT — the three remaining measurable frontiers, run together.

1. regime: only enter when the higher-TF EMA slope is strong enough
   (the predictor's own m5_min_slope_points gate, swept 0 / 50 / 150 / 300).
2. session: entry hours restricted to the liquid sessions.
3. day-of-week: weekday subsets (gold's Sunday candle and Friday close
   behave differently from the middle of the week).

Control = the deployed configuration (no regime, 0-24h, all days). Same
replay engine, same survivor rule: the second half of the trades must stay
net positive with profit factor at least 1.15.
"""

import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src" / "strategy"))
sys.path.insert(0, str(ROOT / "scripts"))
import mt5_grid_m5 as m5mod  # noqa: E402
from candle_prediction import predict  # noqa: E402
from mt5_grid_search import load, stats  # noqa: E402
from mt5_grid_m5 import engulfing  # noqa: E402

OUT = ROOT / "config" / "mt5_grid_frontiers.json"

BASE = {"m1_fast_ema": 9, "m5_fast_ema": 9, "m5_min_slope_points": 0,
        "min_body_ratio": 0.30, "rsi_period": 7, "rsi_overbought": 85,
        "rsi_oversold": 15, "rsi_bounce_buy_max": 30, "rsi_bounce_sell_min": 70,
        "min_rejection_wick": 0.5, "min_atr_points": 20,
        "_tp": 2400, "_sl": 900, "_be": 50}
BE_OFFSET = 25.0
TRAIL_START, TRAIL_DIST = 225, 150
TIME_STOP_BARS, COOLDOWN_BARS, MAX_TRADES_PER_DAY = 10, 4, 20


def replay(series, high_buckets, point, cfg, hours, dows, max_spread):
    n = len(series)
    i = 80
    cooldown_until = -1
    results = []
    day_counts = {}
    while i < n - 1:
        day = series[i]["time"] // 86400
        hour = (series[i]["time"] % 86400) / 3600.0
        dow = (day + 4) % 7  # the epoch's Thursday = gold's Monday open set
        if day_counts.get(day, 0) >= MAX_TRADES_PER_DAY or i < cooldown_until \
                or series[i]["spread"] > max_spread \
                or not (hours[0] <= hour < hours[1]) or dows and dow not in dows:
            i += 1
            continue
        window = series[max(0, i - 46):i + 1]
        if len(window) < 46:
            i += 1
            continue
        full = i // 5
        forming_start = full * 5
        m75 = high_buckets[:full]
        if forming_start < i:
            chunk = series[forming_start:i]
            m75 = m75 + [{"open": chunk[0]["open"], "high": max(c["high"] for c in chunk),
                          "low": min(c["low"] for c in chunk), "close": chunk[-1]["close"]}]
        decision = predict(window, m75, point, cfg)
        side = decision.get("side")
        if not side:
            i += 1
            continue
        entry = series[i]["open"]
        spread_pts = series[i]["spread"]
        is_buy = side == "BUY"
        sl = entry - cfg["_sl"] * point if is_buy else entry + cfg["_sl"] * point
        tp = entry + cfg["_tp"] * point if is_buy else entry - cfg["_tp"] * point
        entry_bar = i
        j = i
        closed = None
        while j < n:
            bar = series[j]
            gain_pts = ((bar["high"] - entry) if is_buy else (entry - bar["low"])) / point
            if (bar["low"] <= sl) if is_buy else (bar["high"] >= sl):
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
            if j > i and engulfing(series[max(0, j - 3):j + 1], side):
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
    dict_rows = [{"open": b[1], "high": b[2], "low": b[3], "close": b[4],
                  "spread": b[6], "time": b[0], "vol": b[5]} for b in bars]
    m5mod.TIME_STOP_BARS = TIME_STOP_BARS
    m5mod.COOLDOWN_BARS = COOLDOWN_BARS
    m5mod.MAX_TRADES_PER_DAY = MAX_TRADES_PER_DAY
    tuples = m5mod.aggregate(dict_rows, 15, "max")
    series = [{"open": b[1], "high": b[2], "low": b[3], "close": b[4],
               "spread": b[6], "time": b[0], "vol": b[5]} for b in tuples]
    high_buckets = []
    for start in range(0, len(series) - 4, 5):
        chunk = series[start:start + 5]
        high_buckets.append({"open": chunk[0]["open"], "high": max(c["high"] for c in chunk),
                             "low": min(c["low"] for c in chunk), "close": chunk[-1]["close"]})
    print(f"M15: {len(series)} bars", flush=True)

    cases = [("CONTROL (deployed)", 0, (0, 24), (), 48)]
    for slope in (50, 150, 300):
        cases.append((f"REGIME slope>={slope}", slope, (0, 24), (), 48))
    for hours in ((9, 21), (10, 19), (7, 23), (13, 21)):
        cases.append((f"SESSION {hours[0]:02d}-{hours[1]:02d}", 0, hours, (), 48))
    for label, dows in (("DOW Mon-Thu", (1, 2, 3, 4)), ("DOW Tue-Fri", (2, 3, 4, 0))):
        cases.append((label, 0, (0, 24), dows, 48))

    rows = []
    for label, slope, hours, dows, max_spread in cases:
        cfg = dict(BASE)
        cfg["m5_min_slope_points"] = slope
        trades = replay(series, high_buckets, point, cfg, hours, dows, max_spread)
        total = stats(trades)
        oos = stats(trades, start=len(trades) // 2)
        row = {"case": label, "total": total, "oos": oos,
               "survivor": bool(total["trades"] >= 30 and total["net"] > 0
                                and oos["net"] > 0 and total["pf"] >= 1.15)}
        rows.append(row)
        print(f"{label:24s} · {total['trades']:5d} trades · net {total['net']:+9.2f} "
              f"(OOS {oos['net']:+9.2f}) · pf {total['pf']:.2f} · win {total['win_rate']:.1f}% · "
              f"dd {total['max_dd_usc']:.2f} · {'SURVIVOR' if row['survivor'] else ''}", flush=True)
    survivors = [r for r in rows if r["survivor"]]
    survivors.sort(key=lambda r: r["oos"]["net"], reverse=True)
    OUT.write_text(json.dumps({
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "rows": rows, "survivors": survivors,
        "deployed_control": {"slope": 0, "hours": "0-24", "dows": "all", "max_spread": 48},
    }, indent=1))
    print("survivors:", len(survivors), "of", len(rows))


if __name__ == "__main__":
    main()
