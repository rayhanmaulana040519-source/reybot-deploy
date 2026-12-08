#!/usr/bin/env python3
"""REYBOT — MetaTrader 5 cent-account adapter for XAUUSDc (HFM).

Real money, one symbol, one position. The module is deliberately small and
fail-closed: every guard in config/risk_policy_cent_xau.json is checked in code
before an order is sent, and a live order leaves only when MT5_LIVE_ARMED is
exactly "true". Secrets are read from the environment and are never printed.

Units: the account currency is USC (US cent). A 0.01 lot XAUUSDc position is
1 oz, so a $0.01 gold move is 1 USC and a $1.00 move is 100 USC. Points here are
broker points (0.01 price = 1 point on a 2-digit XAUUSDc quote).
"""

from __future__ import annotations

import json
import os
import sys
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

try:  # the official package exists inside the Wine container
    import MetaTrader5 as mt5  # type: ignore
except Exception:  # pragma: no cover - the VPS image
    mt5 = None

# When the terminal runs in its own container, this process reaches it over
# RPyC (mt5linux) instead of importing the Windows package. MT5_RPYC_HOST set
# to anything non-empty selects that path.
RPYC_HOST = os.environ.get("MT5_RPYC_HOST", "").strip()
RPYC_PORT = int(os.environ.get("MT5_RPYC_PORT", "8002") or 8002)
RPYC_MODE = bool(RPYC_HOST)


def load_mt5() -> object | None:
    """Return a MetaTrader5-shaped client: local package, or the remote one."""
    if mt5 is not None:
        return mt5
    if not RPYC_MODE:
        return None
    try:
        from mt5linux import MetaTrader5 as RemoteMT5  # type: ignore

        return RemoteMT5(host=RPYC_HOST, port=RPYC_PORT)
    except Exception:
        return None


MT5 = load_mt5()

POLICY_PATH = Path(os.environ.get("MT5_POLICY_PATH", "config/risk_policy_cent_xau.json"))
STATE_DIR = Path(os.environ.get("REYBOT_STATE_DIR", "state"))
STATE_PATH = STATE_DIR / "mt5-state.json"
SYMBOL = os.environ.get("MT5_SYMBOL", "XAUUSDc")
MAGIC = int(os.environ.get("MT5_MAGIC", "615100"))


def env_value(name: str, default: str = "") -> str:
    """A value may arrive from a .env line with quotes kept; strip only those.

    A defined-but-empty name stays empty, so a missing login is a missing login
    and never a silently wrong one.
    """
    raw = os.environ.get(name)
    if raw is None:
        return default
    text = str(raw).strip()
    if len(text) >= 2 and text[0] == text[-1] and text[0] in "\"'":
        text = text[1:-1].strip()
    return text


def now_utc() -> datetime:
    return datetime.now(timezone.utc)


def redact(text: str) -> str:
    out = str(text)
    for name in ("MT5_PASSWORD", "MT5_LOGIN", "TELEGRAM_BOT_TOKEN"):
        value = os.environ.get(name, "")
        if value:
            out = out.replace(value, "[REDACTED]")
    return out


def log(level: str, text: str) -> None:
    print(f"[MT5 {level.upper()}] {redact(text)}", flush=True)


@dataclass
class Policy:
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def symbol(self) -> str:
        return str(self.raw.get("symbol", SYMBOL))

    @property
    def lots(self) -> float:
        return float(self.raw.get("position", {}).get("fixed_lots", 0.01))

    @property
    def max_positions(self) -> int:
        return int(self.raw.get("account", {}).get("max_open_positions", 1))

    @property
    def max_spread_points(self) -> float:
        return float(self.raw.get("guards", {}).get("max_spread_points", 40))

    @property
    def stop_points(self) -> tuple[float, float]:
        g = self.raw.get("guards", {}).get("hard_stop_points", {})
        return float(g.get("min", 75)), float(g.get("max", 100))

    @property
    def take_profit_points(self) -> float:
        """The target in points: the reward side of the trade, independent of the
        stop, so a tight stop is never also a tight target."""
        return float(self.raw.get("guards", {}).get("take_profit_points", 300))

    @property
    def breakeven_points(self) -> float:
        return float(self.raw.get("guards", {}).get("breakeven_at_points", 80))

    @property
    def breakeven_offset(self) -> float:
        return float(self.raw.get("guards", {}).get("breakeven_offset_points", 5))

    @property
    def trail_start(self) -> float:
        return float(self.raw.get("guards", {}).get("trailing_start_points", 100))

    @property
    def trail_distance(self) -> float:
        return float(self.raw.get("guards", {}).get("trailing_distance_points", 80))

    @property
    def daily_loss_cap(self) -> float:
        return float(self.raw.get("guards", {}).get("daily_loss_cap_usc", 180))

    @property
    def max_trades_per_day(self) -> int:
        return int(self.raw.get("guards", {}).get("max_trades_per_day", 12))

    @property
    def cooldown_seconds(self) -> int:
        return int(self.raw.get("guards", {}).get("cooldown_after_loss_seconds", 600))

    @property
    def hold_limit(self) -> int:
        return int(self.raw.get("strategy", {}).get("hold_limit_seconds", 900))

    @property
    def breakout_bars(self) -> int:
        """How many 1m bars make the range the entry breaks: a shorter range
        is the aggressive setting, because it breaks more often."""
        return int(self.raw.get("strategy", {}).get("breakout_bars", 10))

    @property
    def stale_tick_seconds(self) -> int:
        return int(self.raw.get("guards", {}).get("fail_closed_on_stale_tick_seconds", 15))


def load_policy() -> Policy:
    try:
        raw = json.loads(POLICY_PATH.read_text(encoding="utf-8"))
    except Exception as exc:
        raise SystemExit(f"MT5 POLICY UNREADABLE — {exc}")
    if raw.get("policy_id") != "reybot-cent-xau-hfm-v1":
        raise SystemExit("MT5 POLICY ID MISMATCH")
    if raw.get("symbol") != SYMBOL:
        raise SystemExit("MT5 POLICY SYMBOL MISMATCH")
    if float(raw.get("account", {}).get("max_open_positions", 0)) > 1:
        raise SystemExit("MT5 POLICY MUST CAP ONE POSITION")
    if float(raw.get("position", {}).get("max_lots", 0)) > 0.01:
        raise SystemExit("MT5 POLICY MUST CAP 0.01 LOTS")
    return Policy(raw)


class Store:
    """Atomic JSON state on the mounted volume: day, PnL, trades, lessons."""

    def __init__(self) -> None:
        # a drive root (Z: in the Windows guest) cannot be created and does not
        # need to be: it is where the shared folder is already mounted
        try:
            STATE_DIR.mkdir(parents=True, exist_ok=True)
        except OSError:
            pass
        self.data = {
            "version": 1,
            "symbol": SYMBOL,
            "day": "",
            "day_start_equity": 0.0,
            "equity": 0.0,
            "trades_today": 0,
            "closed": [],
            "halted": "",
            "last_loss_at": 0.0,
            "last_trade_at": 0.0,
            "last_error": "",
            "updated_at": "",
        }
        self.load()

    def load(self) -> None:
        try:
            saved = json.loads(STATE_PATH.read_text(encoding="utf-8"))
            if isinstance(saved, dict) and saved.get("version") == 1:
                self.data.update(saved)
        except Exception:
            pass

    def save(self) -> None:
        self.data["updated_at"] = now_utc().isoformat()
        tmp = STATE_PATH.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.data, indent=1), encoding="utf-8")
        os.replace(tmp, STATE_PATH)
        try:
            os.chmod(STATE_PATH, 0o600)
        except Exception:
            pass

    def roll_day(self, equity: float) -> None:
        day = now_utc().strftime("%Y-%m-%d")
        fresh = self.data.get("day") != day
        if fresh:
            self.data["day"] = day
            self.data["trades_today"] = 0
            self.data["halted"] = ""
        # a day can roll while the account is still unfunded, which leaves that
        # day's opening equity at 0 and makes the daily loss cap unusable; the
        # first funded reading becomes the day's opening equity then
        if fresh or float(self.data.get("day_start_equity") or 0) <= 0 < float(equity):
            self.data["day_start_equity"] = float(equity)


# The last tick's stamp and when it was seen. MT5 answers `tick.time` in broker
# server time, which is hours away from UTC, so comparing it with the wall clock
# called every live tick stale; a stamp that stops moving is stale for real.
LAST_TICK: dict[str, float] = {"stamp": 0.0, "seen": 0.0}


def tick_is_stale(policy: "Policy", tick: Any) -> bool:
    stamp = float(getattr(tick, "time", 0) or 0)
    if not stamp:
        return True
    now = time.time()
    if stamp != LAST_TICK["stamp"]:
        LAST_TICK["stamp"] = stamp
        LAST_TICK["seen"] = now
        return False
    return bool(LAST_TICK["seen"]) and (now - LAST_TICK["seen"]) > policy.stale_tick_seconds


class Guard:
    """Every refusal is a reason code, never a silent guess."""

    @staticmethod
    def evaluate(policy: Policy, store: Store, info: Any, tick: Any, equity: float) -> list[str]:
        reasons: list[str] = []
        if MT5 is None:
            return ["MT5_PACKAGE_MISSING"]
        if info is None or tick is None:
            return ["NO_TICK"]
        if store.data.get("halted"):
            reasons.append(store.data["halted"])
        if tick_is_stale(policy, tick):
            reasons.append("STALE_TICK")
        spread_points = float(tick.ask - tick.bid) / float(info.point)
        if spread_points > policy.max_spread_points:
            reasons.append("SPREAD_TOO_WIDE")
        if len(MT5.positions_get(symbol=policy.symbol) or []) >= policy.max_positions:
            reasons.append("POSITION_LIMIT")
        if int(store.data.get("trades_today", 0)) >= policy.max_trades_per_day:
            reasons.append("DAILY_TRADE_LIMIT")
        loss_today = float(store.data.get("day_start_equity", equity)) - float(equity)
        if loss_today >= policy.daily_loss_cap:
            store.data["halted"] = "DAILY_LOSS_CAP"
            reasons.append("DAILY_LOSS_CAP")
        last_loss = float(store.data.get("last_loss_at", 0) or 0)
        if last_loss and (time.time() - last_loss) < policy.cooldown_seconds:
            reasons.append("COOLDOWN")
        return reasons


def init_mt5() -> bool:
    login = env_value("MT5_LOGIN")
    password = env_value("MT5_PASSWORD")
    server = env_value("MT5_SERVER")
    path = env_value("MT5_TERMINAL_PATH") or None
    if MT5 is None:
        log("er", "MetaTrader5 client is not available (no package, no RPyC)")
        return False
    if RPYC_MODE:
        # the terminal in its own container is already logged in; this only
        # attaches to it. The path is passed because the package looks the
        # terminal up in the registry of the user that installed it, which is
        # not the user this bridge runs as.
        term = env_value("MT5_TERMINAL_PATH") or r"C:\Program Files\MetaTrader 5\terminal64.exe"
        if not MT5.initialize(path=term):
            log("er", f"initialize failed — {MT5.last_error()}")
            return False
    else:
        if not (login and password and server):
            log("wa", "MT5_LOGIN / MT5_PASSWORD / MT5_SERVER are not set — adapter stays idle")
            return False
        kwargs: dict[str, Any] = {"login": int(login), "password": password, "server": server}
        if path:
            kwargs["path"] = path
        if not MT5.initialize(**kwargs):
            log("er", f"initialize failed — {MT5.last_error()}")
            return False
    info = MT5.symbol_info(SYMBOL)
    if info is None:
        log("er", f"symbol {SYMBOL} is unknown on this server")
        return False
    if not info.visible:
        MT5.symbol_select(SYMBOL, True)
    log("ok", f"connected · {SYMBOL} · digits {info.digits} · point {info.point}")
    return True


def send_telegram(text: str) -> None:
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    chat = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    if not (token and chat):
        return
    try:
        import urllib.request

        body = json.dumps({"chat_id": chat, "text": text, "parse_mode": "HTML"}).encode()
        req = urllib.request.Request(
            f"https://api.telegram.org/bot{token}/sendMessage",
            data=body,
            headers={"content-type": "application/json"},
        )
        urllib.request.urlopen(req, timeout=10).read()
    except Exception as exc:  # a notifier must never stop the loop
        log("wa", f"telegram failed — {exc}")


def account_snapshot(policy: Policy) -> dict[str, Any]:
    acc = MT5.account_info()
    if acc is None:
        return {"available": False}
    equity = float(acc.equity)
    positions = MT5.positions_get(symbol=policy.symbol) or []
    info = MT5.symbol_info(policy.symbol)
    tick = MT5.symbol_info_tick(policy.symbol)
    spread_points = 0.0
    if info and tick:
        spread_points = (float(tick.ask) - float(tick.bid)) / float(info.point)
    idr_rate = float(os.environ.get("USC_TO_IDR", "162.6") or 162.6)
    return {
        "available": True,
        "venue": "MT5 HFM CENT",
        "symbol": policy.symbol,
        "currency": "USC",
        "balance": float(acc.balance),
        "equity": equity,
        "margin": float(acc.margin),
        "margin_free": float(acc.margin_free),
        "margin_level": float(acc.margin_level or 0),
        "leverage": int(acc.leverage or 0),
        "spread_points": spread_points,
        "approx_idr": round(equity / 100.0 * idr_rate, 2),
        "positions": [
            {
                "ticket": int(p.ticket),
                "type": "BUY" if p.type == 0 else "SELL",
                "volume": float(p.volume),
                "price_open": float(p.price_open),
                "sl": float(p.sl),
                "tp": float(p.tp),
                "profit": float(p.profit),
            }
            for p in positions
        ],
        "as_of": now_utc().isoformat(),
    }


def manage_open(policy: Policy, store: Store) -> None:
    """Breakeven at +80 points, then a trailing stop; a time stop at the limit."""
    positions = MT5.positions_get(symbol=policy.symbol) or []
    info = MT5.symbol_info(policy.symbol)
    tick = MT5.symbol_info_tick(policy.symbol)
    if not info or not tick:
        return
    point = float(info.point)
    for p in positions:
        is_buy = p.type == 0
        price = float(tick.bid if is_buy else tick.ask)
        gain_points = (price - p.price_open) / point if is_buy else (p.price_open - price) / point
        sl = float(p.sl)
        new_sl = sl
        if gain_points >= policy.breakeven_points and (
            (is_buy and (sl == 0 or sl < p.price_open)) or ((not is_buy) and (sl == 0 or sl > p.price_open))
        ):
            new_sl = p.price_open + policy.breakeven_offset * point if is_buy else p.price_open - policy.breakeven_offset * point
            log("ok", f"breakeven snap on ticket {p.ticket} at +{gain_points:.0f} points")
        if gain_points >= policy.trail_start:
            trail = price - policy.trail_distance * point if is_buy else price + policy.trail_distance * point
            if (is_buy and trail > new_sl) or ((not is_buy) and (trail < new_sl)):
                new_sl = trail
        if new_sl != sl:
            req = {
                "action": MT5.TRADE_ACTION_SLTP,
                "symbol": policy.symbol,
                "position": int(p.ticket),
                "sl": round(new_sl, int(info.digits)),
                "tp": float(p.tp),
                "magic": MAGIC,
            }
            res = MT5.order_send(req)
            if res is None or res.retcode != MT5.TRADE_RETCODE_DONE:
                log("wa", f"SL move refused on {p.ticket} — {getattr(res, 'retcode', 'none')}")
        opened = float(getattr(p, "time", 0) or 0)
        if opened and (time.time() - opened) >= policy.hold_limit:
            close_position(policy, p, "TIME_STOP", store)


def close_position(policy: Policy, position: Any, reason: str, store: Store) -> None:
    info = MT5.symbol_info(policy.symbol)
    tick = MT5.symbol_info_tick(policy.symbol)
    if not info or not tick:
        return
    is_buy = position.type == 0
    req = {
        "action": MT5.TRADE_ACTION_DEAL,
        "symbol": policy.symbol,
        "position": int(position.ticket),
        "volume": float(position.volume),
        "type": MT5.ORDER_TYPE_SELL if is_buy else MT5.ORDER_TYPE_BUY,
        "price": float(tick.bid if is_buy else tick.ask),
        "deviation": int(policy.raw.get("position", {}).get("deviation_points", 20)),
        "magic": MAGIC,
        "comment": f"reybot {reason}"[:31],
    }
    # a close is a deal too, so it needs the filling mode this symbol takes
    res = None
    for filling in fill_modes(info):
        req["type_filling"] = filling
        res = MT5.order_send(req)
        if res is not None and res.retcode == MT5.TRADE_RETCODE_DONE:
            break
        if getattr(res, "retcode", 0) != 10030:
            break
    if res is not None and res.retcode == MT5.TRADE_RETCODE_DONE:
        log("ok", f"closed {position.ticket} — {reason}")
        send_telegram(f"<b>REYBOT · MT5 CLOSE</b>\n{policy.symbol} · {reason} · {float(position.profit):.2f} USC")
        if float(position.profit) < 0:
            store.data["last_loss_at"] = time.time()
        store.data["closed"] = (store.data.get("closed", []) + [{
            "ticket": int(position.ticket),
            "profit": float(position.profit),
            "reason": reason,
            "at": now_utc().isoformat(),
        }])[-100:]
        store.save()
    else:
        log("wa", f"close refused on {position.ticket} — {getattr(res, 'retcode', 'none')}")


def momentum_signal(policy: Policy) -> str | None:
    """A 1m breakout of the last `breakout_bars` closes, or None."""
    span = max(6, policy.breakout_bars)
    rates = MT5.copy_rates_from_pos(policy.symbol, MT5.TIMEFRAME_M1, 0, span + 20)
    if rates is None or len(rates) < span + 5:
        return None
    highs = [float(r["high"]) for r in rates]
    lows = [float(r["low"]) for r in rates]
    closes = [float(r["close"]) for r in rates]
    last = closes[-1]
    prior_high = max(highs[-(span + 1):-1])
    prior_low = min(lows[-(span + 1):-1])
    atr = sum(highs[i] - lows[i] for i in range(-14, 0)) / 14.0
    info = MT5.symbol_info(policy.symbol)
    if not info or atr / float(info.point) < float(policy.raw.get("strategy", {}).get("min_atr_points", 12)):
        return None
    if last > prior_high:
        return "BUY"
    if last < prior_low:
        return "SELL"
    return None


def fill_modes(info: Any) -> list[int]:
    """The filling modes the symbol advertises, nearest-to-IOC first.

    XAUUSDc on the HFM cent server refused IOC with retcode 10030
    (invalid filling), so the order is sent with each advertised mode until the
    server takes one."""
    advertised = int(getattr(info, "filling_mode", 0) or 0)
    modes: list[int] = []
    if advertised & 2:  # SYMBOL_FILLING_IOC
        modes.append(MT5.ORDER_FILLING_IOC)
    if advertised & 1:  # SYMBOL_FILLING_FOK
        modes.append(MT5.ORDER_FILLING_FOK)
    modes.append(MT5.ORDER_FILLING_RETURN)
    return modes


def open_order(policy: Policy, side: str, store: Store) -> None:
    info = MT5.symbol_info(policy.symbol)
    tick = MT5.symbol_info_tick(policy.symbol)
    if not info or not tick:
        return
    # fail closed: an unfunded or restricted account answers trade_allowed false,
    # and the server would refuse the order anyway
    account = MT5.account_info()
    if account is None or not bool(account.trade_allowed):
        log("wa", "account does not allow trading — no order sent")
        return
    point = float(info.point)
    stop_points = min(max(policy.stop_points[0], 75.0), policy.stop_points[1])
    target_points = policy.take_profit_points
    is_buy = side == "BUY"
    price = float(tick.ask if is_buy else tick.bid)
    sl = price - stop_points * point if is_buy else price + stop_points * point
    tp = price + target_points * point if is_buy else price - target_points * point
    req = {
        "action": MT5.TRADE_ACTION_DEAL,
        "symbol": policy.symbol,
        "volume": policy.lots,
        "type": MT5.ORDER_TYPE_BUY if is_buy else MT5.ORDER_TYPE_SELL,
        "price": price,
        "sl": round(sl, int(info.digits)),
        "tp": round(tp, int(info.digits)),
        "deviation": int(policy.raw.get("position", {}).get("deviation_points", 20)),
        "magic": MAGIC,
        "comment": "reybot xau scalp"[:31],
    }
    res = None
    for filling in fill_modes(info):
        req["type_filling"] = filling
        res = MT5.order_send(req)
        if res is not None and res.retcode == MT5.TRADE_RETCODE_DONE:
            break
        # 10030 is an unsupported filling mode for this symbol, so the next one
        # that the symbol advertises is tried; any other code is final
        if getattr(res, "retcode", 0) != 10030:
            break
    if res is None or res.retcode != MT5.TRADE_RETCODE_DONE:
        log("er", f"order refused — retcode {getattr(res, 'retcode', 'none')} "
                  f"({getattr(res, 'comment', '')})")
        return
    store.data["trades_today"] = int(store.data.get("trades_today", 0)) + 1
    store.data["last_trade_at"] = time.time()
    store.save()
    log("ok", f"{side} {policy.lots} {policy.symbol} at {price} · "
              f"SL {stop_points:.0f} pts · TP {target_points:.0f} pts")
    send_telegram(
        f"<b>REYBOT · MT5 OPEN</b>\n{policy.symbol} · {side} {policy.lots} lot\n"
        f"entry {price:.2f} · SL {stop_points:.0f} pts · TP {target_points:.0f} pts\n"
        f"paper of record: LIVE CENT ACCOUNT"
    )


def main() -> int:
    policy = load_policy()
    store = Store()
    armed = os.environ.get("MT5_LIVE_ARMED", "").strip().lower() == "true"
    # the browser terminal reads the arm state from here: it is the guest that
    # sends the order, so the server's own environment cannot answer it
    store.data["live_armed"] = armed
    store.save()
    log("ok", f"policy {policy.raw.get('policy_id')} · {policy.symbol} · lots {policy.lots} · "
              f"live_armed={armed}")
    log("ok", f"risk · stop {policy.stop_points[0]:.0f}-{policy.stop_points[1]:.0f} pts · "
              f"tp {policy.take_profit_points:.0f} pts · breakeven {policy.breakeven_points:.0f} pts · "
              f"trail {policy.trail_start:.0f}/{policy.trail_distance:.0f} pts · "
              f"daily cap {policy.daily_loss_cap:.0f} USC")
    # The terminal may still be starting, or sitting on its login dialog. This
    # retries instead of exiting: an exit would restart the container in a loop
    # and bury the real reason in the log.
    retry = int(os.environ.get("MT5_INIT_RETRY_SECONDS", "20") or 20)
    announced = False
    while not init_mt5():
        store.data["last_error"] = "MT5_NOT_CONNECTED"
        store.save()
        if not announced:
            log("wa", f"terminal not ready — retrying every {retry}s; log in on the VNC "
                      f"desktop if it is waiting for an account")
            announced = True
        time.sleep(retry)
    log("ok", "terminal attached")
    snap = account_snapshot(policy)
    if snap.get("available"):
        store.roll_day(snap["equity"])
        store.data["equity"] = snap["equity"]
        # the whole account, so the browser terminal can show the balance and the
        # open position of the host that actually sends the orders
        store.data["account"] = snap
        store.save()
    interval = int(os.environ.get("MT5_POLL_SECONDS", "10"))
    while True:
        try:
            snap = account_snapshot(policy)
            if not snap.get("available"):
                store.data["last_error"] = "NO_ACCOUNT"
                store.save()
                time.sleep(interval)
                continue
            store.roll_day(snap["equity"])
            store.data["equity"] = snap["equity"]
            store.data["account"] = snap
            info = MT5.symbol_info(policy.symbol)
            tick = MT5.symbol_info_tick(policy.symbol)
            reasons = Guard.evaluate(policy, store, info, tick, snap["equity"])
            if reasons:
                store.data["last_error"] = ",".join(reasons)
                store.save()
            else:
                store.data["last_error"] = ""
                manage_open(policy, store)
                if not (MT5.positions_get(symbol=policy.symbol) or []):
                    side = momentum_signal(policy)
                    if side and armed:
                        open_order(policy, side, store)
                    elif side and not armed:
                        log("wa", f"signal {side} held — MT5_LIVE_ARMED is not true")
            store.save()
        except Exception as exc:  # keep the loop alive, keep the reason visible
            store.data["last_error"] = redact(str(exc))
            store.save()
            log("er", str(exc))
        time.sleep(interval)


if __name__ == "__main__":
    sys.exit(main())
