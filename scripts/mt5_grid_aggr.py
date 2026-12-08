#!/usr/bin/env python3
"""REYBOT — the aggression sweep on the thick data (515 days).

The operator asked for XAU to trade more aggressively. Aggression means more
trades, and the honest test is: does a faster family still survive
out-of-sample on 515 days of the broker's own history? Two candidates:

  A. the M5 family (2-3x the trade frequency of M15), targets and stops
     swept around its ATR,
  B. the M15 family with looser gates (body 0.25, bounce 40/60).

Control = the deployed M15 configuration. Same survivor rule as always:
second half net positive, PF >= 1.15, >= 30 trades.
"""

import json
import statistics
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src" / "strategy"))
sys.path.insert(0, str(ROOT / "scripts"))
import mt5_grid_m5 as m5mod  # noqa: E402
from mt5_grid_search import load, stats  # noqa: E402

OUT = ROOT / "config" / "mt5_grid_aggr.json"

M5_TPS = [800, 1200, 1600]
M5_SLS = [500, 800]
M5_BES = [25, 50]
M5_BODIES = [0.30, 0.50]
M5_SLOPES = [0, 50]


def main():
    point, bars = load()
    dict_rows = [{"open": b[1], "high": b[2], "low": b[3], "close": b[4],
                  "spread": b[6], "time": b[0], "vol": b[5]} for b in bars]
    m5mod.TIME_STOP_BARS = 15
    m5mod.COOLDOWN_BARS = 12
    m5mod.MAX_TRADES_PER_DAY = 40
    results = {"families": []}

    # ---- family A: M5 ----
    tuples5 = m5mod.aggregate(dict_rows, 5, "max")
    series5 = [{"open": b[1], "high": b[2], "low": b[3], "close": b[4],
                "spread": b[6], "time": b[0], "vol": b[5]} for b in tuples5]
    b25 = []
    for start in range(0, len(series5) - 4, 5):
        chunk = series5[start:start + 5]
        b25.append({"open": chunk[0]["open"], "high": max(c["high"] for c in chunk),
                    "low": min(c["low"] for c in chunk), "close": chunk[-1]["close"]})
    print(f"M5 family: {len(series5)} bars", flush=True)
    rows5 = []
    count = 0
    for tp, sl, be, body, slope in ((tp, sl, be, body, slope)
                                    for tp in M5_TPS for sl in M5_SLS
                                    for be in M5_BES for body in M5_BODIES
                                    for slope in M5_SLOPES):
        count += 1
        m5mod.BE_OFFSET = 24.0 if be == 25 else 49.0
        cfg = {
            "m1_fast_ema": 9, "m5_fast_ema": 9,
            "m5_min_slope_points": slope,
            "min_body_ratio": body,
            "rsi_period": 7, "rsi_overbought": 85, "rsi_oversold": 15,
            "rsi_bounce_buy_max": 30, "rsi_bounce_sell_min": 70,
            "min_rejection_wick": 0.5, "min_atr_points": 20,
            "_tp": tp, "_sl": sl, "_be": be,
        }
        trades = m5mod.replay(series5, b25, point, cfg)
        total = stats(trades)
        oos = stats(trades, start=len(trades) // 2)
        row = {"tp": tp, "sl": sl, "min_body": body, "breakeven": be, "slope_gate": slope,
               "total": total, "oos": oos,
               "survivor": bool(total["trades"] >= 100 and total["net"] > 0
                                and oos["net"] > 0 and total["pf"] >= 1.15)}
        rows5.append(row)
        print(f"[{count:2d}] M5 tp{tp} sl{sl} be{be} body{body} slope{slope} · "
              f"{total['trades']:5d} trades ({total['trades_per_day']:.0f}/day) · "
              f"net {total['net']:+9.2f} (OOS {oos['net']:+9.2f}) · pf {total['pf']:.2f} · "
              f"win {total['win_rate']:.1f}%{' · SURVIVOR' if row['survivor'] else ''}", flush=True)
    s5 = [r for r in rows5 if r["survivor"]]
    s5.sort(key=lambda r: (r["total"]["trades_per_day"], r["oos"]["net"]), reverse=True)
    results["families"].append({"family": "M5", "rows": rows5, "survivors": s5[:10],
                                "survivor_count": len(s5)})

    # ---- family B: M15 with loose gates ----
    tuples15 = m5mod.aggregate(dict_rows, 15, "max")
    series15 = [{"open": b[1], "high": b[2], "low": b[3], "close": b[4],
                 "spread": b[6], "time": b[0], "vol": b[5]} for b in tuples15]
    b75 = []
    for start in range(0, len(series15) - 4, 5):
        chunk = series15[start:start + 5]
        b75.append({"open": chunk[0]["open"], "high": max(c["high"] for c in chunk),
                    "low": min(c["low"] for c in chunk), "close": chunk[-1]["close"]})
    print(f"M15 loose family: {len(series15)} bars", flush=True)
    rows15 = []
    for body, bounce in ((0.25, (40, 60)), (0.25, (30, 70)), (0.30, (40, 60))):
        cfg = {
            "m1_fast_ema": 9, "m5_fast_ema": 9,
            "m5_min_slope_points": 50,
            "min_body_ratio": body,
            "rsi_period": 7, "rsi_overbought": 85, "rsi_oversold": 15,
            "rsi_bounce_buy_max": bounce[0], "rsi_bounce_sell_min": bounce[1],
            "min_rejection_wick": 0.5, "min_atr_points": 20,
            "_tp": 2400, "_sl": 900, "_be": 50,
        }
        m5mod.BE_OFFSET = 25.0
        trades = m5mod.replay(series15, b75, point, cfg)
        total = stats(trades)
        oos = stats(trades, start=len(trades) // 2)
        row = {"min_body": body, "bounce": f"{bounce[0]}/{bounce[1]}",
               "total": total, "oos": oos,
               "survivor": bool(total["trades"] >= 100 and total["net"] > 0
                                and oos["net"] > 0 and total["pf"] >= 1.15)}
        rows15.append(row)
        print(f"M15 loose body{body} bounce {bounce[0]}/{bounce[1]} · "
              f"{total['trades']:5d} trades ({total['trades_per_day']:.0f}/day) · "
              f"net {total['net']:+9.2f} (OOS {oos['net']:+9.2f}) · pf {total['pf']:.2f} · "
              f"win {total['win_rate']:.1f}%{' · SURVIVOR' if row['survivor'] else ''}", flush=True)
    s15 = [r for r in rows15 if r["survivor"]]
    results["families"].append({"family": "M15-loose", "rows": rows15, "survivors": s15,
                                "survivor_count": len(s15)})

    OUT.write_text(json.dumps({
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "question": "which faster family survives out-of-sample on 515 days?",
        "results": results,
    }, indent=1))
    print("M5 survivors:", len(s5), "of", len(rows5), "· M15-loose survivors:", len(s15), "of", len(rows15))


if __name__ == "__main__":
    main()
