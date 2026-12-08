#!/usr/bin/env python3
"""REYBOT — score every candidate symbol on its own broker history.

The operator asked whether the bot could also trade other instruments if that
adds profit. Answering by measurement: each dumped symbol's real HFM M1
history is aggregated to M15, the same two-sided predictor is replayed on it,
and the target/stop grid is scaled to each symbol's own M15 ATR — because a
2400-point gold target means nothing on EURUSD. Same survivor rule as every
other round: the second half of the trades must stay net positive with a
profit factor of at least 1.15, at least 30 trades.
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
from mt5_grid_search import stats  # noqa: E402

SHARE = Path("/root/reybot/state/mt5-share")
OUT = ROOT / "config" / "mt5_grid_symbols.json"

CANDIDATES = ["EURUSDc", "USDJPYc", "GBPUSDc", "USDCADc", "EURJPYc", "GBPJPYc",
              "USDCHFc", "AUDUSDc", "NZDUSDc", "EURGBPc", "XAUEURc", "XAUUSD247c"]


def load_symbol(symbol):
    path = SHARE / (f"m1-history-{symbol}.json" if symbol != "XAUUSDc" else "m1-history.json")
    if not path.exists():
        return None
    doc = json.loads(path.read_text())
    bars = sorted(doc["bars"], key=lambda b: b[0])
    return doc["point"], bars


def atr15_points(series, point, lookback=200):
    chunk = series[-lookback:]
    ranges = [(c["high"] - c["low"]) / point for c in chunk]
    return statistics.median(ranges) if ranges else 0.0


def run_family(symbol, point, bars):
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
    atr = atr15_points(series, point)
    if atr <= 0:
        return [], atr
    rows = []
    # targets and stops as multiples of the symbol's own M15 ATR, breakeven at
    # half a trigger with a quarter-trigger lock, exactly the shape of the
    # promoted gold family (TP 3.2x, SL 1.2x, BE 50 on an ATR near 640)
    for tp_mult, sl_mult in ((3.2, 1.2), (4.0, 1.2), (2.4, 1.2), (3.2, 2.0)):
        tp = round(tp_mult * atr)
        sl = round(sl_mult * atr)
        be = max(10, round(0.02 * tp))
        m5mod.BE_OFFSET = max(2.0, be / 2.0)
        cfg = {
            "m1_fast_ema": 9, "m5_fast_ema": 9,
            "m5_min_slope_points": 0,
            "min_body_ratio": 0.30,
            "rsi_period": 7, "rsi_overbought": 85, "rsi_oversold": 15,
            "rsi_bounce_buy_max": 30, "rsi_bounce_sell_min": 70,
            "min_rejection_wick": 0.5, "min_atr_points": 20,
            "_tp": tp, "_sl": sl, "_be": be,
        }
        trades = m5mod.replay(series, high_buckets, point, cfg)
        total = stats(trades)
        oos = stats(trades, start=len(trades) // 2)
        rows.append({"tp": tp, "sl": sl, "breakeven": be,
                     "atr15_points": round(atr, 1),
                     "total": total, "oos": oos,
                     "survivor": bool(total["trades"] >= 30 and total["net"] > 0
                                      and oos["net"] > 0 and total["pf"] >= 1.15)})
    return rows, atr


def main():
    results = []
    for symbol in CANDIDATES:
        loaded = load_symbol(symbol)
        if loaded is None:
            print(f"{symbol}: no history dumped — skipped", flush=True)
            continue
        point, bars = loaded
        t0 = time.time()
        rows, atr = run_family(symbol, point, bars)
        survivors = [r for r in rows if r["survivor"]]
        survivors.sort(key=lambda r: r["oos"]["net"], reverse=True)
        results.append({"symbol": symbol, "atr15_points": round(atr, 1),
                        "combos": len(rows), "survivors": survivors,
                        "best_by_oos": sorted(rows, key=lambda r: r["oos"]["net"], reverse=True)[:2],
                        "seconds": round(time.time() - t0, 1)})
        best = survivors[0] if survivors else sorted(rows, key=lambda r: r["oos"]["net"], reverse=True)[0]
        print(f"{symbol:12s} · atr15 {atr:7.1f} pts · {len(rows)} combos · "
              f"{len(survivors)} survivor(s) · best OOS {best['oos']['net']:+9.2f} USC · "
              f"pf {best['total']['pf']:.2f} · win {best['total']['win_rate']}% "
              f"({best['total']['trades']} trades)", flush=True)
    all_survivors = []
    for entry in results:
        for s in entry["survivors"]:
            s["symbol"] = entry["symbol"]
            all_survivors.append(s)
    all_survivors.sort(key=lambda r: r["oos"]["net"], reverse=True)
    OUT.write_text(json.dumps({
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "question": "can other instruments add profit? scored per symbol on its own real broker history",
        "survivor_rule": ">= 30 trades, total net > 0, out-of-sample net > 0, PF >= 1.15",
        "symbols": results,
        "survivors": all_survivors,
    }, indent=1))
    print("TOTAL SURVIVORS:", len(all_survivors))
    for s in all_survivors[:12]:
        print(f"  {s['symbol']:11s} tp{s['tp']} sl{s['sl']} be{s['breakeven']} · "
              f"OOS {s['oos']['net']:+9.2f} USC · pf {s['total']['pf']:.2f} · "
              f"win {s['total']['win_rate']}% · {s['total']['trades']} trades")


if __name__ == "__main__":
    main()
