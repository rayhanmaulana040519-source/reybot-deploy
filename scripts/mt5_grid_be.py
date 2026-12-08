#!/usr/bin/env python3
"""REYBOT — the tight-breakeven test the operator asked for.

The operator saw two full-stop losses and asked whether a tighter breakeven
would have saved them. Answering by measurement, not by guess: the promoted
M15 family (TP 2400 / SL 900, body 0.30, trend-gated) is replayed on the same
100,000 real HFM M1 bars with breakeven triggers 50 / 75 / 100 points (100 is
the deployed control) and offsets 5 / 25 points. A tighter breakeven helps
when it lifts the net without breaking the out-of-sample positive; it hurts
when positions get shaken out at +0.05 USC before the trend moves.
"""

import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src" / "strategy"))
sys.path.insert(0, str(ROOT / "scripts"))
import mt5_grid_m5 as m5mod  # noqa: E402
from mt5_grid_search import load, stats  # noqa: E402

OUT = ROOT / "config" / "mt5_grid_be.json"

TP, SL = 2400, 900
BODY = 0.30
BES = [50, 75, 100]
OFFSETS = [5, 25]


def main():
    point, bars = load()
    dict_rows = [{"open": b[1], "high": b[2], "low": b[3], "close": b[4],
                  "spread": b[6], "time": b[0], "vol": b[5]} for b in bars]
    m5mod.TIME_STOP_BARS = 10
    m5mod.COOLDOWN_BARS = 4
    m5mod.MAX_TRADES_PER_DAY = 20
    tuples = m5mod.aggregate(dict_rows, 15, "max")
    series = [{"open": b[1], "high": b[2], "low": b[3], "close": b[4],
               "spread": b[6], "time": b[0], "vol": b[5]} for b in tuples]
    high_buckets = []
    for start in range(0, len(series) - 4, 5):
        chunk = series[start:start + 5]
        high_buckets.append({"open": chunk[0]["open"], "high": max(c["high"] for c in chunk),
                             "low": min(c["low"] for c in chunk), "close": chunk[-1]["close"]})
    print(f"M15: {len(series)} bars", flush=True)
    rows = []
    for be in BES:
        for offset in OFFSETS:
            m5mod.BE_OFFSET = float(offset)
            cfg = {
                "m1_fast_ema": 9, "m5_fast_ema": 9,
                "m5_min_slope_points": 0,
                "min_body_ratio": BODY,
                "rsi_period": 7, "rsi_overbought": 85, "rsi_oversold": 15,
                "rsi_bounce_buy_max": 30, "rsi_bounce_sell_min": 70,
                "min_rejection_wick": 0.5, "min_atr_points": 20,
                "_tp": TP, "_sl": SL, "_be": be,
            }
            trades = m5mod.replay(series, high_buckets, point, cfg)
            total = stats(trades)
            oos = stats(trades, start=len(trades) // 2)
            row = {"tp": TP, "sl": SL, "min_body": BODY, "breakeven": be,
                   "breakeven_offset": offset, "total": total, "oos": oos}
            rows.append(row)
            print(f"be+{be} -> entry+{offset} · {total['trades']} trades · "
                  f"net {total['net']:+.2f} USC (OOS {oos['net']:+.2f}) · pf {total['pf']} · "
                  f"win {total['win_rate']}% · dd {total['max_dd_usc']}", flush=True)
    survivors = [r for r in rows
                 if r["total"]["trades"] >= 30 and r["total"]["net"] > 0
                 and r["oos"]["net"] > 0 and r["total"]["pf"] >= 1.15]
    survivors.sort(key=lambda r: r["oos"]["net"], reverse=True)
    OUT.write_text(json.dumps({
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "question": "does a tighter breakeven improve the promoted M15 family?",
        "combos": len(rows), "survivors": survivors,
        "deployed_control": {"breakeven": 100, "breakeven_offset": 25},
    }, indent=1))
    print("survivors:", len(survivors), "of", len(rows))
    for s in survivors:
        print("  be+{0} -> entry+{1} · net {2:+.2f} · OOS {3:+.2f} · pf {4}".format(
            s["breakeven"], s["breakeven_offset"], s["total"]["net"],
            s["oos"]["net"], s["total"]["pf"]))


if __name__ == "__main__":
    main()
