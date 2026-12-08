#!/usr/bin/env python3
"""REYBOT — the 'make every trade as safe as possible' grid.

The operator asked for every trade to end in profit, however small. A 100%
win rate cannot be promised by any honest system, so this grid answers the
next best question with the same replay: how small can the unavoidable
full-stop loss get while the family stays net positive out-of-sample? Three
knobs on the promoted M15 gold family, everything else fixed:
  breakeven trigger 25 / 50 (lock earlier still),
  lock offset 5 / 25 (how close to entry the stop snaps),
  hard stop 450 / 600 / 900 (how big the worst case per trade is).
Same survivor rule as every round: second half of the trades net positive,
profit factor at least 1.15, at least 30 trades.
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

OUT = ROOT / "config" / "mt5_grid_safety.json"

TP = 2400
BES = [25, 50]
OFFSETS = [5, 25]
SLS = [450, 600, 900]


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
    for be, offset, sl in ((be, offset, sl) for be in BES for offset in OFFSETS for sl in SLS):
        m5mod.BE_OFFSET = float(offset)
        cfg = {
            "m1_fast_ema": 9, "m5_fast_ema": 9,
            "m5_min_slope_points": 0,
            "min_body_ratio": 0.30,
            "rsi_period": 7, "rsi_overbought": 85, "rsi_oversold": 15,
            "rsi_bounce_buy_max": 30, "rsi_bounce_sell_min": 70,
            "min_rejection_wick": 0.5, "min_atr_points": 20,
            "_tp": TP, "_sl": sl, "_be": be,
        }
        trades = m5mod.replay(series, high_buckets, point, cfg)
        total = stats(trades)
        oos = stats(trades, start=len(trades) // 2)
        worst = -(sl / 100.0)  # the full-stop loss in USC at 0.01 lot
        row = {"tp": TP, "sl": sl, "breakeven": be, "breakeven_offset": offset,
               "worst_case_usc": worst,
               "total": total, "oos": oos,
               "survivor": bool(total["trades"] >= 30 and total["net"] > 0
                                and oos["net"] > 0 and total["pf"] >= 1.15)}
        rows.append(row)
        print(f"SL{sl:4d} · BE+{be:3d} -> entry+{offset:2d} · worst {worst:+6.2f} USC · "
              f"{total['trades']:5d} trades · net {total['net']:+8.2f} (OOS {oos['net']:+8.2f}) · "
              f"pf {total['pf']:.2f} · win {total['win_rate']:.1f}% · dd {total['max_dd_usc']}",
              flush=True)
    survivors = [r for r in rows if r["survivor"]]
    survivors.sort(key=lambda r: (r["worst_case_usc"], -r["oos"]["net"]))
    OUT.write_text(json.dumps({
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "question": "how small can the worst-case loss get while OOS stays positive?",
        "survivor_rule": ">= 30 trades, total net > 0, out-of-sample net > 0, PF >= 1.15",
        "deployed_control": {"sl": 900, "breakeven": 50, "breakeven_offset": 25},
        "rows": rows, "survivors": survivors,
    }, indent=1))
    print("survivors:", len(survivors), "of", len(rows))


if __name__ == "__main__":
    main()
