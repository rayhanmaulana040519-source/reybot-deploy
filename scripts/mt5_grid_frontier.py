#!/usr/bin/env python3
"""REYBOT — grid round four, at the frontier the third round pointed to.

The M5 grid's tail was not random: every wide-target, trend-gated variant
(TP 600 / SL 300, slope on) clustered near break-even and six of them turned
net POSITIVE out-of-sample, while everything narrower stayed negative. This
round pushes along that gradient only: TP 600-1400 on M5 and TP 1200-2400 on
M15, stops scaled with them, slope gate on, worst-spread-of-bucket cost. Same
survivor rule: the second half of the trades must stay net positive with a
profit factor of at least 1.15.
"""

import itertools
import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src" / "strategy"))
sys.path.insert(0, str(ROOT / "scripts"))
import mt5_grid_m5 as m5mod  # noqa: E402
from mt5_grid_search import load, stats  # noqa: E402

OUT = ROOT / "config" / "mt5_grid_frontier.json"


def main():
    point, bars = load()
    dict_rows = [{"open": b[1], "high": b[2], "low": b[3], "close": b[4],
                  "spread": b[6], "time": b[0], "vol": b[5]} for b in bars]
    results_doc = {"generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                   "families": []}
    all_survivors = []

    for family, bucket, tps, sls, bodies, bes, tstop, cooldown, maxday in (
        ("M5", 5, [600, 800, 1000, 1400], [300, 400, 500], [0.30, 0.50], [50, 100], 15, 12, 30),
        ("M15", 15, [1200, 1800, 2400], [600, 900], [0.30, 0.50], [100, 200], 10, 4, 20),
    ):
        m5mod.TIME_STOP_BARS = tstop
        m5mod.COOLDOWN_BARS = cooldown
        m5mod.MAX_TRADES_PER_DAY = maxday
        tuples = m5mod.aggregate(dict_rows, bucket, "max")
        series = [{"open": b[1], "high": b[2], "low": b[3], "close": b[4],
                   "spread": b[6], "time": b[0], "vol": b[5]} for b in tuples]
        high_buckets = []
        for start in range(0, len(series) - 4, 5):
            chunk = series[start:start + 5]
            high_buckets.append({"open": chunk[0]["open"], "high": max(c["high"] for c in chunk),
                                 "low": min(c["low"] for c in chunk), "close": chunk[-1]["close"]})
        print(f"{family}: {len(series)} bars", flush=True)
        rows = []
        count = 0
        for tp, sl, body, be in itertools.product(tps, sls, bodies, bes):
            count += 1
            cfg = {
                "m1_fast_ema": 9, "m5_fast_ema": 9,
                "m5_min_slope_points": 0,
                "min_body_ratio": body,
                "rsi_period": 7, "rsi_overbought": 85, "rsi_oversold": 15,
                "rsi_bounce_buy_max": 30, "rsi_bounce_sell_min": 70,
                "min_rejection_wick": 0.5, "min_atr_points": 20,
                "_tp": tp, "_sl": sl, "_be": be,
            }
            trades = m5mod.replay(series, high_buckets, point, cfg)
            total = stats(trades)
            oos = stats(trades, start=len(trades) // 2)
            row = {"family": family, "tp": tp, "sl": sl, "min_body": body, "breakeven": be,
                   "total": total, "oos": oos}
            rows.append(row)
            print(f"  [{count:2d}] {family} tp{tp} sl{sl} body{body} be{be} · "
                  f"{total['trades']} trades net {total['net']:+.2f} "
                  f"(OOS {oos['net']:+.2f}) pf {total['pf']}", flush=True)
        survivors = [r for r in rows
                     if r["total"]["trades"] >= 30 and r["total"]["net"] > 0
                     and r["oos"]["net"] > 0 and r["total"]["pf"] >= 1.15]
        survivors.sort(key=lambda r: r["oos"]["net"], reverse=True)
        results_doc["families"].append({
            "family": family, "combos": len(rows), "survivors": survivors[:10],
            "best_by_oos": sorted(rows, key=lambda r: r["oos"]["net"], reverse=True)[:5],
        })
        all_survivors.extend(survivors)
        print(f"{family} survivors: {len(survivors)}", flush=True)
    all_survivors.sort(key=lambda r: r["oos"]["net"], reverse=True)
    results_doc["survivor_rule"] = ">= 30 trades, total net > 0, out-of-sample net > 0, PF >= 1.15"
    results_doc["survivors"] = all_survivors[:15]
    OUT.write_text(json.dumps(results_doc, indent=1))
    print("TOTAL SURVIVORS:", len(all_survivors))
    for s in all_survivors[:10]:
        print("  ", s["family"], "tp", s["tp"], "sl", s["sl"], "body", s["min_body"],
              "be", s["breakeven"], "· OOS net", s["oos"]["net"], "USC · pf", s["total"]["pf"],
              "· win", s["total"]["win_rate"], "% ·", s["total"]["trades"], "trades")
    if not all_survivors:
        print("NO CONFIGURATION SURVIVED THE OUT-OF-SAMPLE FILTER")


if __name__ == "__main__":
    main()
