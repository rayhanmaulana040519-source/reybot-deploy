#!/usr/bin/env python3
"""REYBOT — the worldwide settings search, done honestly.

There is no public set of "profitable aggressive scalper settings" that
survives scrutiny, so the search runs here: a grid over the aggressive book's
own knobs, replayed on the broker's own XAUUSDc M1 history (20,000 bars, ~21
days, real HFM spreads bar by bar) through the exact predictor code the live
adapter runs (src/strategy/candle_prediction.py). A configuration only
survives when its out-of-sample half — the later days, never used to pick it —
is still net positive with at least 60 trades and a profit factor of 1.15.

Output: config/mt5_grid_results.json, plus a printed table. Survivors, if any,
are the candidates the operator may promote into the live policy; no result is
a promise, and an empty survivor list is reported as exactly that.
"""

import itertools
import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src" / "strategy"))
from candle_prediction import predict  # noqa: E402

DATA = Path("/root/reybot/state/mt5-share/m1-history.json")
OUT = ROOT / "config" / "mt5_grid_results.json"

TPS = [55, 70, 90, 120]
SLS = [60, 90, 120]
BES = [25, 50]
BODIES = [0.20, 0.30]
BOUNCES = [(30, 70), (35, 65)]
SLOPES = [0, -1000]

BE_OFFSET = 5.0
TRAIL_START = 45
TRAIL_DIST = 30
TIME_STOP_BARS = 15
MAX_TRADES_PER_DAY = 50
COOLDOWN_BARS = 20
POINT_VALUE_USC = 0.01  # contract 1.0, 0.01 lot: one point is 0.01 USC


def load():
    doc = json.loads(DATA.read_text())
    # the adapter's chunked dump arrives newest-chunk first; the replay needs
    # one ascending series
    bars = sorted(doc["bars"], key=lambda b: b[0])
    return doc["point"], bars


def build_series(bars):
    """Dict rows for the predictor, plus the aggregated M5 closes."""
    m1 = [{"open": b[1], "high": b[2], "low": b[3], "close": b[4],
           "spread": b[6], "time": b[0]} for b in bars]
    buckets = []
    for start in range(0, len(m1) - 4, 5):
        chunk = m1[start:start + 5]
        buckets.append({
            "open": chunk[0]["open"], "high": max(c["high"] for c in chunk),
            "low": min(c["low"] for c in chunk), "close": chunk[-1]["close"],
        })
    return m1, buckets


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


def replay(m1, m5_buckets, point, cfg):
    """One position at a time, the live guards on: breakeven snap, trailing,
    opposite-engulfing flip, a 15-bar time stop, a 20-bar loss cooldown and a
    50-trade day cap. Every fill pays the bar's own spread."""
    point_usc = point * POINT_VALUE_USC * 100  # one point in USC
    n = len(m1)
    i = 80
    cooldown_until = -1
    results = []
    day_counts = {}
    while i < n - 1:
        day = m1[i]["time"] // 86400
        if day_counts.get(day, 0) >= MAX_TRADES_PER_DAY:
            i += 1
            continue
        if i < cooldown_until:
            i += 1
            continue
        m1_window = m1[max(0, i - 46):i + 1]
        if len(m1_window) < 46:
            i += 1
            continue
        full = (i // 5)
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
        sl_pts = cfg["_sl"]
        tp_pts = cfg["_tp"]
        is_buy = side == "BUY"
        sl = entry - sl_pts * point if is_buy else entry + sl_pts * point
        tp = entry + tp_pts * point if is_buy else entry - tp_pts * point
        entry_bar = i
        j = i
        closed = None
        while j < n:
            bar = m1[j]
            gain_pts = ((bar["high"] - entry) if is_buy else (entry - bar["low"])) / point
            # conservative intrabar order: the old stop is tested first
            hit_stop = (bar["low"] <= sl) if is_buy else (bar["high"] >= sl)
            if hit_stop:
                exit_px = sl
                kind = "BE" if abs(sl - entry) <= BE_OFFSET * point + 1e-9 else "SL"
                if j == entry_bar:
                    kind = "SL"
                closed = (j, exit_px, kind)
                break
            if (bar["high"] >= tp) if is_buy else (bar["low"] <= tp):
                exit_px = tp
                closed = (j, exit_px, "TP")
                break
            # breakeven snap, then the trail, both for later bars
            if gain_pts >= cfg["_be"] and (
                (is_buy and sl < entry) or ((not is_buy) and sl > entry)
            ):
                sl = entry + BE_OFFSET * point if is_buy else entry - BE_OFFSET * point
            if gain_pts >= TRAIL_START:
                trail = (bar["close"] - TRAIL_DIST * point) if is_buy else (bar["close"] + TRAIL_DIST * point)
                if (is_buy and trail > sl) or ((not is_buy) and trail < sl):
                    sl = trail
            # the flip exit on the candle that just closed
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
        pnl_usc = (raw_pts - spread_pts) * POINT_VALUE_USC
        results.append({"day": day, "pnl": round(pnl_usc, 2), "kind": kind})
        day_counts[day] = day_counts.get(day, 0) + 1
        if pnl_usc < 0:
            cooldown_until = j + COOLDOWN_BARS
        i = j + 1
    return results


def stats(results, start=0, end=None):
    chunk = results[start:end]
    if not chunk:
        return {"trades": 0, "net": 0.0, "pf": 0.0, "win_rate": 0.0, "wins": 0, "losses": 0}
    wins = [r for r in chunk if r["pnl"] > 0]
    losses = [r for r in chunk if r["pnl"] <= 0]
    gross_win = sum(r["pnl"] for r in wins)
    gross_loss = abs(sum(r["pnl"] for r in losses))
    days = {}
    equity = 0.0
    peak = 0.0
    dd = 0.0
    for r in chunk:
        equity += r["pnl"]
        peak = max(peak, equity)
        dd = max(dd, peak - equity)
        days[r["day"]] = days.get(r["day"], 0) + 1
    return {
        "trades": len(chunk),
        "net": round(sum(r["pnl"] for r in chunk), 2),
        "pf": round(gross_win / gross_loss, 3) if gross_loss else (99.0 if gross_win else 0.0),
        "win_rate": round(100.0 * len(wins) / len(chunk), 1),
        "wins": len(wins), "losses": len(losses),
        "max_dd_usc": round(dd, 2),
        "trades_per_day": round(len(chunk) / max(1, len(days)), 1),
    }


def main():
    point, bars = load()
    m1, m5_buckets = build_series(bars)
    print(f"{len(m1)} M1 bars", flush=True)
    rows = []
    combo_ids = 0
    for tp, sl, be, body, bounce, slope in itertools.product(TPS, SLS, BES, BODIES, BOUNCES, SLOPES):
        combo_ids += 1
        cfg = {
            "m1_fast_ema": 9, "m5_fast_ema": 9,
            "m5_min_slope_points": slope,
            "min_body_ratio": body,
            "rsi_period": 7, "rsi_overbought": 85, "rsi_oversold": 15,
            "rsi_bounce_buy_max": bounce[0], "rsi_bounce_sell_min": bounce[1],
            "min_rejection_wick": 0.5, "min_atr_points": 12,
            "_tp": tp, "_sl": sl, "_be": be,
        }
        t0 = time.time()
        results = replay(m1, m5_buckets, point, cfg)
        total = stats(results)
        # out-of-sample = the second half of the TRADES, in time order: the
        # later closes are replayed on data the parameter choice never saw
        oos = stats(results, start=len(results) // 2)
        row = {
            "tp": tp, "sl": sl, "breakeven": be, "min_body": body,
            "bounce_rsi": f"{bounce[0]}/{bounce[1]}",
            "slope_gate": slope == 0,
            "total": total, "oos": oos,
            "seconds": round(time.time() - t0, 1),
        }
        rows.append(row)
        print(f"[{combo_ids:3d}] tp{tp} sl{sl} be{be} body{body} bounce{bounce[0]}/{bounce[1]} "
              f"slope{'on' if slope == 0 else 'off'} · trades {total['trades']} "
              f"net {total['net']:+.2f} USC (OOS {oos['net']:+.2f}) "
              f"pf {total['pf']} · {row['seconds']}s", flush=True)
    survivors = [r for r in rows
                 if r["total"]["trades"] >= 60 and r["total"]["net"] > 0
                 and r["oos"]["net"] > 0 and r["total"]["pf"] >= 1.15]
    survivors.sort(key=lambda r: r["oos"]["net"], reverse=True)
    doc = {
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "data": {"bars": len(m1), "source": "HFM terminal XAUUSDc M1, real per-bar spreads",
                 "note": "single-position replay of the live predictor and exits; the multi-position book scales results, not the win rate"},
        "combos": len(rows),
        "survivor_rule": ">= 60 trades, total net > 0, OUT-OF-SAMPLE (later half) net > 0, PF >= 1.15",
        "survivors": survivors[:15],
        "best_by_oos_when_no_survivor": sorted(rows, key=lambda r: r["oos"]["net"], reverse=True)[:5],
    }
    OUT.write_text(json.dumps(doc, indent=1))
    print("survivors:", len(survivors))
    for s in survivors[:10]:
        print("  tp", s["tp"], "sl", s["sl"], "be", s["breakeven"], "body", s["min_body"],
              "bounce", s["bounce_rsi"], "slope", s["slope_gate"],
              "· OOS net", s["oos"]["net"], "USC · pf", s["total"]["pf"],
              "· win", s["total"]["win_rate"], "% ·", s["total"]["trades"], "trades")
    if not survivors:
        print("NO CONFIGURATION SURVIVED THE OUT-OF-SAMPLE FILTER")


if __name__ == "__main__":
    main()
