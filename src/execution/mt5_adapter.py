#!/usr/bin/env python3
"""REYBOT — MetaTrader 5 cent-account adapter for XAUUSDc (HFM).

Real money, one symbol, one position. The module is deliberately small and
fail-closed: every guard in config/risk_policy_cent_xau.json is checked in code
before an order is sent, and a live order leaves only when MT5_LIVE_ARMED is
exactly "true". Secrets are read from the environment and are never printed.

Units: the account currency is USC (US cent). The contract size measured on
XAUUSDc is 1.0, so a 0.01 lot position is 0.01 oz: one point (0.01 of price) is
0.01 USC and a 100-point move is 1.00 USC. Points here are broker points (0.01
price = 1 point on a 2-digit XAUUSDc quote).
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

# The candle prediction engine lives in src/strategy and is copied beside this
# adapter for the guest, so it is found either way: next to this file, or one
# level up in src/strategy.
for _strategy_dir in (Path(__file__).resolve().parent,
                      Path(__file__).resolve().parent.parent / "strategy"):
    if (_strategy_dir / "candle_prediction.py").exists():
        sys.path.insert(0, str(_strategy_dir))
        break
from candle_prediction import can_pyramid, ema, opposite_engulfing, predict, rsi as rsi_of  # noqa: E402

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

# The AI candle brain: this adapter holds no secret, so the model call happens
# on the Linux host that already keeps the Gemini slots and the Groq fallback.
# One request file per closed M1 candle goes onto the share, one reply file
# comes back (brain-reply-<id>.json, a name the guest has never seen, so the
# SMB client cache cannot serve it in a stuck state); while no reply names
# this candle, the deterministic rules decide.
BRAIN_REQUEST = STATE_DIR / "brain-request.json"
BRAIN_WAIT_SECONDS = float(os.environ.get("MT5_BRAIN_WAIT_SECONDS", "10") or 10)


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


LOG_TAG = ""


def log(level: str, text: str) -> None:
    tag = f" {LOG_TAG} ·" if LOG_TAG else ""
    print(f"[MT5 {level.upper()}]{tag} {redact(text)}", flush=True)


def unarmed_note(store: "Store") -> str:
    """Why this book is not sending: the operator's arm switch, or the book's
    own circuit breaker, which disarmed itself and waits for the operator.
    Telling them apart is the difference between a switch and a latch."""
    reason = str(store.data.get("disarm_reason") or "")
    if reason:
        return f"the book disarmed itself · {reason}"
    return "MT5_LIVE_ARMED is not true"


@dataclass
class Policy:
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def magic(self) -> int:
        """Each book stamps its own magic, so a multi-book process never
        touches another book's positions."""
        return int(self.raw.get("position", {}).get("magic", MAGIC))

    @property
    def symbol(self) -> str:
        return str(self.raw.get("symbol", SYMBOL))

    @property
    def lots(self) -> float:
        return float(self.raw.get("position", {}).get("fixed_lots", 0.01))

    @property
    def max_positions(self) -> int:
        return int(self.raw.get("account", {}).get("max_open_positions", 10))

    @property
    def max_total_lots(self) -> float:
        return float(self.raw.get("account", {}).get("max_total_lots", 0.10))

    @property
    def max_lots(self) -> float:
        """The hard cap on one order, from this book's own position block: the
        profit ladder sizes up to it, and nothing ever passes it."""
        return float(self.raw.get("position", {}).get("max_lots", 0.01))

    @property
    def conviction_confidence(self) -> float:
        """How sure the brain must be before an entry goes out at the full cap
        instead of the base lot: at or above this, one order at the cap; below
        it, the base lot and nothing in between."""
        return float(self.raw.get("guards", {}).get("conviction_confidence", 70))

    @property
    def max_spread_points(self) -> float:
        return float(self.raw.get("guards", {}).get("max_spread_points", 45))

    @property
    def stop_points(self) -> tuple[float, float]:
        g = self.raw.get("guards", {}).get("hard_stop_points", {})
        return float(g.get("min", 220)), float(g.get("max", 220))

    @property
    def take_profit_range(self) -> tuple[float, float]:
        """The target is a band, not a number: the adapter aims inside it."""
        g = self.raw.get("guards", {}).get("take_profit_points", {})
        if isinstance(g, (int, float)):
            return float(g), float(g)
        return float(g.get("min", 380)), float(g.get("max", 450))

    @property
    def take_profit_points(self) -> float:
        """The middle of the target band, so a stop and a target never differ by
        accident when only one of them is written."""
        low, high = self.take_profit_range
        return (low + high) / 2.0

    @property
    def breakeven_points(self) -> float:
        return float(self.raw.get("guards", {}).get("breakeven_at_points", 120))

    @property
    def breakeven_offset(self) -> float:
        return float(self.raw.get("guards", {}).get("breakeven_offset_points", 15))

    @property
    def trail_start(self) -> float:
        return float(self.raw.get("guards", {}).get("trailing_start_points", 200))

    @property
    def trail_distance(self) -> float:
        return float(self.raw.get("guards", {}).get("trailing_distance_points", 100))

    @property
    def daily_loss_cap_pct(self) -> float:
        """A cap written as a share of the day's opening equity, so 5% stays 5%
        as the balance moves; 0 falls back to the fixed USC number."""
        return float(self.raw.get("guards", {}).get("daily_loss_cap_pct", 0) or 0)

    @property
    def daily_loss_cap(self) -> float:
        return float(self.raw.get("guards", {}).get("daily_loss_cap_usc", 160))

    @property
    def max_trades_per_day(self) -> int:
        return int(self.raw.get("guards", {}).get("max_trades_per_day", 20))

    @property
    def cooldown_seconds(self) -> int:
        return int(self.raw.get("guards", {}).get("cooldown_after_loss_seconds", 240))

    @property
    def hold_limit(self) -> int:
        return int(self.raw.get("strategy", {}).get("hold_limit_seconds", 900))

    @property
    def candle_flip_exit(self) -> bool:
        """The early cut-loss: an opposite engulfing M1 candle takes the minus
        and thin part of the book out before the hard stop."""
        return bool(self.raw.get("strategy", {}).get("candle_flip_exit", True))

    @property
    def momentum_entry(self) -> bool:
        """The operator's aggressive entry: when the four rules have no side,
        the last closed candle's own direction is taken instead of waiting for
        a breakout that may never come."""
        return bool(self.raw.get("strategy", {}).get("momentum_entry", False))

    @property
    def momentum_body_ratio(self) -> float:
        """How much of the last closed candle must be body before its direction
        is treated as a signal rather than noise."""
        return float(self.raw.get("strategy", {}).get("momentum_body_ratio", 0.5))

    @property
    def reverse_exit(self) -> bool:
        """The operator's quick exit: a decisive candle against the book takes
        the trade out at once, profit or not, instead of waiting."""
        return bool(self.raw.get("strategy", {}).get("reverse_exit", False))

    @property
    def reverse_exit_body_ratio(self) -> float:
        """How much of that candle must be body before it closes the book."""
        return float(self.raw.get("strategy", {}).get("reverse_exit_body_ratio", 0.5))

    @property
    def candle_flip_max_profit_usc(self) -> float:
        """A position is flip-closed only while it floats at or under this."""
        return float(self.raw.get("strategy", {}).get("candle_flip_max_profit_usc", 0.0))

    @property
    def entry_cooldown_seconds(self) -> int:
        """The lull between two orders, so one candle's move is taken once."""
        return int(self.raw.get("guards", {}).get("cooldown_between_entries_seconds", 10))

    @property
    def max_unprotected_positions(self) -> int:
        """The two immediate shots: how many positions may float without an
        at-breakeven stop before the book takes nothing new."""
        return int(self.raw.get("pyramiding", {}).get("max_unprotected_positions", 2))

    @property
    def basket_target_usc(self) -> float:
        """The whole book is banked at this much floating profit."""
        return float(self.raw.get("guards", {}).get("basket_target_usc", 0.9))

    @property
    def basket_giveback_usc(self) -> float:
        """…once it gives back this much from its own peak, momentum weakened."""
        return float(self.raw.get("guards", {}).get("basket_giveback_usc", 0.3))

    @property
    def intrabar_seconds(self) -> int:
        """How often the brain is asked again while positions are open."""
        return int(self.raw.get("guards", {}).get("intrabar_seconds", 15))

    @property
    def target_streak(self) -> int:
        """The operator's objective: this many profitable closes in a row."""
        return int(self.raw.get("objective", {}).get("target_streak", 5))

    @property
    def rebuild_confidence(self) -> int:
        """After a broken streak the brain is asked for this much confidence."""
        return int(self.raw.get("objective", {}).get("rebuild_confidence", 70))

    @property
    def rebuild_body_ratio(self) -> float:
        """…and the fallback trigger needs this strong a candle."""
        return float(self.raw.get("objective", {}).get("rebuild_body_ratio", 0.5))

    @property
    def entry_timeframe(self) -> str:
        """The chart the predictor reads: "1m" (the original aggressive
        per-candle book) or "15m" (the promoted wide-target family)."""
        return str(self.raw.get("strategy", {}).get("entry_timeframe", "1m"))

    @property
    def strategy_mode(self) -> str:
        """PREDICT (the per-candle family) or GRID_BASKET (XAU Grid Basket
        v1.11: flat layers, basket TP and trailing, no per-position stop)."""
        return str(self.raw.get("strategy", {}).get("mode", "PREDICT"))

    @property
    def grid_cfg(self) -> dict[str, Any]:
        return dict(self.raw.get("grid", {}))

    @property
    def basket_cfg(self) -> dict[str, Any]:
        return dict(self.raw.get("basket", {}))

    @property
    def lot_ladder(self) -> dict[str, Any]:
        return dict(self.raw.get("lot_ladder", {}))

    @property
    def candle_decision_timeframe(self) -> int:
        return MT5.TIMEFRAME_M15 if self.entry_timeframe == "15m" else MT5.TIMEFRAME_M1

    @property
    def adaptive_spread_buffer(self) -> float:
        """Entries need a spread within this much of the session's tightest."""
        return float(self.raw.get("guards", {}).get("adaptive_spread_buffer_points", 6))

    @property
    def spread_window_seconds(self) -> int:
        """How long the tightest spread is remembered."""
        return int(self.raw.get("guards", {}).get("spread_window_seconds", 1800))

    @property
    def rollover_block_minutes(self) -> int:
        """Entries are blocked this many minutes around the server rollover."""
        return int(self.raw.get("guards", {}).get("rollover_block_minutes", 15))

    @property
    def armed_override(self) -> bool | None:
        """A book may carry its own arm switch: "armed": false in the policy
        pauses exactly that book while the others keep trading. Absent means
        the global MT5_LIVE_ARMED decides, as always."""
        raw = self.raw.get("armed")
        return None if raw is None else bool(raw)

    @property
    def blocked_hours_server(self) -> list[int]:
        """Server hours where entries are refused — measured from the 515-day
        replay as the hours that consistently lose (00:00 rollover, 19:00)."""
        return [int(h) for h in self.raw.get("guards", {}).get("blocked_hours_server", [])]

    @property
    def equity_floor_pct(self) -> float:
        """The account-level circuit breaker: when equity falls this far below
        its peak since funding, the book disarms itself and asks for help."""
        return float(self.raw.get("guards", {}).get("equity_floor_pct", 25))

    @property
    def strategy_cfg(self) -> dict[str, Any]:
        """The candle prediction rules, read straight from this document."""
        return dict(self.raw.get("strategy", {}))

    @property
    def pyramid_cfg(self) -> dict[str, Any]:
        return dict(self.raw.get("pyramiding", {}))

    @property
    def close_on_reversal(self) -> bool:
        return bool(self.raw.get("strategy", {}).get("close_on_opposite_candle", True))

    @property
    def stale_tick_seconds(self) -> int:
        return int(self.raw.get("guards", {}).get("fail_closed_on_stale_tick_seconds", 15))

    # ---- the pip scalper book (the operator's own MQL5 design) --------------
    @property
    def pip_mode(self) -> bool:
        """A book may run the operator's pip scalper instead of the candle
        engine: MA20 + RSI entry, pips for the stop and the target."""
        return self.strategy_mode == "PIP_SCALPER"

    @property
    def pip_size(self) -> float:
        """One pip in price: ten points on a 2, 3 or 5 digit quote, so on
        XAUUSDc (point 0.01) one pip is 0.10 and never 0.01."""
        digits = int(self.raw.get("_digits", 2))
        point = float(self.raw.get("_point", 0.01))
        return point * 10.0 if digits in (2, 3, 5) else point

    @property
    def pip_tp_pips(self) -> float:
        return float(self.raw.get("strategy", {}).get("take_profit_pips", 12.0))

    @property
    def pip_sl_pips(self) -> float:
        return float(self.raw.get("strategy", {}).get("stop_loss_pips", 6.0))

    @property
    def ma_period(self) -> int:
        return int(self.raw.get("strategy", {}).get("ma_period", 20))

    @property
    def sideways_points(self) -> float:
        return float(self.raw.get("strategy", {}).get("sideways_points", 3.0))

    @property
    def pip_rsi_period(self) -> int:
        return int(self.raw.get("strategy", {}).get("rsi_period", 14))

    @property
    def pip_rsi_buy_min(self) -> float:
        return float(self.raw.get("strategy", {}).get("rsi_buy_min", 55.0))

    @property
    def pip_rsi_sell_max(self) -> float:
        return float(self.raw.get("strategy", {}).get("rsi_sell_max", 45.0))

    @property
    def pip_trail_start_pips(self) -> float:
        return float(self.raw.get("guards", {}).get("trail_start_pips", 8.0))

    @property
    def pip_trail_pips(self) -> float:
        return float(self.raw.get("guards", {}).get("trail_pips", 4.0))

    @property
    def money_management(self) -> bool:
        return bool(self.raw.get("position", {}).get("use_money_management", True))

    @property
    def risk_percent(self) -> float:
        return float(self.raw.get("position", {}).get("risk_percent", 2.0))

    @property
    def martingale_enabled(self) -> bool:
        return bool(self.raw.get("guards", {}).get("martingale", True))

    @property
    def martingale_max_level(self) -> int:
        return int(self.raw.get("guards", {}).get("martingale_max_level", 2))

    @property
    def profit_to_account(self) -> float:
        """Account units per one unit of the profit currency, when they differ:
        a USD-quoted pair on a USC account needs 100, USDSGD about 74.6. 0 keeps
        the account currency's own 100/1 rule."""
        return float(self.raw.get("position", {}).get("profit_to_account", 0) or 0)

    @property
    def basket_target_pips(self) -> float:
        """The whole pip book banks when its summed profit reaches this many
        pips; 0 leaves the per-position target alone."""
        return float(self.raw.get("guards", {}).get("basket_target_pips", 0) or 0)

    @property
    def tight_trail_start(self) -> float:
        """The operator's tight trail: profit in points before it arms, and 0
        switches it off so the book keeps the wider trail its mode defines."""
        return float(self.raw.get("guards", {}).get("tight_trail_start_points", 0) or 0)

    @property
    def tight_trail_distance(self) -> float:
        """How far behind the price the tight trail keeps the stop, in points."""
        return float(self.raw.get("guards", {}).get("tight_trail_distance_points", 0) or 0)

    @property
    def tight_trail_step(self) -> float:
        """The smallest move that is worth sending, in points."""
        return float(self.raw.get("guards", {}).get("tight_trail_step_points", 0) or 0)

    @property
    def pip_trend_mode(self) -> bool:
        """A trend that already crossed the MA20 is joined on the next closed
        candle, instead of the book waiting for a fresh cross that a strong
        trend never makes. Off unless the policy asks for it."""
        return bool(self.raw.get("strategy", {}).get("trend_continuation", False))


def load_policy(path: str | None = None, expected_symbol: str | None = None) -> Policy:
    target = path or POLICY_PATH
    symbol = expected_symbol or SYMBOL
    try:
        raw = json.loads(Path(target).read_text(encoding="utf-8"))
    except Exception as exc:
        raise SystemExit(f"MT5 POLICY UNREADABLE — {exc}")
    if not str(raw.get("policy_id", "")).startswith(("reybot-cent-xau",
                                                      "reybot-cent-usdsgd")):
        raise SystemExit("MT5 POLICY ID MISMATCH")
    if raw.get("symbol") != symbol:
        raise SystemExit("MT5 POLICY SYMBOL MISMATCH")
    if raw.get("strategy", {}).get("mode") == "PIP_SCALPER":
        # the pip book sizes the lot from the balance at 2% risk, so its cap is
        # the money-management cap and not the fixed 0.01 of the other books
        if float(raw.get("position", {}).get("max_lots", 0)) > 0.50:
            raise SystemExit("MT5 PIP POLICY MUST CAP 0.50 LOTS PER POSITION")
        if float(raw.get("account", {}).get("max_total_lots", 0)) > 0.50:
            raise SystemExit("MT5 PIP POLICY MUST CAP 0.50 LOTS IN TOTAL")
        return Policy(raw)
    if float(raw.get("account", {}).get("max_open_positions", 0)) > 10:
        raise SystemExit("MT5 POLICY MUST CAP TEN POSITIONS")
    # the operator's profit ladder sizes the next entry up to 0.04 after a run
    # of winners, so 0.04 is the ceiling this check now guards; nothing above
    # it is ever accepted, whatever a policy file says
    if float(raw.get("position", {}).get("max_lots", 0)) > 0.04:
        raise SystemExit("MT5 POLICY MUST CAP 0.04 LOTS PER POSITION")
    # ten books can now hold ten positions at once, each sized up to 0.04, so
    # the total is 0.40; nothing above that is ever accepted
    if float(raw.get("account", {}).get("max_total_lots", 0)) > 0.40:
        raise SystemExit("MT5 POLICY MUST CAP 0.40 LOTS IN TOTAL")
    return Policy(raw)


class Store:
    """Atomic JSON state on the mounted volume: day, PnL, trades, lessons."""

    def __init__(self, path: Path | None = None) -> None:
        # a drive root (Z: in the Windows guest) cannot be created and does not
        # need to be: it is where the shared folder is already mounted
        try:
            STATE_DIR.mkdir(parents=True, exist_ok=True)
        except OSError:
            pass
        self.path = Path(path) if path else STATE_PATH
        self.data = {
            "version": 1,
            "symbol": SYMBOL,
            "day": "",
            "day_start_equity": 0.0,
            "equity": 0.0,
            "trades_today": 0,
            "closed": [],
            "halted": "",
            "win_streak": 0,
            "best_win_streak": 0,
            "last_loss_at": 0.0,
            "last_trade_at": 0.0,
            "last_error": "",
            "updated_at": "",
        }
        self.load()

    def load(self) -> None:
        try:
            saved = json.loads(self.path.read_text(encoding="utf-8"))
            if isinstance(saved, dict) and saved.get("version") == 1:
                self.data.update(saved)
        except Exception:
            pass

    def save(self) -> None:
        self.data["updated_at"] = now_utc().isoformat()
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.data, indent=1), encoding="utf-8")
        os.replace(tmp, self.path)
        try:
            os.chmod(self.path, 0o600)
        except Exception:
            pass

    def roll_day(self, equity: float) -> None:
        day = now_utc().strftime("%Y-%m-%d")
        fresh = self.data.get("day") != day
        if fresh:
            self.data["day"] = day
            self.data["trades_today"] = 0
            self.data["halted"] = ""
            self.data["sl_streak"] = 0
            self.data["sl_streak_side"] = ""
            # the streak objective is a per-day race; the best streak persists
            self.data["win_streak"] = 0
            self.data["day_results"] = []
            self.data["spread_min_points"] = 0
            self.data["spread_min_at"] = 0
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
        # a zero turns that daily limit off, on the operator's order: the book
        # then keeps running all day, and the spread guard, the position cap and
        # the equity floor are what stand behind it
        daily_trades = policy.max_trades_per_day
        if daily_trades > 0 and int(store.data.get("trades_today", 0)) >= daily_trades:
            reasons.append("DAILY_TRADE_LIMIT")
        loss_today = float(store.data.get("day_start_equity", equity)) - float(equity)
        # the 5% style cap is a share of the day's opening equity, so it stays
        # 5% as the balance moves; a policy with only the USC number uses it
        cap = policy.daily_loss_cap
        if policy.daily_loss_cap_pct > 0:
            cap = (float(store.data.get("day_start_equity") or equity)
                   * policy.daily_loss_cap_pct / 100.0)
        if cap > 0 and loss_today >= cap:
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
                "magic": policy.magic,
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
        "magic": policy.magic,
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
        send_telegram(f"<b>REYBOT · MT5 CLOSE</b>\n{policy.symbol} · {reason} · "
                      f"{float(position.profit):.2f} USC" + ai_note(store))
        side = "BUY" if position.type == 0 else "SELL"
        note_close_result(policy, store, float(position.profit))
        if float(position.profit) < 0:
            store.data["last_loss_at"] = time.time()
            # one closed loss moves the pip book to its martingale level; a win
            # puts it back to the base, and the level never passes its cap
            store.data["martingale_level"] = min(
                int(store.data.get("martingale_level") or 0) + 1,
                int(policy.martingale_max_level) if policy.pip_mode else 99,
            )
        elif policy.pip_mode:
            store.data["martingale_level"] = 0
        else:
            # a green close on the side the streak asked for pays the reversal
            # off, so the bias is spent and both directions weigh equally again
            prefer = ("BUY" if str(store.data.get("sl_streak_side") or "") == "SELL" else "SELL") \
                if int(store.data.get("sl_streak") or 0) >= 2 else ""
            if prefer and side == prefer:
                store.data["sl_streak"] = 0
                store.data["sl_streak_side"] = ""
        store.data["closed"] = (store.data.get("closed", []) + [{
            "ticket": int(position.ticket),
            "side": side,
            "profit": float(position.profit),
            "reason": reason,
            "at": now_utc().isoformat(),
        }])[-100:]
        store.save()
    else:
        log("wa", f"close refused on {position.ticket} — {getattr(res, 'retcode', 'none')}")


def pip_size_of(info: Any) -> float:
    """One pip in price: ten points on a 2, 3 or 5 digit quote, so on XAUUSDc
    (point 0.01) one pip is 0.10 and never 0.01."""
    point = float(getattr(info, "point", 0.01) or 0.01)
    digits = int(getattr(info, "digits", 2) or 2)
    return point * 10.0 if digits in (2, 3, 5) else point


def pip_signal(policy: Policy, info: Any) -> dict[str, Any]:
    """The operator's entry: an MA20 break on a closed M5 candle with the RSI
    confirming, and a flat MA20 counted as the sideways market he refuses."""
    need = max(policy.ma_period + 6, 30)
    rates = MT5.copy_rates_from_pos(policy.symbol, MT5.TIMEFRAME_M5, 0, need)
    if rates is None or len(rates) < policy.ma_period + 6:
        return {"side": None, "reason": "NO_RATES", "quality": {}}
    closes = [float(r["close"]) for r in rates]
    span = policy.ma_period

    def ma_at(index: int) -> float:
        window = closes[index - span + 1:index + 1]
        return sum(window) / float(len(window))

    ma_now = ma_at(-2)
    ma_prev = ma_at(-3)
    ma_old = ma_at(-5)
    point = float(info.point)
    slope_points = (ma_now - ma_old) / point if point else 0.0
    rsi_now = rsi_of(closes[:-1], policy.pip_rsi_period)
    quality = {
        "ma20": round(ma_now, 2),
        "ma_slope_points": round(slope_points, 1),
        "rsi": round(rsi_now, 1),
        "close": closes[-2],
        "bar_time": int(rates[-2]["time"]),
    }
    # a flat average is the sideways market: no side, no order
    if abs(slope_points) < policy.sideways_points:
        return {"side": None, "reason": "SIDEWAYS", "quality": quality}
    close_now = closes[-2]
    close_prev = closes[-3]
    if close_now > ma_now and close_prev <= ma_prev and rsi_now >= policy.pip_rsi_buy_min:
        return {"side": "BUY", "reason": "MA20_BREAK_UP", "quality": quality}
    if close_now < ma_now and close_prev >= ma_prev and rsi_now <= policy.pip_rsi_sell_max:
        return {"side": "SELL", "reason": "MA20_BREAK_DOWN", "quality": quality}
    # the continuation side of the same rule, switched on by
    # "trend_continuation" in the policy: a trend that already crossed is
    # joined on the next closed candle instead of watched until it crosses back.
    # The cycle runs every few seconds, so the entry itself is gated to one per
    # closed candle and to a flat book in run_pip_cycle.
    if policy.pip_trend_mode:
        if close_now > ma_now and slope_points > 0 and rsi_now >= policy.pip_rsi_buy_min:
            return {"side": "BUY", "reason": "MA20_TREND", "quality": quality}
        if close_now < ma_now and slope_points < 0 and rsi_now <= policy.pip_rsi_sell_max:
            return {"side": "SELL", "reason": "MA20_TREND", "quality": quality}
    return {"side": None, "reason": "NO_SIGNAL", "quality": quality}


def pip_lot(policy: Policy, store: Store, info: Any, balance: float) -> tuple[float, str]:
    """The lot for the next pip order: 2% of the balance (or the base lot when
    the money management is off), then the martingale step, never past level 2."""
    account = MT5.account_info()
    units = 100.0 if account is not None and str(account.currency) == "USC" else 1.0
    if policy.profit_to_account > 0:
        units = policy.profit_to_account
    contract = float(getattr(info, "trade_contract_size", 1.0) or 1.0)
    loss_per_lot = policy.pip_sl_pips * pip_size_of(info) * contract * units
    lot = float(policy.lots)
    if policy.money_management and loss_per_lot > 0:
        lot = (balance * policy.risk_percent / 100.0) / loss_per_lot
    level = int(store.data.get("martingale_level") or 0)
    label = "BASE"
    if policy.martingale_enabled and level > 0:
        if level >= policy.martingale_max_level:
            return 0.0, f"STOP_LEVEL_{policy.martingale_max_level}"
        level += 1
        lot = float(policy.lots) * (2.0 ** (level - 1))
        label = f"MARTINGALE_LEVEL_{level}"
    step = float(getattr(info, "volume_step", 0.01) or 0.01)
    lot = max(step, int(lot / step) * step)
    lot = min(lot, float(getattr(info, "volume_max", 100.0) or 100.0), 0.50)
    return round(lot, 2), label


def pip_trail(policy: Policy, info: Any, tick: Any) -> None:
    """After +8 pips the stop follows four pips behind the price, never back."""
    # a symbol the terminal has not subscribed yet answers None here, and this used
    # to end the whole adapter with AttributeError on 2026-12-09 (the exit code 1
    # that left every book frozen): a missing tick is a reason, not a crash
    if info is None or tick is None:
        return
    point = float(info.point)
    start = policy.pip_trail_start_pips * pip_size_of(info) / point
    distance = policy.pip_trail_pips * pip_size_of(info) / point
    for position in MT5.positions_get(symbol=policy.symbol) or []:
        is_buy = position.type == 0
        price = float(tick.bid if is_buy else tick.ask)
        gain_points = ((price - position.price_open) if is_buy
                       else (position.price_open - price)) / point
        if gain_points < start:
            continue
        new_sl = price - distance * point if is_buy else price + distance * point
        better = ((new_sl > position.sl and new_sl < price) if is_buy
                  else ((position.sl == 0 or new_sl < position.sl) and new_sl > price))
        if not better:
            continue
        req = {
            "action": MT5.TRADE_ACTION_SLTP,
            "symbol": policy.symbol,
            "position": int(position.ticket),
            "sl": round(new_sl, int(info.digits)),
            "tp": float(position.tp),
            "magic": MAGIC,
        }
        res = MT5.order_send(req)
        if res is None or res.retcode != MT5.TRADE_RETCODE_DONE:
            log("wa", f"trail refused on {position.ticket} — {getattr(res, 'retcode', 'none')}")


def tight_trail(policy: Policy, store: Store, info: Any, tick: Any) -> None:
    """The operator's tight trail, glued to the trade instead of the mode: from
    fifteen points of profit the stop follows the price and stays fifteen points
    behind it, moving again on every point, so a small move is banked instead of
    given back. It never sits inside what the broker accepts — the distance
    grows past the spread plus the symbol's own stop level plus two points — and
    it only ever moves this book's own positions, by its magic."""
    start_points = policy.tight_trail_start
    distance_points = policy.tight_trail_distance
    if start_points <= 0 or distance_points <= 0 or info is None or tick is None:
        return
    point = float(info.point) or 0.01
    digits = int(info.digits)
    stops_level = float(getattr(info, "trade_stops_level", 0) or 0)
    spread_points = (float(tick.ask) - float(tick.bid)) / point
    # the broker refused a 38-point stop on the gold books with 10016 (its stop
    # level reads 0 but it enforces more), so the distance starts from what the
    # previous attempt taught and widens until the server accepts it
    learned = float(store.data.get("tight_trail_min_points") or 0)
    distance_points = max(distance_points, spread_points + stops_level + 2.0, learned)
    start = start_points * point
    step = max(policy.tight_trail_step, 0.0) * point
    for position in MT5.positions_get(symbol=policy.symbol) or []:
        if int(getattr(position, "magic", 0) or 0) != policy.magic:
            continue
        is_buy = position.type == 0
        price = float(tick.bid if is_buy else tick.ask)
        gain_points = ((price - position.price_open) if is_buy
                       else (position.price_open - price)) / point
        if gain_points < start:
            continue
        current = float(position.sl)
        try_points = distance_points
        for _ in range(6):
            candidate = (price - try_points * point) if is_buy else (price + try_points * point)
            closer = candidate > current if is_buy else (current == 0 or candidate < current)
            beyond = candidate < price if is_buy else candidate > price
            moved = step <= 0 or current == 0 or abs(candidate - current) >= step
            if not (closer and beyond and moved):
                break
            req = {
                "action": MT5.TRADE_ACTION_SLTP,
                "symbol": policy.symbol,
                "position": int(position.ticket),
                "sl": round(candidate, digits),
                "tp": float(position.tp),
                "magic": policy.magic,
            }
            res = MT5.order_send(req)
            if res is not None and res.retcode == MT5.TRADE_RETCODE_DONE:
                # remember what the server accepted, so the next cycle starts
                # from there instead of learning it again
                store.data["tight_trail_min_points"] = round(try_points, 1)
                break
            # 10016 means the stop sits inside what the broker accepts, so it
            # is widened and sent again rather than given up on
            if getattr(res, "retcode", 0) != 10016:
                log("wa", f"tight trail refused on {position.ticket} — {getattr(res, 'retcode', 'none')}")
                break
            try_points *= 2.0


def record_pip_closes(policy: Policy, store: Store, book: list[dict[str, Any]]) -> None:
    """A stop or a target closes a position on the server, so this notices the
    ticket has gone and sets the martingale level from what the deal made: one
    closed loss moves it up, a win puts it back to the base, and the level never
    passes its cap. The book's own closes are already recorded by close_position."""
    seen = store.data.get("pip_tickets") or {}
    live = {int(p["ticket"]) for p in book}
    gone = [int(ticket) for ticket in seen if int(ticket) not in live]
    level = int(store.data.get("martingale_level") or 0)
    for ticket in gone:
        profit = 0.0
        found = False
        for deal in MT5.history_deals_get(position=int(ticket)) or []:
            if int(getattr(deal, "entry", 0)) in (1, 2, 3):   # DEAL_ENTRY_OUT
                profit += (float(deal.profit) + float(deal.swap)
                           + float(deal.commission))
                found = True
        if not found:
            log("wa", f"closed {ticket} without a deal record — martingale unchanged")
            seen.pop(str(ticket), None)
            seen.pop(ticket, None)
            continue
        if profit < 0:
            level = min(level + 1, policy.martingale_max_level)
            store.data["last_loss_at"] = time.time()
            kind = "SL"
        else:
            level = 0
            kind = "TP"
        store.data["closed"] = (store.data.get("closed") or [])[-99:] + [{
            "ticket": int(ticket),
            "profit": round(profit, 2),
            "reason": kind,
            "at": now_utc().isoformat(),
        }]
        log("ok", f"closed {ticket} · {profit:+.2f} USC · {kind} · "
                  f"martingale level {level}/{policy.martingale_max_level}")
        send_telegram(f"<b>REYBOT · MT5 CLOSE</b>\n{policy.symbol} · {kind} · "
                      f"{profit:+.2f} USC")
        seen.pop(str(ticket), None)
        seen.pop(ticket, None)
    store.data["martingale_level"] = level
    for position in book:
        seen[str(int(position["ticket"]))] = {
            "side": position["side"], "open": position["open"],
        }
    store.data["pip_tickets"] = seen


def run_pip_cycle(policy: Policy, store: Store, armed: bool,
                  snap: dict[str, Any], info: Any, tick: Any) -> None:
    """The operator's pip scalper on its own book, and nothing else changes."""
    global LOG_TAG
    # the tag is what every line of this book is filed under: left on the last
    # candle book's symbol, the log showed the 24/7 gold book as XAUSDc
    LOG_TAG = policy.symbol
    balance = float(snap.get("balance") or 0.0)
    store.data["equity"] = float(snap.get("equity") or 0.0)
    book = open_book(policy)
    record_pip_closes(policy, store, book)
    book = open_book(policy)
    if info is None or tick is None:
        # a symbol the terminal has not subscribed to yet: ask it to add the
        # symbol to Market Watch, then stay idle this cycle instead of raising,
        # so one missing pair never stops the other books
        try:
            MT5.symbol_select(policy.symbol, True)
        except Exception:
            pass
        store.data["last_error"] = "NO_TICK"
        store.save()
        return
    reasons = Guard.evaluate(policy, store, info, tick, float(snap.get("equity") or 0.0))
    # the pip book reports its guard reasons like every other book, so the
    # terminal never shows yesterday's label: only the NO_TICK branch below
    # ever wrote this field, which left "NO_TICK" on a book that had ticks
    store.data["last_error"] = ",".join(reasons)
    pip_trail(policy, info, tick)
    # the tight trail rides on top of the pip trail: it always sits closer, so
    # whatever the wider one set stays where it was and this one pulls it in
    tight_trail(policy, store, info, tick)
    # the basket target banks the whole book, whatever the entry guards say: a
    # book that reached its target is a win and is never held back by a spread
    if policy.basket_target_pips > 0 and book:
        point = float(info.point)
        basket_profit = sum(float(p.profit) + float(p.swap)
                            for p in MT5.positions_get(symbol=policy.symbol) or [])
        target_usc = (policy.basket_target_pips * pip_size_of(info) / point
                      * float(getattr(info, "trade_contract_size", 1.0) or 1.0)
                      * (policy.profit_to_account or 100.0)
                      * float(policy.lots))
        if basket_profit >= target_usc:
            log("ok", f"basket TP — {basket_profit:+.2f} USC of "
                      f"{target_usc:.2f} · closing the whole book")
            for position in MT5.positions_get(symbol=policy.symbol) or []:
                close_position(policy, position, "BASKET_TP", store)
            book = open_book(policy)
    decision = pip_signal(policy, info)
    store.data["decision"] = decision
    store.data["book_size"] = len(book)
    stamp = f"{decision['side']}:{decision['reason']}"
    if stamp != store.data.get("logged_decision"):
        store.data["logged_decision"] = stamp
        quality = decision.get("quality") or {}
        log("ok", f"pip predict {decision['side'] or 'FLAT'} · {decision['reason']} · "
                  f"ma20 {quality.get('ma20', 0):.2f} (slope {quality.get('ma_slope_points', 0):.0f} pts) · "
                  f"rsi {quality.get('rsi', 0):.0f} · {len(book)}/{policy.max_positions} in book · "
                  f"martingale level {int(store.data.get('martingale_level') or 0)}")
    if not armed:
        note = unarmed_note(store)
        if decision["side"] and store.data.get("logged_hold") != note:
            store.data["logged_hold"] = note
            log("wa", f"signal {decision['side']} held — {note}")
        return
    if reasons:
        if store.data.get("logged_hold") != ",".join(reasons):
            store.data["logged_hold"] = ",".join(reasons)
            log("wa", f"orders held — {','.join(reasons)}")
        return
    store.data["logged_hold"] = ""
    if not decision["side"]:
        return
    if len(book) >= policy.max_positions:
        if store.data.get("logged_book") != "POSITION_LIMIT":
            store.data["logged_book"] = "POSITION_LIMIT"
            log("wa", f"entries held — {len(book)} of {policy.max_positions} positions open")
        return
    store.data["logged_book"] = ""
    # a continuation entry is one per closed candle and only into a flat book:
    # the cycle runs every few seconds, so without this gate the same trend
    # would fill the whole position cap in half a minute
    if decision.get("reason") == "MA20_TREND":
        bar_time = float((decision.get("quality") or {}).get("bar_time") or 0)
        if book or not bar_time or float(store.data.get("last_trend_bar") or 0) == bar_time:
            return
        store.data["last_trend_bar"] = bar_time
    lot, why = pip_lot(policy, store, info, balance)
    if lot <= 0:
        if store.data.get("logged_book") != why:
            store.data["logged_book"] = why
            log("wa", f"no entry — martingale stopped at level {policy.martingale_max_level}")
        return
    open_order(policy, decision["side"], store, decision,
               lot_override=lot, reason_line=why)


def momentum_fallback(policy: Policy, rows: Any, decision: dict[str, Any]) -> dict[str, Any]:
    """The operator's aggressive answer to a flat read: when the four rules find
    no side, the last closed candle's own direction is taken — a red candle sells
    and a green one buys — as long as its body is a real part of its range. The
    brain may still size it up or down, but the candle is what decides, because
    waiting for a breakout that never comes is the uncertainty he refuses."""
    if decision.get("side") or not policy.momentum_entry:
        return decision
    if rows is None or len(rows) < 3:
        return decision
    m5 = MT5.copy_rates_from_pos(policy.symbol, MT5.TIMEFRAME_M5, 0, 5)
    if m5 is None or len(m5) < 3:
        return decision
    last = m5[-2]
    prior = m5[-3]
    span = float(last["high"]) - float(last["low"])
    if span <= 0:
        return decision
    body = float(last["close"]) - float(last["open"])
    body_ratio = abs(body) / span
    if body_ratio < policy.momentum_body_ratio:
        return decision
    # a prediction, not a reflex: one candle alone is noise, so its direction
    # is followed only when the candle before it agrees, or when this one is a
    # decisive body that swallowed the range on its own
    prior_body = float(prior["close"]) - float(prior["open"])
    if body * prior_body <= 0 and body_ratio < 0.60:
        return decision
    side = "BUY" if body > 0 else "SELL"
    # do not chase the tail of a move: a sell printed at the bottom of the last
    # fifteen M1 candles is the bounce's fuel, and a buy at their top is the
    # same mistake. The book waits for a pullback instead of buying the high.
    m1 = MT5.copy_rates_from_pos(policy.symbol, MT5.TIMEFRAME_M1, 0, 16)
    if m1 is None or len(m1) < 15:
        return decision
    window = list(m1[-15:])
    high = max(float(row["high"]) for row in window)
    low = min(float(row["low"]) for row in window)
    close_now = float(window[-1]["close"])
    if high - low <= 0:
        return decision
    where = (close_now - low) / (high - low)
    if side == "SELL" and where < 0.20:
        return decision
    if side == "BUY" and where > 0.80:
        return decision
    quality = dict(decision.get("quality") or {})
    quality.update({"path": "CANDLE_FOLLOW", "body_ratio": round(body_ratio, 2)})
    return {"side": side, "reason": "CANDLE_FOLLOW", "quality": quality}


def candle_decision(policy: Policy) -> dict[str, Any]:
    """The predictor's answer for the candle now opening, on the entry
    timeframe. On M15 the trigger reads the last closed M15 candle against the
    EMA9 of M75 — five aggregated M15 candles — which is the series the
    promoted grid family was scored on."""
    if policy.entry_timeframe == "15m":
        rows = MT5.copy_rates_from_pos(policy.symbol, MT5.TIMEFRAME_M15, 0, 260)
        info = MT5.symbol_info(policy.symbol)
        if rows is None or len(rows) < 100 or info is None:
            return {"side": None, "reason": "NO_RATES", "quality": {}}
        closed = list(rows[:-1])
        buckets = []
        for start in range(0, len(closed) - 4, 5):
            chunk = closed[start:start + 5]
            buckets.append({"open": chunk[0]["open"], "high": max(c["high"] for c in chunk),
                            "low": min(c["low"] for c in chunk), "close": chunk[-1]["close"]})
        forming_start = (len(closed) // 5) * 5
        if forming_start < len(closed):
            chunk = closed[forming_start:]
            buckets.append({"open": chunk[0]["open"], "high": max(c["high"] for c in chunk),
                            "low": min(c["low"] for c in chunk), "close": chunk[-1]["close"]})
        return momentum_fallback(policy, rows, predict(list(rows[-46:]), buckets, float(info.point),
                                                        policy.strategy_cfg, policy.pyramid_cfg))
    m1 = MT5.copy_rates_from_pos(policy.symbol, MT5.TIMEFRAME_M1, 0, 50)
    m5 = MT5.copy_rates_from_pos(policy.symbol, MT5.TIMEFRAME_M5, 0, 40)
    info = MT5.symbol_info(policy.symbol)
    if m1 is None or m5 is None or info is None:
        return {"side": None, "reason": "NO_RATES", "quality": {}}
    return predict(list(m1), list(m5), float(info.point), policy.strategy_cfg, policy.pyramid_cfg)


def read_json(path: Path) -> dict[str, Any] | None:
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
        return parsed if isinstance(parsed, dict) else None
    except Exception:
        return None


def candle_rows(rates: Sequence[Any], count: int) -> list[dict[str, Any]]:
    """The last `count` closed candles as o/h/l/c plus body and wick ratios."""
    rows: list[dict[str, Any]] = []
    for r in list(rates)[-count:]:
        o, h, l, c = float(r["open"]), float(r["high"]), float(r["low"]), float(r["close"])
        span = h - l
        rows.append({
            "o": round(o, 2), "h": round(h, 2), "l": round(l, 2), "c": round(c, 2),
            "body": round(abs(c - o) / span, 2) if span > 0 else 0.0,
            "wick_up": round((h - max(o, c)) / span, 2) if span > 0 else 0.0,
            "wick_dn": round((min(o, c) - l) / span, 2) if span > 0 else 0.0,
        })
    return rows


def brain_snapshot(policy: Policy, book: list[dict[str, Any]],
                   store: Store) -> dict[str, Any] | None:
    """The structured market read the model is asked to judge — candles,
    indicators, the book and the recent trades, and never a secret."""
    m1 = MT5.copy_rates_from_pos(policy.symbol, MT5.TIMEFRAME_M1, 0, 60)
    m5 = MT5.copy_rates_from_pos(policy.symbol, MT5.TIMEFRAME_M5, 0, 40)
    info = MT5.symbol_info(policy.symbol)
    tick = MT5.symbol_info_tick(policy.symbol)
    if m1 is None or m5 is None or info is None or tick is None or len(m1) < 25:
        return None
    m1_closed = list(m1[:-1])
    m5_closed = list(m5[:-1])
    m1_closes = [float(r["close"]) for r in m1_closed]
    m5_closes = [float(r["close"]) for r in m5_closed]
    equity = float(store.data.get("equity") or 0)
    day_start = float(store.data.get("day_start_equity") or 0)
    recent = (store.data.get("closed") or [])[-3:]
    basket = round(sum(p["profit"] for p in book), 2)
    streak_side = str(store.data.get("sl_streak_side") or "")
    streak = int(store.data.get("sl_streak") or 0)
    prefer = ("BUY" if streak_side == "SELL" else "SELL") if streak >= 2 else ""
    wins = int(store.data.get("win_streak") or 0)
    results = store.data.get("day_results") or []
    profits = [float(r["profit"]) for r in results]
    wins_n = sum(1 for p in profits if p > 0)
    losses_n = len(profits) - wins_n
    avg_win = (sum(p for p in profits if p > 0) / wins_n) if wins_n else 0.0
    avg_loss = (sum(p for p in profits if p < 0) / losses_n) if losses_n else 0.0
    return {
        "as_of": now_utc().isoformat(timespec="seconds"),
        "symbol": policy.symbol,
        "equity_usc": round(equity, 2),
        "day_pnl_usc": round(equity - day_start, 2) if day_start > 0 else 0.0,
        "spread_points": round((float(tick.ask) - float(tick.bid)) / float(info.point), 1),
        "positions": [
            {"side": p["side"], "open": p["open"], "sl": p["sl"], "tp": p["tp"],
             "profit_usc": round(p["profit"], 2), "age_s": int(time.time() - p["time"])}
            for p in book
        ],
        "basket": {
            "profit_usc": basket,
            "peak_usc": round(float(store.data.get("basket_peak_usc") or 0.0), 2),
            "target_usc": policy.basket_target_usc,
        },
        "sl_streak": {"side": streak_side, "count": streak, "prefer": prefer},
        "win_streak": {"current": wins, "target": policy.target_streak},
        "performance": {
            "closes": len(profits),
            "wins": wins_n,
            "win_rate_pct": round(100.0 * wins_n / len(profits), 1) if profits else 0.0,
            "avg_win_usc": round(avg_win, 2),
            "avg_loss_usc": round(avg_loss, 2),
        },
        "recent_trades": [
            {"side": t.get("side"), "profit_usc": round(float(t.get("profit") or 0), 2),
             "reason": t.get("reason")}
            for t in recent
        ],
        "m1_last_15": candle_rows(m1_closed, 15),
        "m5_last_8": candle_rows(m5_closed, 8),
        "indicators": {
            "m1_ema9": round(ema(m1_closes, 9)[-1], 2),
            "m1_ema21": round(ema(m1_closes, 21)[-1], 2),
            "m5_ema9": round(ema(m5_closes, 9)[-1], 2),
            "m5_ema21": round(ema(m5_closes, 21)[-1], 2),
            "m1_rsi7": round(rsi_of(m1_closes, 7), 1),
        },
        "max_positions": policy.max_positions,
        "lots": policy.lots,
    }


def consumed(path: Path) -> None:
    """A reply is read once; taking the file away keeps the share tidy."""
    try:
        path.unlink()
    except OSError:
        pass


def brain_ask(policy: Policy, book: list[dict[str, Any]], store: Store,
              spread_ok: bool, intrabar: bool = False) -> dict[str, Any] | None:
    """One AI read per closed M1 candle, and one every `intrabar_seconds` while
    positions are open, over the request/reply pair on the share.

    The request goes to the Linux host, which holds the model keys; the reply
    names its provider, or says no provider answered, which sends the caller
    back to the deterministic rules. A wide spread with an empty book asks for
    nothing: no entry could pass the guard, so no quota is spent."""
    m1 = MT5.copy_rates_from_pos(policy.symbol, MT5.TIMEFRAME_M1, 0, 3)
    if m1 is None or len(m1) < 2:
        return None
    candle_id = int(float(m1[-2]["time"]))
    if intrabar:
        phase = int(store.data.get("brain_phase") or 0) + 1
        store.data["brain_phase"] = phase
        brain_id = f"{candle_id}-i{phase}"
    else:
        brain_id = str(candle_id)
    if not spread_ok and not book:
        return None
    reply_path = STATE_DIR / f"brain-reply-{brain_id}.json"
    reply = read_json(reply_path)
    if reply is not None:
        consumed(reply_path)
        return reply if reply.get("ok") else None
    # never two requests to the provider inside two seconds
    last_brain = float(store.data.get("last_brain_at") or 0)
    if intrabar and last_brain and time.time() - last_brain < 2.0:
        return None
    snapshot = brain_snapshot(policy, book, store)
    if snapshot is None:
        return None
    try:
        BRAIN_REQUEST.write_text(json.dumps({"id": brain_id, "candle": candle_id,
                                             "snapshot": snapshot}), encoding="utf-8")
    except OSError:
        return None
    store.data["last_brain_at"] = time.time()
    deadline = time.time() + BRAIN_WAIT_SECONDS
    while time.time() < deadline:
        reply = read_json(reply_path)
        if reply is not None:
            consumed(reply_path)
            return reply if reply.get("ok") else None
        time.sleep(0.4)
    return None


def position_protected(row: dict[str, Any], policy: Policy, point: float) -> bool:
    """Whether one position's stop already sits at breakeven or better — the
    gate that lets positions 3-10 into the book."""
    sl = float(row.get("sl") or 0)
    if sl <= 0:
        return False
    opened = float(row.get("open") or 0)
    offset = policy.breakeven_offset * point
    return sl >= opened + offset if row["side"] == "BUY" else sl <= opened - offset


def conviction_lot(policy: Policy, side: str, ai: dict[str, Any] | None) -> float:
    """The operator's size rule: when the brain is strongly on the side of this
    entry the order goes out at the book's cap at once - not stepped up after
    wins - and when the brain is unsure, absent or against it, at the base lot.
    Nothing above the policy's own cap is ever sent."""
    base = float(policy.lots) or 0.01
    cap = min(float(policy.max_lots) or base, float(policy.max_total_lots) or base)
    if ai:
        action = str(ai.get("action") or "")
        confidence = float(ai.get("confidence") or 0)
        if action == side and confidence >= policy.conviction_confidence:
            return round(min(cap, 0.04), 2)
    return round(min(base, cap), 2)


def note_close_result(policy: Policy, store: Store, profit: float) -> None:
    """The streak objective: profitable closes stack — however small — and one
    losing close resets the count to zero. Every close also lands in the day's
    result list, which the brain reads as its own performance report."""
    results = store.data.get("day_results") or []
    results.append({"profit": round(profit, 2), "at": now_utc().isoformat(timespec="seconds")})
    store.data["day_results"] = results[-200:]
    if profit > 0:
        streak = int(store.data.get("win_streak") or 0) + 1
        store.data["win_streak"] = streak
        if streak > int(store.data.get("best_win_streak") or 0):
            store.data["best_win_streak"] = streak
        if streak >= policy.target_streak:
            log("ok", f"STREAK {streak}/{policy.target_streak} — the objective is met, "
                      f"keep pressing the same high-probability continuation")
        else:
            log("ok", f"profitable close — streak {streak}/{policy.target_streak}")
    elif profit < 0:
        if int(store.data.get("win_streak") or 0) > 0:
            log("wa", f"streak broken at {int(store.data.get('win_streak') or 0)}/"
                      f"{policy.target_streak} · a {profit:.2f} USC close — the brain is "
                      f"asked to rebuild with confidence >= {policy.rebuild_confidence}")
        store.data["win_streak"] = 0


def ai_note(store: Store) -> str:
    """The AI line for a Telegram notification, or nothing when there was none."""
    ai = store.data.get("last_ai") or {}
    if not ai.get("action"):
        return ""
    return (f"\nAI {ai.get('model_used', '?')} · {ai.get('action')} · "
            f"conf {ai.get('confidence')} · {ai.get('reason', '')}")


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


def open_book(policy: Policy) -> list[dict[str, Any]]:
    """The open positions as plain rows the pyramid rule can read, oldest first."""
    rows: list[dict[str, Any]] = []
    for p in MT5.positions_get(symbol=policy.symbol) or []:
        rows.append({
            "ticket": int(p.ticket),
            "side": "BUY" if p.type == 0 else "SELL",
            "volume": float(p.volume),
            "open": float(p.price_open),
            "sl": float(p.sl),
            "tp": float(p.tp),
            "profit": float(p.profit),
            "time": float(getattr(p, "time", 0) or 0),
        })
    return sorted(rows, key=lambda row: row["time"])


def open_order(policy: Policy, side: str, store: Store,
               decision: dict[str, Any] | None = None, pyramid: bool = False,
               lot_override: float | None = None, reason_line: str = "") -> None:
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
    if policy.pip_mode:
        # the pip book's stop and target are pips, converted with the same
        # pip size the entry used, so 6 pips on XAUUSDc is 60 points and not 6
        stop_points = policy.pip_sl_pips * pip_size_of(info) / point
        target_points = policy.pip_tp_pips * pip_size_of(info) / point
    else:
        # the policy states its own band and there is no hidden floor in code:
        # the stop is the top of the band, so a 180-point policy is 180 points
        stop_points = min(max(policy.stop_points[0], 1.0), policy.stop_points[1])
        low, high = policy.take_profit_range
        target_points = min(max(policy.take_profit_points, low), high)
    is_buy = side == "BUY"
    price = float(tick.ask if is_buy else tick.bid)
    sl = price - stop_points * point if is_buy else price + stop_points * point
    tp = price + target_points * point if is_buy else price - target_points * point
    volume = float(lot_override) if lot_override else float(policy.lots)
    req = {
        "action": MT5.TRADE_ACTION_DEAL,
        "symbol": policy.symbol,
        "volume": volume,
        "type": MT5.ORDER_TYPE_BUY if is_buy else MT5.ORDER_TYPE_SELL,
        "price": price,
        "sl": round(sl, int(info.digits)),
        "tp": round(tp, int(info.digits)),
        "deviation": int(policy.raw.get("position", {}).get("deviation_points", 20)),
        "magic": policy.magic,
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
    quality = (decision or {}).get("quality") or {}
    log("ok", f"{'PYRAMID ' if pyramid else ''}{side} {policy.lots} {policy.symbol} at {price} · "
              f"SL {stop_points:.0f} pts · TP {target_points:.0f} pts · "
              f"{ (decision or {}).get('reason', 'MANUAL') } · "
              f"body {quality.get('body_ratio', 0):.2f} · rsi {quality.get('rsi', 0):.0f} · "
              f"path {quality.get('path', '?')} · atr {quality.get('atr_points', 0):.0f} pts")
    send_telegram(
        f"<b>REYBOT · MT5 OPEN{' · PYRAMID' if pyramid else ''}</b>\n"
        f"{policy.symbol} · {side} {policy.lots} lot\n"
        f"entry {price:.2f} · SL {stop_points:.0f} pts · TP {target_points:.0f} pts\n"
        f"{(decision or {}).get('reason', 'MANUAL')} · path {quality.get('path', '?')}"
        + ai_note(store)
        + "\npaper of record: LIVE CENT ACCOUNT"
    )


def maybe_dump_history(policy: Policy, store: Store) -> None:
    """The grid search on the Linux host asks for history by dropping
    dump-request.json on the share; this adapter answers, because it is the
    only process allowed to hold the terminal's IPC pipe — a second client
    cannot attach to a terminal that is already attached. The request may
    name several symbols ({"symbols": ["EURUSDc", …]}), one file each, so
    every candidate instrument can be scored on its own broker history."""
    request = read_json(STATE_DIR / "dump-request.json")
    if not request:
        return
    try:
        (STATE_DIR / "dump-request.json").unlink()
    except OSError:
        pass
    total = int(request.get("bars", 100000))
    if request.get("list_symbols"):
        names = []
        try:
            for s in (MT5.symbols_get() or []):
                names.append(str(s.name))
        except Exception as exc:
            log("wa", f"symbol listing failed — {redact(str(exc))}")
        (STATE_DIR / "symbols-list.json").write_text(json.dumps(names), encoding="utf-8")
        log("ok", f"symbol listing — {len(names)} symbols written")
    if request.get("symbol_info"):
        infos = []
        for name in [str(s) for s in request.get("symbol_info")]:
            try:
                s = MT5.symbol_info(name)
                if s is None:
                    infos.append({"name": name, "available": False})
                    continue
                infos.append({
                    "name": name, "available": True,
                    "point": float(s.point), "digits": int(s.digits),
                    "contract_size": float(getattr(s, "trade_contract_size", 0) or 0),
                    "volume_min": float(getattr(s, "volume_min", 0) or 0),
                    "spread_points": (float(getattr(s, "spread", 0) or 0)),
                })
            except Exception as exc:
                infos.append({"name": name, "available": False, "error": redact(str(exc))})
        (STATE_DIR / "symbol-info.json").write_text(json.dumps(infos), encoding="utf-8")
        log("ok", f"symbol info — {len(infos)} written")
    symbols = [str(s) for s in (request.get("symbols") or [policy.symbol])]
    info = MT5.symbol_info(policy.symbol)
    for symbol in symbols:
        try:
            if symbol != policy.symbol:
                other = MT5.symbol_info(symbol)
                if other is None:
                    log("wa", f"history dump — symbol {symbol} is unknown on this server")
                    continue
                if not other.visible:
                    MT5.symbol_select(symbol, True)
                    time.sleep(0.3)
                info = other
            collected: list[Any] = []
            for start in range(0, total, 20000):
                rates = MT5.copy_rates_from_pos(symbol, MT5.TIMEFRAME_M1, start, 20000)
                if rates is None or len(rates) == 0:
                    break
                collected.extend(list(rates))
                if len(rates) < 20000:
                    break
            if not collected:
                log("wa", f"history dump — {symbol} returned no bars")
                continue
            rows = [[int(b["time"]), float(b["open"]), float(b["high"]), float(b["low"]),
                     float(b["close"]), int(b["tick_volume"]), int(b["spread"])] for b in collected]
            rows.sort(key=lambda r: r[0])
            doc = {
                "symbol": symbol,
                "point": float(info.point), "digits": int(info.digits),
                "server_note": "time is broker-server time; spread column is in points at bar time",
                "first": rows[0][0], "last": rows[-1][0], "count": len(rows), "bars": rows,
            }
            name = "m1-history.json" if symbol == policy.symbol else f"m1-history-{symbol}.json"
            (STATE_DIR / name).write_text(json.dumps(doc), encoding="utf-8")
            log("ok", f"history dump — {symbol}: {len(rows)} bars ({rows[0][0]} -> {rows[-1][0]})")
        except Exception as exc:
            log("wa", f"history dump {symbol} failed — {redact(str(exc))}")


def grid_indicators(policy: Policy) -> dict[str, float] | None:
    """M1 EMA(15), EMA(40) and RSI(14) for the Grid Basket entry and layer
    rules — read on the closed candles, so an answer never changes mid-bar."""
    rates = MT5.copy_rates_from_pos(policy.symbol, MT5.TIMEFRAME_M1, 0, 120)
    if rates is None or len(rates) < 60:
        return None
    cfg = policy.strategy_cfg
    closes = [float(r["close"]) for r in list(rates)[:-1]]
    if len(closes) < int(cfg.get("ema_slow", 40)) + 2:
        return None
    return {
        "ema_fast": ema(closes, int(cfg.get("ema_fast", 15)))[-1],
        "ema_slow": ema(closes, int(cfg.get("ema_slow", 40)))[-1],
        "rsi": rsi_of(closes, int(cfg.get("rsi_period", 14))),
        "last_close": closes[-1],
    }


def open_grid_order(policy: Policy, store: Store, side: str, lots: float,
                    tick: Any, layer: int, first: bool) -> None:
    """One grid layer with its own safety stop: no take profit — the basket
    TP, the trailing lock and the drawdown guard decide the exit — but a
    per-layer stop loss stands between the cycle and the account."""
    info = MT5.symbol_info(policy.symbol)
    if info is None:
        return
    account = MT5.account_info()
    if account is None or not bool(account.trade_allowed):
        log("wa", "account does not allow trading — no grid order sent")
        return
    is_buy = side == "BUY"
    price = float(tick.ask if is_buy else tick.bid)
    sl_pts = float(policy.grid_cfg.get("layer_sl_points", 800))
    sl = price - sl_pts * float(info.point) if is_buy else price + sl_pts * float(info.point)
    req = {
        "action": MT5.TRADE_ACTION_DEAL,
        "symbol": policy.symbol,
        "volume": lots,
        "type": MT5.ORDER_TYPE_BUY if is_buy else MT5.ORDER_TYPE_SELL,
        "price": price,
        "sl": round(sl, int(info.digits)),
        "deviation": int(policy.raw.get("position", {}).get("deviation_points", 20)),
        "magic": policy.magic,
        "comment": f"grid {layer}"[:31],
    }
    res = None
    for filling in fill_modes(info):
        req["type_filling"] = filling
        res = MT5.order_send(req)
        if res is not None and res.retcode == MT5.TRADE_RETCODE_DONE:
            break
        if getattr(res, "retcode", 0) != 10030:
            break
    if res is None or res.retcode != MT5.TRADE_RETCODE_DONE:
        log("er", f"grid order refused — retcode {getattr(res, 'retcode', 'none')} "
                  f"({getattr(res, 'comment', '')})")
        return
    store.data["trades_today"] = int(store.data.get("trades_today", 0)) + 1
    store.data["last_trade_at"] = time.time()
    if first:
        store.data["grid_cycle"] = {"side": side, "layers": 1, "last_price": price,
                                    "last_at": time.time(), "opened_at": now_utc().isoformat()}
        store.data["grid_peak_basket"] = 0.0
    else:
        cycle = store.data.get("grid_cycle") or {}
        cycle.update({"side": side, "layers": layer, "last_price": price,
                      "last_at": time.time()})
        store.data["grid_cycle"] = cycle
    store.save()
    log("ok", f"{'CYCLE ' if first else 'LAYER '}{layer} {side} {lots} {policy.symbol} "
              f"at {price} · SL {sl_pts:.0f} pts ({sl_pts / 100.0:.2f} USC) · no TP · basket closes it")
    send_telegram(f"<b>REYBOT · GRID {'CYCLE' if first else 'LAYER ' + str(layer)}</b>\n"
                  f"{policy.symbol} · {side} {lots} lot at {price}\n"
                  f"SL {sl_pts:.0f} pts ({sl_pts / 100.0:.2f} USC) · no TP — basket TP / trailing manage the exit")


def run_grid_cycle(policy: Policy, store: Store, armed: bool,
                   snap: dict[str, Any], info: Any, tick: Any) -> None:
    """XAU Grid Basket v1.11 — the operator's own design, executed as written:
    one flat 0.01-lot cycle starter on the M1 EMA(15)/EMA(40)/RSI(14) rules,
    up to 10 layers 80 points apart, no per-position SL/TP, the basket closed
    by its own take profit, its trailing lock, or the drawdown guard."""
    grid = policy.grid_cfg
    basket_cfg = policy.basket_cfg
    ladder = policy.lot_ladder
    point = float(info.point)
    now = time.time()
    equity = float(snap["equity"])

    positions = [p for p in MT5.positions_get(symbol=policy.symbol) or []
                 if int(getattr(p, "magic", 0) or 0) == policy.magic]
    basket = sum(float(p.profit) + float(getattr(p, "swap", 0) or 0) for p in positions)
    total_lots = sum(float(p.volume) for p in positions)
    base_target = float(basket_cfg.get("tp_per_001", 0.5))
    target = base_target * (total_lots / 0.01) if total_lots else base_target
    peak_basket = float(store.data.get("grid_peak_basket") or 0.0)
    if basket > peak_basket:
        store.data["grid_peak_basket"] = round(basket, 2)
        peak_basket = basket

    spread = (float(tick.ask) - float(tick.bid)) / point
    server_hour = (int(float(getattr(tick, "time", 0) or 0)) % 86400) / 3600.0
    in_hours = 1.0 <= server_hour < 23.0
    spread_ok = spread <= policy.max_spread_points
    dd_cooling = now < float(store.data.get("dd_cooldown_until") or 0)
    loss_today = float(store.data.get("day_start_equity", equity) or 0) - equity
    daily_cap = policy.daily_loss_cap
    if policy.daily_loss_cap_pct > 0:
        daily_cap = (float(store.data.get("day_start_equity") or equity)
                     * policy.daily_loss_cap_pct / 100.0)
    daily_broken = loss_today >= daily_cap
    max_dd = float(policy.raw.get("guards", {}).get("max_drawdown_pct", 20))
    peak_equity = float(store.data.get("peak_equity") or 0)
    dd_now = (peak_equity - equity) / peak_equity * 100.0 if peak_equity > 0 else 0.0

    status = (f"layers {len(positions)}/{grid.get('max_orders', 10)} · basket {basket:+.2f} "
              f"(target {target:+.2f}, peak {peak_basket:+.2f}) · spread {spread:.0f} · "
              f"hour {server_hour:.1f}")
    stamp = f"{len(positions)}:{round(basket, 2)}:{round(spread)}:{in_hours}:{dd_cooling}:{daily_broken}"
    if stamp != store.data.get("logged_grid"):
        store.data["logged_grid"] = stamp
        ind = grid_indicators(policy)
        ind_text = ""
        if ind:
            ind_text = (f" · EMA15 {ind['ema_fast']:.2f} · EMA40 {ind['ema_slow']:.2f} · "
                        f"RSI14 {ind['rsi']:.1f}")
        log("ok", f"grid cycle · {status}{ind_text}")

    # 1. the drawdown cut closes the whole cycle at a known ceiling
    if positions and peak_equity > 0 and dd_now >= max_dd:
        log("wa", f"grid drawdown cut — {dd_now:.1f}% from peak {peak_equity:.2f} · "
                  f"closing {len(positions)} layer(s) · cooldown "
                  f"{policy.raw.get('guards', {}).get('drawdown_cooldown_seconds', 2700)}s")
        for p in positions:
            close_position(policy, p, "DD_CUT", store)
        store.data["dd_cooldown_until"] = now + float(
            policy.raw.get("guards", {}).get("drawdown_cooldown_seconds", 2700))
        store.data["grid_cycle"] = {}
        store.data["grid_peak_basket"] = 0.0
        store.save()
        return
    if positions:
        # 2. basket trailing: armed above 1.5x target, locked at 65% of peak
        trail_arm = target * float(basket_cfg.get("trail_arm_multiple", 1.5))
        giveback = float(basket_cfg.get("trail_giveback_pct", 65)) / 100.0
        if peak_basket > trail_arm and basket <= peak_basket * giveback:
            log("ok", f"basket trail — peak {peak_basket:.2f} gave back to {basket:.2f} "
                      f"(65% lock) · closing {len(positions)} layer(s)")
            for p in positions:
                close_position(policy, p, "BASKET_TRAIL", store)
            store.data["grid_cycle"] = {}
            store.data["grid_peak_basket"] = 0.0
            store.save()
            return
        # 3. basket take profit
        if basket >= target:
            log("ok", f"basket TP — {basket:.2f} >= {target:.2f} · closing "
                      f"{len(positions)} layer(s)")
            for p in positions:
                close_position(policy, p, "BASKET_TP", store)
            store.data["grid_cycle"] = {}
            store.data["grid_peak_basket"] = 0.0
            store.save()
            return

    # the gates every new order must pass
    if not in_hours:
        store.save()
        return
    if not spread_ok or dd_cooling or daily_broken:
        why = "DD_COOLDOWN" if dd_cooling else ("DAILY_CAP" if daily_broken else "SPREAD")
        if store.data.get("logged_hold") != why:
            store.data["logged_hold"] = why
            log("wa", f"grid orders held — {why} · basket {basket:+.2f} USC")
        store.save()
        return
    if not armed:
        if store.data.get("logged_hold") != "UNARMED":
            store.data["logged_hold"] = "UNARMED"
            log("wa", f"grid orders held — {unarmed_note(store)}")
        store.save()
        return

    ind = grid_indicators(policy)
    if ind is None:
        store.save()
        return

    # the lot ladder: flat 0.01 per layer, +0.01 per 40% balance growth, capped
    start_lot = float(ladder.get("start_lot", 0.01))
    cap_lot = float(ladder.get("max_lot_per_order", 0.05))
    step_pct = float(ladder.get("balance_step_for_lot", 40))
    ref = float(policy.raw.get("account", {}).get("reference_equity_usc", 0) or 0)
    balance = float(MT5.account_info().balance) if MT5.account_info() else equity
    growth_pct = (balance / ref - 1.0) * 100.0 if ref > 0 else 0.0
    lot = min(cap_lot, round(start_lot + int(max(0.0, growth_pct) / step_pct) * start_lot, 2))

    # the free-margin check: (free - needed) >= needed * 3
    margin_needed = 0.0
    try:
        margin_needed = float(MT5.order_calc_margin(
            MT5.ORDER_TYPE_BUY, policy.symbol, lot, float(tick.ask)) or 0)
    except Exception:
        margin_needed = 0.0
    free_margin = float(snap.get("margin_free") or 0)
    free_margin_ok = margin_needed <= 0 or \
        (free_margin - margin_needed) >= margin_needed * 3.0

    if not positions:
        side = None
        if ind["last_close"] > ind["ema_slow"] and ind["ema_fast"] > ind["ema_slow"] \
                and 45.0 <= ind["rsi"] <= 72.0:
            side = "BUY"
        elif ind["last_close"] < ind["ema_slow"] and ind["ema_fast"] < ind["ema_slow"] \
                and 28.0 <= ind["rsi"] <= 55.0:
            side = "SELL"
        if side is None:
            store.save()
            return
        if not free_margin_ok:
            if store.data.get("logged_hold") != "MARGIN":
                store.data["logged_hold"] = "MARGIN"
                log("wa", f"cycle entry held — free margin below the 3x cushion "
                          f"(need {margin_needed:.2f}, free {free_margin:.2f})")
            store.save()
            return
        open_grid_order(policy, store, side, lot, tick, 1, first=True)
        store.save()
        return

    # the layer rules of the active cycle
    cycle = store.data.get("grid_cycle") or {}
    side = str(cycle.get("side") or ("BUY" if positions[0].type == 0 else "SELL"))
    layers = len(positions)
    last_price = float(cycle.get("last_price") or positions[-1].price_open)
    gap_ok = now - float(cycle.get("last_at") or 0) >= float(grid.get("min_seconds_between", 15))
    step = float(grid.get("grid_step_points", 80)) * point
    if side == "BUY":
        level_ok = float(tick.bid) <= last_price - step
        rsi_ok = ind["rsi"] > float(grid.get("rsi_buy_layer_min", 22))
    else:
        level_ok = float(tick.ask) >= last_price + step
        rsi_ok = ind["rsi"] < float(grid.get("rsi_sell_layer_max", 78))
    can_layer = layers < int(grid.get("max_orders", 10))
    if not can_layer:
        store.save()
        return
    if not gap_ok or not level_ok or not rsi_ok or not free_margin_ok:
        if not free_margin_ok and store.data.get("logged_hold") != "MARGIN":
            store.data["logged_hold"] = "MARGIN"
            log("wa", f"layer held — free margin below the 3x cushion "
                      f"(need {margin_needed:.2f}, free {free_margin:.2f})")
        store.save()
        return
    open_grid_order(policy, store, side, lot, tick, layers + 1, first=False)
    store.save()


def scalper_entry(policy: Policy, store: Store, tick: Any, armed: bool) -> None:
    """XAU SafeScalper v1.30, the operator's own MQL5 design ported one to one:
    EMA(8)/EMA(21) trend agreement, a solid last M1 candle (range >= 50 points,
    body >= 45%), RSI(7) inside 52-72 for a BUY and 28-48 for a SELL, hard stop
    110 points, quick target 65 points, breakeven at +35 locking entry+8."""
    cfg = policy.strategy_cfg
    info = MT5.symbol_info(policy.symbol)
    if info is None:
        return
    point = float(info.point)
    rates = MT5.copy_rates_from_pos(policy.symbol, MT5.TIMEFRAME_M1, 0, 60)
    if rates is None or len(rates) < 25:
        return
    closed = list(rates)[:-1]
    closes = [float(r["close"]) for r in closed]
    ema_fast = ema(closes, int(cfg.get("ema_fast", 8)))[-1]
    ema_slow = ema(closes, int(cfg.get("ema_slow", 21)))[-1]
    rsi_now = rsi_of(closes, int(cfg.get("rsi_period", 7)))
    last = closed[-1]
    open1, close1 = float(last["open"]), float(last["close"])
    high1, low1 = float(last["high"]), float(last["low"])
    range1 = high1 - low1
    body1 = abs(close1 - open1)
    if range1 < float(cfg.get("min_candle_range_points", 50)) * point \
            or body1 < range1 * float(cfg.get("min_body_ratio", 0.45)):
        return
    side = None
    if ema_fast > ema_slow and close1 > open1 and close1 > ema_fast \
            and 52.0 < rsi_now < 72.0:
        side = "BUY"
    elif ema_fast < ema_slow and close1 < open1 and close1 < ema_fast \
            and 28.0 < rsi_now < 48.0:
        side = "SELL"
    if side and armed:
        open_order(policy, side, store, {
            "side": side, "reason": "SAFESCALPER",
            "quality": {"path": "SAFESCALP", "body_ratio": round(body1 / range1, 2),
                        "rsi": round(rsi_now, 1)},
        })


def scalper_positions(policy: Policy) -> list[Any]:
    return [p for p in MT5.positions_get(symbol=policy.symbol) or []
            if int(getattr(p, "magic", 0) or 0) == policy.magic]


def boot_book(policy: Policy, store: Store, armed: bool) -> None:
    global LOG_TAG
    LOG_TAG = policy.symbol
    # the book's own arm switch wins over the global one: a paused policy
    # shows as unarmed in the state file, so the terminal never lies
    if policy.armed_override is not None:
        armed = armed and policy.armed_override
        log("wa", f"book paused by policy — armed={armed}")
    store.data["live_armed"] = armed
    store.data["target_streak"] = policy.target_streak
    store.data["target_streak"] = policy.target_streak
    store.save()
    log("ok", f"policy {policy.raw.get('policy_id')} · {policy.symbol} · lots {policy.lots} · "
              f"live_armed={armed}")
    if policy.strategy_mode == "GRID_BASKET":
        g = policy.grid_cfg
        b = policy.basket_cfg
        ladder = policy.lot_ladder
        gd = policy.raw.get("guards", {})
        st = policy.strategy_cfg
        log("ok", f"mode · {st.get('version', 'XAU Grid Basket')} · direction "
                  f"{st.get('direction', 'BOTH')} · magic {policy.magic} · no per-position SL/TP")
        log("ok", f"entry · M1 EMA{st.get('ema_fast', 15)}/EMA{st.get('ema_slow', 40)} · RSI{st.get('rsi_period', 14)} "
                  f"BUY {st.get('rsi_buy_min', 45)}-{st.get('rsi_buy_max', 72)} · "
                  f"SELL {st.get('rsi_sell_min', 28)}-{st.get('rsi_sell_max', 55)} · "
                  f"hours {st.get('operating_hours_server', [1, 23])[0]:02d}-"
                  f"{st.get('operating_hours_server', [1, 23])[1]:02d} server")
        log("ok", f"grid · max {g.get('max_orders', 10)} layers x 0.01 lot · step "
                  f"{g.get('grid_step_points', 80)} pts · gap {g.get('min_seconds_between', 15)}s · "
                  f"layer RSI {'>' + str(g.get('rsi_buy_layer_min', 22)) + '/<' + str(g.get('rsi_sell_layer_max', 78))}")
        log("ok", f"basket · TP {b.get('tp_per_001', 0.5)} USC per 0.01 lot · trail arm "
                  f"{b.get('trail_arm_multiple', 1.5)}x target · lock at {b.get('trail_giveback_pct', 65)}% of peak")
        log("ok", f"guards · spread <= {gd.get('max_spread_points', 55)} · free margin cushion "
                  f"{gd.get('min_free_margin_pct', 300)}% · DD cut {gd.get('max_drawdown_pct', 20)}% "
                  f"+ cooldown {gd.get('drawdown_cooldown_seconds', 2700)}s · lot ladder "
                  f"+0.01 per {ladder.get('balance_step_for_lot', 40)}% (cap {ladder.get('max_lot_per_order', 0.05)})")
        return
    if policy.strategy_mode == "SAFESCALPER":
        st = policy.strategy_cfg
        gd = policy.raw.get("guards", {})
        log("ok", f"mode · {st.get('version', 'XAU SafeScalper v1.30')} · magic {policy.magic} · "
                  f"max {policy.max_positions} position(s) x {policy.lots} lot")
        log("ok", f"entry · M1 EMA{st.get('ema_fast', 8)}/EMA{st.get('ema_slow', 21)} · RSI{st.get('rsi_period', 7)} "
                  f"BUY {st.get('rsi_buy_min', 52)}-{st.get('rsi_buy_max', 72)} · "
                  f"SELL {st.get('rsi_sell_min', 28)}-{st.get('rsi_sell_max', 48)} · "
                  f"candle range >= {st.get('min_candle_range_points', 50)} pts · body >= {st.get('min_body_ratio', 0.45)}")
        log("ok", f"per trade · SL {gd.get('hard_stop_points', {}).get('min', 110)} pts · "
                  f"TP {gd.get('take_profit_points', {}).get('min', 65)} pts · "
                  f"BE +{policy.breakeven_points:.0f} -> entry+{policy.breakeven_offset:.0f} · "
                  f"spread <= {gd.get('max_spread_points', 52)} · cooldown {policy.entry_cooldown_seconds}s · "
                  f"daily cap {policy.daily_loss_cap:.0f} USC")
        return
    log("ok", f"risk · stop {policy.stop_points[0]:.0f}-{policy.stop_points[1]:.0f} pts · "
              f"tp {policy.take_profit_range[0]:.0f}-{policy.take_profit_range[1]:.0f} pts · "
              f"breakeven +{policy.breakeven_points:.0f} (SL entry+{policy.breakeven_offset:.0f}) · "
              f"trail {policy.trail_start:.0f}/{policy.trail_distance:.0f} pts · "
              f"spread ≤ {policy.max_spread_points:.0f} pts · daily cap {policy.daily_loss_cap:.0f} USC")
    pyramid = policy.pyramid_cfg
    if pyramid.get("enabled", True):
        book_line = (f"max {policy.max_positions} position(s) x {policy.lots} lot "
                     f"(max {policy.max_total_lots} lot) · 2-shot immediate "
                     f"({policy.max_unprotected_positions} unprotected) · "
                     f"pyramid every {pyramid.get('min_distance_points', 15)} pts "
                     "once the first two sit at breakeven")
    else:
        book_line = (f"max {policy.max_positions} position(s) x {policy.lots} lot "
                     f"(max {policy.max_total_lots} lot) · pyramid OFF — one position at a time")
    log("ok", "book · " + book_line)
    log("ok", f"basket · bank the whole book at +{policy.basket_target_usc:.2f} USC "
              f"once it gives back {policy.basket_giveback_usc:.2f} from its peak · "
              f"intrabar AI every {policy.intrabar_seconds}s while positions are open")
    cfg = policy.strategy_cfg
    log("ok", f"predictor · two-sided trigger on the last closed "
              f"{policy.entry_timeframe.upper()} candle · "
              f"TREND: candle vs EMA{cfg.get('m1_fast_ema', 9)} {policy.entry_timeframe.upper()} + "
              f"EMA{cfg.get('m5_fast_ema', 9)} higher-TF slope >= {cfg.get('m5_min_slope_points', 0)} pts · "
              f"BOUNCE: RSI{cfg.get('rsi_period', 7)} <= {cfg.get('rsi_bounce_buy_max', 30)} then a green close over the "
              f"previous open / >= {cfg.get('rsi_bounce_sell_min', 70)} then a red close under it · "
              f"body >= {cfg.get('min_body_ratio', 0.35)} on the trend path · "
              f"saturation {cfg.get('rsi_oversold', 15)}/{cfg.get('rsi_overbought', 85)} · "
              f"atr >= {cfg.get('min_atr_points', 12)} pts · "
              f"flip exit {'ON' if policy.candle_flip_exit else 'OFF'}")
    log("ok", f"cadence · entry cooldown {policy.entry_cooldown_seconds}s between orders · "
              f"loss cooldown {policy.cooldown_seconds}s · {policy.max_trades_per_day} trades/day cap")
    log("ok", f"objective · {policy.target_streak} profitable closes in a row, however small · "
              f"the brain leads every decision · rebuild after a loss needs AI conf >= "
              f"{policy.rebuild_confidence} or a bounce / body >= {policy.rebuild_body_ratio:.2f}")
    log("ok", f"cost guards · spread floor = tightest of {policy.spread_window_seconds // 60} min "
              f"+{policy.adaptive_spread_buffer:.0f} pts (cap {policy.max_spread_points:.0f}) · "
              f"rollover ±{policy.rollover_block_minutes} min blocked · "
              f"R:R {policy.take_profit_points:.0f}/{policy.stop_points[0]:.0f} pts "
              f"(break-even win rate ~{100.0 * policy.stop_points[0] / (policy.stop_points[0] + policy.take_profit_points):.0f}%)")


def build_books() -> list[tuple[Policy, Store, bool]]:
    """One entry per book: symbol, policy document, state file, and whether
    this book carries the AI brain and the history-dump duty. Without
    MT5_BOOKS the process is the legacy single book it always was."""
    raw_books = os.environ.get("MT5_BOOKS", "").strip()
    books: list[tuple[Policy, Store, bool]] = []
    if raw_books:
        try:
            parsed = json.loads(raw_books)
        except Exception:
            log("er", "MT5_BOOKS is not valid JSON — falling back to the single book")
            parsed = None
        if isinstance(parsed, list) and parsed:
            for entry in parsed:
                if not isinstance(entry, dict):
                    continue
                policy = load_policy(str(entry.get("policy") or POLICY_PATH),
                                     str(entry.get("symbol") or SYMBOL))
                store = Store(STATE_DIR / str(entry.get("state") or "mt5-state.json"))
                books.append((policy, store, bool(entry.get("brain", True))))
    if not books:
        books.append((load_policy(), Store(), True))
    return books


def run_cycle(policy: Policy, store: Store, armed: bool,
              brain_enabled: bool, interval: int) -> None:
    global LOG_TAG
    LOG_TAG = policy.symbol
    try:
        snap = account_snapshot(policy)
        if not snap.get("available"):
            store.data["last_error"] = "NO_ACCOUNT"
            store.save()
            return
        store.roll_day(snap["equity"])
        store.data["equity"] = snap["equity"]
        store.data["account"] = snap
        # the account-level circuit breaker: equity is shared by every book on
        # this account, so each book checks the same floor and disarms itself
        # when it breaks — a losing stretch ends at a known ceiling, not at
        # the bottom of the account
        equity_now = float(snap["equity"])
        peak = float(store.data.get("peak_equity") or 0)
        if equity_now > peak:
            store.data["peak_equity"] = round(equity_now, 2)
            peak = equity_now
        # a zero percentage switches the floor off, on the operator's order:
        # the book then keeps trading whatever the drawdown, which is the risk
        # the operator accepted in words ("let it run out if it must")
        if policy.equity_floor_pct > 0 and peak > 0 and not store.data.get("disarm_reason"):
            floor = peak * (1.0 - policy.equity_floor_pct / 100.0)
            if equity_now <= floor:
                reason = (f"EQUITY_FLOOR — equity {equity_now:.2f} USC fell to "
                          f"{policy.equity_floor_pct:.0f}% below its peak {peak:.2f} · "
                          f"the book disarms itself and waits for the operator")
                store.data["disarm_reason"] = reason
                store.data["live_armed"] = False
                log("wa", reason)
                send_telegram(f"<b>REYBOT · AUTO-DISARM</b>\n{policy.symbol} · {reason}")
        armed = armed and not store.data.get("disarm_reason")
        if policy.armed_override is not None:
            armed = armed and policy.armed_override
        # the state file is what the terminal shows, so it carries the arm
        # state this cycle actually ran with: written at boot only, it kept
        # saying ARMED for a book the floor had already disarmed
        store.data["live_armed"] = armed
        if brain_enabled:
            maybe_dump_history(policy, store)
        info = MT5.symbol_info(policy.symbol)
        tick = MT5.symbol_info_tick(policy.symbol)
        reasons = Guard.evaluate(policy, store, info, tick, snap["equity"])
        store.data["last_error"] = ",".join(reasons)
        if policy.strategy_mode == "GRID_BASKET":
            run_grid_cycle(policy, store, armed, snap, info, tick)
            store.save()
            return
        if policy.strategy_mode == "SAFESCALPER":
            if "DAILY_LOSS_CAP" in reasons:
                log("wa", "daily loss cap reached — closing this book's positions and stopping for the day")
                for position in scalper_positions(policy):
                    close_position(policy, position, "DAILY_CAP", store)
                store.save()
                return
            # breakeven-only management: the scalper policy disables trailing
            # and the time stop, so manage_open here is the BE snap alone
            manage_open(policy, store)
            entry_hour = int((float(getattr(tick, "time", 0) or 0)) % 86400) // 3600
            if entry_hour in policy.blocked_hours_server:
                if store.data.get("logged_hold") != "BLOCKED_HOUR":
                    store.data["logged_hold"] = "BLOCKED_HOUR"
                    log("wa", f"entries held — server hour {entry_hour:02d}:00 is on the "
                              f"measured no-trade list (515-day replay)")
                store.save()
                return
            if armed:
                scalper_entry(policy, store, tick, armed)
            store.save()
            return
        # the open book is managed whatever the guard says: a breakeven
        # snap or a time stop that is due is due even with a wide spread
        manage_open(policy, store)
        # and the tight trail rides on top of it, closer than the wide one, so
        # a small move is banked instead of given back
        tight_trail(policy, store, info, tick)
        # the previous cycle's snapshot tells which tickets the server
        # closed by itself (a stop or a target); every vanished position of
        # one side adds to that side's streak, and a streak of two steers
        # the AI towards the reversal instead of pausing the bot
        previous = store.data.get("book_snapshot") or []
        book = open_book(policy)
        alive = {p["ticket"] for p in book}
        for row in previous:
            if row["ticket"] in alive:
                continue
            side = str(row["side"])
            if side == str(store.data.get("sl_streak_side") or ""):
                store.data["sl_streak"] = int(store.data.get("sl_streak") or 0) + 1
            else:
                store.data["sl_streak"] = 1
                store.data["sl_streak_side"] = side
            # a server-closed ticket (a stop or a target) still counts for
            # the streak: its last known profit tells which one it was
            note_close_result(policy, store, float(row.get("profit") or 0))
        store.data["book_snapshot"] = book
        basket = sum(p["profit"] for p in book)
        peak = float(store.data.get("basket_peak_usc") or 0.0)
        if book:
            if basket > peak:
                store.data["basket_peak_usc"] = round(basket, 2)
                peak = basket
        else:
            store.data["basket_peak_usc"] = 0.0
        wins = int(store.data.get("win_streak") or 0)
        decision = candle_decision(policy)
        # the AI brain rides on one book per process: it is advisory on the
        # promoted M15 books anyway, and the extra books save their quota
        if brain_enabled:
            intrabar_due = bool(book) and \
                (time.time() - float(store.data.get("last_brain_at") or 0)) >= policy.intrabar_seconds
            ai = brain_ask(policy, book, store, "SPREAD_TOO_WIDE" not in reasons, intrabar_due)
        else:
            ai = None
        if ai:
            store.data["last_ai"] = {
                "model_used": ai.get("model_used", ""),
                "action": ai.get("action", ""),
                "confidence": ai.get("confidence", 0),
                "reason": ai.get("reason", ""),
                "at": now_utc().isoformat(),
            }
        # on every promoted book the AI is advisory: the backtests that
        # survived out-of-sample ran with no model executing, so the
        # deterministic trigger decides and the brain only speaks
        passive_brain = policy.entry_timeframe != "1m"
        # one line per change of mind, so the log shows the engine
        # working instead of only the orders it sends
        ai_tag = ""
        if ai:
            ai_tag = (f" · AI {ai.get('model_used', '?')} {ai.get('action')} "
                      f"{ai.get('confidence')} {ai.get('reason', '')}")
        stamp = f"{decision['side']}:{decision['reason']}{ai_tag}"
        if stamp != store.data.get("logged_decision"):
            store.data["logged_decision"] = stamp
            quality = decision.get("quality") or {}
            log("ok", f"predict {decision['side'] or 'FLAT'} · {decision['reason']} · "
                      f"path {quality.get('path', '—')} · "
                      f"body {quality.get('body_ratio', 0):.2f} · "
                      f"rsi {quality.get('rsi', quality.get('rsi_low', 0)):.0f} · "
                      f"m5 slope {quality.get('m5_slope_points', 0):.0f} pts · "
                      f"atr {quality.get('atr_points', 0):.0f} pts · "
                      f"{len(book)}/{policy.max_positions} in book · "
                      f"streak {wins}/{policy.target_streak}{ai_tag}")
        store.data["decision"] = decision
        store.data["book_size"] = len(book)
        # the smart candle-flip exit: the last closed entry-timeframe
        # candle swallowing the one before it against the book's side
        # takes the minus and thin positions out early, before the stop
        # the operator's quick exit: a decisive candle against the book takes the
        # trade out at once — profit or not — instead of waiting for the stop
        if armed and book and policy.reverse_exit:
            reverse = MT5.copy_rates_from_pos(policy.symbol, MT5.TIMEFRAME_M5, 0, 3)
            if reverse is not None and len(reverse) >= 2:
                last = reverse[-2]
                span = float(last["high"]) - float(last["low"])
                body = float(last["close"]) - float(last["open"])
                if span > 0 and abs(body) / span >= policy.reverse_exit_body_ratio:
                    down = body < 0
                    against = ((book[0]["side"] == "BUY" and down)
                               or (book[0]["side"] == "SELL" and not down))
                    if against:
                        log("ok", f"candle reversed against the {book[0]['side']} book — "
                                  f"closing it now instead of waiting")
                        for position in MT5.positions_get(symbol=policy.symbol) or []:
                            close_position(policy, position, "CANDLE_REVERSE", store)
                        book = open_book(policy)
        if armed and book and policy.candle_flip_exit:
            flip_tf = policy.candle_decision_timeframe
            m1_flip = MT5.copy_rates_from_pos(policy.symbol, flip_tf, 0, 5)
            if m1_flip is not None and len(m1_flip) >= 3 \
                    and opposite_engulfing(list(m1_flip), book[0]["side"]):
                thin = [p for p in MT5.positions_get(symbol=policy.symbol) or []
                        if float(p.profit) <= policy.candle_flip_max_profit_usc]
                if thin:
                    log("ok", f"candle-flip exit — opposite engulfing · "
                              f"closing {len(thin)} position(s) at or under "
                              f"+{policy.candle_flip_max_profit_usc:.0f} USC")
                    for position in thin:
                        close_position(policy, position, "CANDLE_FLIP", store)
                    book = open_book(policy)
                    decision = candle_decision(policy)
        if armed and book:
            # the exits run whatever the entry guards say: banking a
            # +0.90 USC basket is not held back by a wide spread
            ai_action = str((ai or {}).get("action") or "")
            ai_conf = float((ai or {}).get("confidence") or 0)
            weakening = (peak - basket) >= policy.basket_giveback_usc
            # a book may bank on the target alone, without waiting for the
            # giveback: that is the hard basket take profit
            hard_basket = bool(policy.raw.get("guards", {}).get("basket_close_without_giveback", False))
            if basket >= policy.basket_target_usc and (hard_basket or weakening):
                log("ok", f"basket TP — +{basket:.2f} USC of +{policy.basket_target_usc:.2f} "
                          f"(peak +{peak:.2f}) · closing the whole book")
                for position in MT5.positions_get(symbol=policy.symbol) or []:
                    close_position(policy, position, "BASKET_TP", store)
                book = open_book(policy)
            elif ai_action == "CLOSE_ALL" and ai_conf >= 60:
                # the brain may close the book on every promoted book now, on
                # the operator's order of 2026-12-09: it is the brain, not an
                # advisor, so a confident close-all is carried out
                log("ok", f"AI close-all — {ai.get('reason', '')}")
                for position in MT5.positions_get(symbol=policy.symbol) or []:
                    close_position(policy, position, "AI_CLOSE_ALL", store)
                book = open_book(policy)
        if not armed:
            note = unarmed_note(store)
            if decision["side"] and store.data.get("logged_hold") != note:
                store.data["logged_hold"] = note
                log("wa", f"signal {decision['side']} held — {note}")
            store.save()
            return
        if reasons:
            if store.data.get("logged_hold") != ",".join(reasons):
                store.data["logged_hold"] = ",".join(reasons)
                log("wa", f"orders held — {','.join(reasons)}")
            store.save()
            return
        store.data["logged_hold"] = ""
        point = float(info.point)
        # the two entry-only cost guards: the tightest spread of the last
        # half hour sets a moving floor (spread floor + buffer), and the
        # rollover minutes around the server's own midnight are skipped
        # because HFM's spread spikes there. Neither holds a stop, a
        # breakeven snap or a basket bank — those run above, ungated.
        spread_now = (float(tick.ask) - float(tick.bid)) / point
        spread_min = float(store.data.get("spread_min_points") or 0)
        if not spread_min or spread_now < spread_min \
                or time.time() - float(store.data.get("spread_min_at") or 0) > policy.spread_window_seconds:
            store.data["spread_min_points"] = round(spread_now, 1)
            store.data["spread_min_at"] = time.time()
            spread_min = spread_now
        spread_tight = spread_now <= spread_min + policy.adaptive_spread_buffer
        server_hour = (int(float(getattr(tick, "time", 0) or 0)) % 86400) / 3600.0
        in_rollover = policy.rollover_block_minutes > 0 and (
            server_hour >= 24.0 - policy.rollover_block_minutes / 60.0
            or server_hour < policy.rollover_block_minutes / 60.0)
        since_trade = time.time() - float(store.data.get("last_trade_at", 0) or 0)
        on_cooldown = bool(policy.entry_cooldown_seconds) \
            and since_trade < policy.entry_cooldown_seconds
        ai_action = str((ai or {}).get("action") or "")
        ai_conf = float((ai or {}).get("confidence") or 0)
        ai_side = ai_action if ai_action in ("BUY", "SELL") and ai_conf >= 60 else None
        ai_add = bool(book) and ((ai_action == "ADD_PYRAMID" and ai_conf >= 60)
                                 or (ai_side is not None and ai_side == book[0]["side"]))
        unprotected = [p for p in book if not position_protected(p, policy, point)]
        book_busy = len(unprotected) >= policy.max_unprotected_positions
        needs_protection = len(book) >= 2 and bool(unprotected)
        streak = int(store.data.get("sl_streak") or 0)
        prefer = ("BUY" if str(store.data.get("sl_streak_side") or "") == "SELL" else "SELL") \
            if streak >= 2 and not passive_brain else ""
        if book_busy or needs_protection:
            why = f"{len(unprotected)} unprotected (max {policy.max_unprotected_positions})" \
                if book_busy else "positions 3+ wait until the first two sit at breakeven"
            if store.data.get("logged_book") != why:
                store.data["logged_book"] = why
                log("wa", f"entries held — {why} · basket +{basket:.2f} USC")
        elif on_cooldown:
            store.data["decision"] = {"side": decision["side"], "reason": "ENTRY_COOLDOWN"}
        elif in_rollover or not spread_tight:
            why = (f"rollover at server hour {server_hour:.2f}" if in_rollover else
                   f"spread {spread_now:.0f} pts above the floor {spread_min:.0f}"
                   f"+{policy.adaptive_spread_buffer:.0f}")
            if store.data.get("logged_book") != why:
                store.data["logged_book"] = why
                log("wa", f"entries held — {why} · the cost guards wait for a cheaper fill")
        else:
            store.data["logged_book"] = ""
            # THE BRAIN IS THE DECISION MAKER on the books it rides: when it
            # answered this cycle, its action is followed — HOLD included —
            # and the two-sided trigger only steps in when no provider
            # answered at all
            # THE BRAIN IS ADVISORY ON THE PROMOTED BOOKS, exactly as the
            # surviving backtest ran: when it answers BUY or SELL its action is
            # taken, and when it answers HOLD the deterministic trigger below
            # still decides. It is logged either way and it can never open or add
            # a position the trigger did not ask for.
            if ai is not None and (ai_side is not None or ai_add):
                if not book and ai_side:
                    store.data["last_entry_candle"] = float(getattr(tick, "time", 0) or 0)
                    open_order(policy, ai_side, store, decision,
                               lot_override=conviction_lot(policy, ai_side, ai))
                elif book and ai_add:
                    side = book[0]["side"]
                    allowed, why = can_pyramid(
                        book, side,
                        float(tick.ask if side == "BUY" else tick.bid),
                        point, policy.pyramid_cfg,
                        float(store.data.get("last_entry_candle", 0) or 0),
                    )
                    if allowed:
                        store.data["last_entry_candle"] = float(getattr(tick, "time", 0) or 0)
                        open_order(policy, side, store, decision, pyramid=True)
                    elif why not in ("TOO_CLOSE", "SAME_CANDLE", "PYRAMID_DISABLED"):
                        log("ok", f"pyramid held on {side} — {why}")
            else:
                # no executable answer from the brain this cycle: the
                # deterministic trigger decides, and a broken streak makes it
                # picky again — only a bounce or a body of at least
                # `rebuild_body_ratio` may start a new streak (the AI was
                # already told the same thing)
                quality = decision.get("quality") or {}
                strong = bool(decision["side"]) and (
                    quality.get("path") == "BOUNCE"
                    or float(quality.get("body_ratio") or 0) >= policy.rebuild_body_ratio)
                if wins == 0 and not strong and not passive_brain:
                    if store.data.get("logged_book") != "REBUILD":
                        store.data["logged_book"] = "REBUILD"
                        log("wa", f"rebuild mode — streak broken · waiting for a bounce or a body "
                                  f">= {policy.rebuild_body_ratio:.2f}")
                elif decision["side"] and ai_side == decision["side"] \
                        and (
                        not book
                        or (len(book) < policy.max_positions
                            and book[0]["side"] == decision["side"])) \
                        and (not prefer or decision["side"] == prefer):
                    store.data["last_entry_candle"] = float(getattr(tick, "time", 0) or 0)
                    open_order(policy, decision["side"], store, decision,
                               lot_override=conviction_lot(policy, decision["side"], ai))
                elif book and decision["side"] == book[0]["side"] \
                        and (not prefer or decision["side"] == prefer):
                    side = book[0]["side"]
                    allowed, why = can_pyramid(
                        book, side,
                        float(tick.ask if side == "BUY" else tick.bid),
                        point, policy.pyramid_cfg,
                        float(store.data.get("last_entry_candle", 0) or 0),
                    )
                    if allowed:
                        store.data["last_entry_candle"] = float(getattr(tick, "time", 0) or 0)
                        open_order(policy, side, store, decision, pyramid=True)
                    elif why not in ("TOO_CLOSE", "SAME_CANDLE", "PYRAMID_DISABLED"):
                        log("ok", f"pyramid held on {side} — {why}")
        store.save()
    except Exception as exc:  # keep the loop alive, keep the reason visible
        store.data["last_error"] = redact(str(exc))
        store.save()
        log("er", str(exc))


def main() -> int:
    # a fatal signal must print a Python stack into stderr (the run script sends
    # stderr to mt5-crash.log), so an exit with no traceback becomes explainable
    try:
        import faulthandler

        faulthandler.enable()
    except Exception:
        pass
    books = build_books()
    armed = os.environ.get("MT5_LIVE_ARMED", "").strip().lower() == "true"
    for policy, store, _ in books:
        boot_book(policy, store, armed)
    # The terminal may still be starting, or sitting on its login dialog. This
    # retries instead of exiting: an exit would restart the container in a loop
    # and bury the real reason in the log.
    retry = int(os.environ.get("MT5_INIT_RETRY_SECONDS", "20") or 20)
    announced = False
    while not init_mt5():
        books[0][1].data["last_error"] = "MT5_NOT_CONNECTED"
        books[0][1].save()
        if not announced:
            log("wa", f"terminal not ready — retrying every {retry}s; log in on the VNC "
                      f"desktop if it is waiting for an account")
            announced = True
        time.sleep(retry)
    log("ok", "terminal attached")
    for policy, store, _ in books:
        snap = account_snapshot(policy)
        if snap.get("available"):
            store.roll_day(snap["equity"])
            store.data["equity"] = snap["equity"]
            # the whole account, so the browser terminal can show the balance and the
            # open position of the host that actually sends the orders
            store.data["account"] = snap
            store.save()
    interval = int(os.environ.get("MT5_POLL_SECONDS", "5"))
    while True:
        for policy, store, brain_enabled in books:
            if policy.pip_mode:
                # the pip book keeps its own cycle: MA20 + RSI entry, pip
                # stop and target, its own trailing and its martingale step
                snap = account_snapshot(policy)
                if snap.get("available"):
                    store.roll_day(snap["equity"])
                    store.data["account"] = snap
                    info = MT5.symbol_info(policy.symbol)
                    tick = MT5.symbol_info_tick(policy.symbol)
                    run_pip_cycle(policy, store, armed, snap, info, tick)
                    store.save()
                continue
            run_cycle(policy, store, armed, brain_enabled, interval)
        time.sleep(interval)


if __name__ == "__main__":
    sys.exit(main())
