#!/usr/bin/env python3
"""REYBOT — the recovery-book sweep for XAUEURc.

The operator asked for the EUR gold book to be the one that truly profits and
recovers the stop-outs the other books took. Answering with a sweep on that
symbol's own real HFM history (100,000 M1 bars): targets and stops as
multiples of its M15 ATR, breakeven trigger and lock swept, regime gate
swept — then the strongest out-of-sample survivor becomes the book's policy.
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

# the symbols grid's own dump for the EUR gold book
DATA = Path("/root/reybot/state/mt5-share/m1-history-XAUEURc.json")
OUT = ROOT / "config" / "mt5_grid_xaueur.json"

TPS = [2.4, 3.2, 4.0, 4.8]
SLS = [0.8, 1.2, 2.0]
BES = [25, 49]
OFFSETS = [24]
SLOPES = [0, 50]


def main():
    doc = json.loads(DATA.read_text())
    point = doc["point"]
    bars = sorted(doc["bars"], key=lambda b: b[0])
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
    print(f"XAUEURc M15: {len(series)} bars", flush=True)
    global ATR
    import statistics
    chunk = series[-200:]
    ATR = statistics.median((c["high"] - c["low"]) / point for c in chunk)
    print(f"ATR15 median: {ATR:.1f} pts", flush=True)
    rows = []
    count = 0
    for tp_mult, sl_mult, be, offset, slope in itertools_product():
        count += 1
        m5mod.BE_OFFSET = float(offset)
        cfg = {
            "m1_fast_ema": 9, "m5_fast_ema": 9,
            "m5_min_slope_points": slope,
            "min_body_ratio": 0.30,
            "rsi_period": 7, "rsi_overbought": 85, "rsi_oversold": 15,
            "rsi_bounce_buy_max": 30, "rsi_bounce_sell_min": 70,
            "min_rejection_wick": 0.5, "min_atr_points": 20,
            "_tp": round(tp_mult * ATR), "_sl": round(sl_mult * ATR), "_be": be,
        }
        trades = m5mod.replay(series, high_buckets, point, cfg)
        total = stats(trades)
        oos = stats(trades, start=len(trades) // 2)
        row = {"tp_mult": tp_mult, "sl_mult": sl_mult, "tp": cfg["_tp"], "sl": cfg["_sl"],
               "breakeven": be, "breakeven_offset": offset, "slope_gate": slope,
               "total": total, "oos": oos,
               "survivor": bool(total["trades"] >= 30 and total["net"] > 0
                                and oos["net"] > 0 and total["pf"] >= 1.15)}
        rows.append(row)
        print(f"[{count:2d}] tp{tp_mult}x({cfg['_tp']}) sl{sl_mult}x({cfg['_sl']}) be{be} "
              f"off{offset} slope{slope} · {total['trades']:4d} trades · "
              f"net {total['net']:+9.2f} (OOS {oos['net']:+9.2f}) · pf {total['pf']:.2f} · "
              f"win {total['win_rate']:.1f}% · dd {total['max_dd_usc']:.0f}"
              f"{' · SURVIVOR' if row['survivor'] else ''}", flush=True)
    survivors = [r for r in rows if r["survivor"]]
    survivors.sort(key=lambda r: r["oos"]["net"], reverse=True)
    OUT.write_text(json.dumps({
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "symbol": "XAUEURc",
        "atr15_points": round(ATR, 1),
        "combos": len(rows), "survivors": survivors,
        "deployed_before_sweep": {"tp": 2464, "sl": 924, "breakeven": 49, "offset": 24, "slope": 0},
        "survivor_rule": ">= 30 trades, total net > 0, out-of-sample net > 0, PF >= 1.15",
    }, indent=1))
    print("survivors:", len(survivors), "of", len(rows))
    for s in survivors[:8]:
        print(f"  tp {s['tp']} (x{s['tp_mult']}) · sl {s['sl']} (x{s['sl_mult']}) · be {s['breakeven']} "
              f"+{s['breakeven_offset']} · slope {s['slope_gate']} · OOS {s['oos']['net']:+.2f} · "
              f"pf {s['total']['pf']:.2f} · win {s['total']['win_rate']:.1f}% · {s['total']['trades']} trades")


def itertools_product():
    return ((tp, sl, be, off, slope)
            for tp in TPS for sl in SLS for be in BES for off in OFFSETS for slope in SLOPES)


ATR = 770.0  # recomputed in main() before the sweep runs


if __name__ == "__main__":
    main()
