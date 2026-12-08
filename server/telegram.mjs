// REYBOT — Telegram command centre. Long polling over https, so the VPS needs
// no public inbound port. Only a message from TELEGRAM_CHAT_ID is accepted.
// The token arrives as an environment variable, is never printed, and is scrubbed
// from every log line. The bot can read state and pause/resume/kill; it can
// never arm live trading or move a risk limit.

import { clock as systemClock } from './clock.mjs';
import { redact } from './exchange.mjs';

const PROVIDER = 'https://api.telegram.org';

export class TelegramWorker {
  constructor(opts) {
    const o = opts || {};
    this.clock = o.clock || systemClock;
    this.fetchImpl = o.fetchImpl || globalThis.fetch;
    this.runtime = o.runtime || null;
    this.log = typeof o.log === 'function' ? o.log : () => {};
    this.token = String(o.token || '').trim();
    this.chatId = String(o.chatId || '').trim();
    this.enabled = !!(this.token && this.chatId);
    this.offset = 0;
    this.running = false;
    this.timer = null;
    this.startedAt = 0;
    this.sent = 0;
    this.failures = 0;
    this.lastError = '';
    this.commands = ['/status', '/pnl', '/model', '/pause', '/resume', '/kill'];
  }

  safe(text) {
    return redact(String(text || '')).split(this.token).join('[REDACTED]');
  }

  note(level, text) {
    const line = this.safe(text);
    if (level === 'er') this.lastError = line;
    this.log(level, 'TELEGRAM ' + line);
  }

  url(method) {
    return PROVIDER + '/bot' + this.token + '/' + method;
  }

  async call(method, body, timeoutMs) {
    const ctl = new AbortController();
    const timer = setTimeout(() => { try { ctl.abort(); } catch (e) { /* ignore */ } }, Number(timeoutMs) || 30000);
    try {
      const res = await this.fetchImpl(this.url(method), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
        signal: ctl.signal
      });
      const parsed = await res.json().catch(() => null);
      if (!res.ok || !parsed || parsed.ok !== true) {
        return { ok: false, reason: 'HTTP ' + res.status };
      }
      return { ok: true, result: parsed.result };
    } catch (e) {
      return { ok: false, reason: this.safe((e && e.message) || e) };
    } finally { clearTimeout(timer); }
  }

  async send(text) {
    if (!this.enabled) return { ok: false, reason: 'TELEGRAM_NOT_CONFIGURED' };
    const answer = await this.call('sendMessage', {
      chat_id: this.chatId, text: String(text || '').slice(0, 3900),
      disable_web_page_preview: true, parse_mode: 'HTML'
    }, 15000);
    if (answer.ok) this.sent += 1;
    else this.failures += 1;
    return answer;
  }

  /* the MT5 cent account, read from the guest's state when /status is asked */
  async mt5Text() {
    let s = this.mt5 || null;
    if (typeof s === 'function') {
      try { s = await s(); } catch (e) { s = null; }
    }
    if (!s || !s.available) {
      return 'MT5 HFM CENT · ' + (s && s.last_error ? 'NOT READY (' + s.last_error + ')' : 'BRIDGE OFF');
    }
    const num = (v) => Number(v) || 0;
    const rows = (s.positions || []).map((p) =>
      '· ' + p.type + ' ' + p.volume + ' @ ' + num(p.price_open).toFixed(2) +
      ' · SL ' + num(p.sl).toFixed(2) + ' · ' + num(p.profit).toFixed(2) + ' USC');
    return [
      '<b>REYBOT · MT5 HFM CENT · ' + (s.symbol || 'XAUUSDc') + ' · ' +
        (s.live_armed ? 'ORDERS ARMED' : 'ORDERS UNARMED') + '</b>',
      'EQUITY ' + num(s.equity).toFixed(2) + ' USC (≈ Rp ' + num(s.approx_idr).toLocaleString('id-ID') + ')',
      'BALANCE ' + num(s.balance).toFixed(2) + ' USC · MARGIN ' + num(s.margin).toFixed(2) +
        ' · FREE ' + num(s.margin_free).toFixed(2),
      'SPREAD ' + num(s.spread_points).toFixed(0) + ' POINTS · LEVERAGE 1:' + num(s.leverage) +
        ' · ' + num(s.trades_today) + ' TRADE(S) TODAY',
      'STREAK ' + num(s.win_streak) + '/' + num(s.target_streak || 5) + ' PROFITABLE IN A ROW' +
        (num(s.best_win_streak) ? ' · BEST ' + num(s.best_win_streak) : ''),
      rows.length ? 'POSITIONS\n' + rows.join('\n') : 'NO OPEN POSITION' +
        (s.last_error ? '\nGUARD ' + s.last_error : '')
    ].join('\n');
  }

  statusText() {
    const s = this.runtime ? this.runtime.status() : null;
    if (!s) return 'REYBOT · RUNTIME NOT MOUNTED';
    const active = s.roles.filter((r) => r.status === 'RUNNING' || r.status === 'COMPLETED').length;
    return [
      '<b>REYBOT · ' + s.mode + '</b>',
      'POLICY ' + s.policy_id + ' · ' + (s.halted ? 'HALTED ' + s.halt_reason : s.paused ? 'PAUSED' : 'TRADING'),
      'EQUITY ' + Number(s.equity).toFixed(2) + ' USDT · DAY START ' + Number(s.day_start).toFixed(2),
      'ROLES ' + active + '/' + s.total_roles + ' · TRADES ' + s.trades + ' · WINS ' + s.wins,
      'GEMINI ' + (Number(s.model && s.model.keys) || 0) + '/4 KEY(S) · ' +
        (s.model && s.model.calls ? s.model.calls + ' CALLS' : '0 CALLS') +
        ' · LIVE EXECUTION DISABLED',
      'DATA ' + (s.data_via ? String(s.data_via).toUpperCase() : '—') +
        (s.data_notes && s.data_notes.length ? ' · FALLBACK VENUE IN USE' : '')
    ].join('\n');
  }

  /* one real request to the provider so the four slots can be proved, never a
     key value: only the model, the slot count and the provider's answer */
  async modelText() {
    const s = this.runtime ? this.runtime.status() : null;
    if (!s) return 'REYBOT · RUNTIME NOT MOUNTED';
    const keys = Number(s.model && s.model.keys) || 0;
    const name = String((s.model && s.model.name) || 'gemini-3.5-flash-lite');
    if (!keys) {
      return [
        '<b>REYBOT · MODEL ROUTER</b>',
        'SLOTS 0/4 · GEMINI_KEYS_EMPTY · ' + name,
        'ENTER EACH KEY IN THE APP\'S KEY CARD OR /root/reybot/.env — NEVER IN THIS CHAT',
        'THE DETERMINISTIC PROVIDER ANSWERS UNTIL THEN · PAPER ONLY'
      ].join('\n');
    }
    const answer = await this.runtime.askModel('Reply with the single word READY.');
    return [
      '<b>REYBOT · MODEL ROUTER</b>',
      'SLOTS ' + keys + '/4 KEY(S) · ' + name,
      answer.ok
        ? 'PROVIDER OK · "' + String(answer.text || '').slice(0, 80) + '"'
        : 'DETERMINISTIC_LOCAL · ' + String(answer.reason || 'UNAVAILABLE'),
      'NO CHAIN-OF-THOUGHT STORED · PAPER ONLY'
    ].join('\n');
  }

  pnlText() {
    const s = this.runtime ? this.runtime.status() : null;
    if (!s) return 'REYBOT · RUNTIME NOT MOUNTED';
    const pnl = Number(s.equity) - Number(s.base_equity);
    const winRate = s.trades > 0 ? (s.wins / s.trades) * 100 : 0;
    const top = Object.keys(s.weights || {}).sort((a, b) =>
      Number(s.weights[b]) - Number(s.weights[a]))[0];
    return [
      '<b>REYBOT · PAPER P&amp;L</b>',
      'EQUITY ' + Number(s.equity).toFixed(2) + ' USDT (BASE ' + Number(s.base_equity).toFixed(2) + ')',
      'P&amp;L ' + (pnl >= 0 ? '+' : '') + pnl.toFixed(4) + ' USDT · WIN RATE ' + winRate.toFixed(0) + '%',
      'TOP WEIGHT ' + (top || '—') + ' ' + (top ? Number(s.weights[top]).toFixed(2) + 'x' : ''),
      'LIVE EXECUTION DISABLED · NO REAL ORDER'
    ].join('\n');
  }

  async handle(update) {
    const message = update && (update.message || update.channel_post);
    if (!message) return null;
    const from = message.chat && String(message.chat.id || '');
    if (from !== this.chatId) return null;
    const text = String(message.text || '').trim();
    if (!text || text.charAt(0) !== '/') return null;
    const command = text.split(/\s+/)[0].toLowerCase();
    if (this.commands.indexOf(command) < 0) {
      await this.send('REYBOT · commands: ' + this.commands.join(' '));
      return command;
    }
    if (!this.runtime) {
      await this.send('REYBOT · RUNTIME NOT MOUNTED');
      return command;
    }
    if (command === '/status') await this.send(this.statusText() + '\n\n' + await this.mt5Text());
    else if (command === '/pnl') await this.send(this.pnlText());
    else if (command === '/model') await this.send(await this.modelText());
    else if (command === '/pause') {
      this.runtime.setPaused(true, 'TELEGRAM OPERATOR');
      await this.send('<b>REYBOT · TRADING_PAUSED</b>\nOPEN PAPER POSITIONS WERE CLOSED · LIVE EXECUTION DISABLED');
    } else if (command === '/resume') {
      this.runtime.tradingPaused = false;
      this.runtime.clearHalt();
      await this.send('<b>REYBOT · TRADING RESUMED</b>\nPAPER ONLY · LIVE EXECUTION DISABLED');
    } else if (command === '/kill') {
      this.runtime.emergency('TELEGRAM_KILL', this.runtime.equity);
      await this.send('<b>REYBOT · EMERGENCY_HALT</b>\nOPEN PAPER POSITIONS CLOSED · NEW ORDERS BLOCKED');
    }
    return command;
  }

  async poll() {
    const answer = await this.call('getUpdates', {
      offset: this.offset, timeout: 25, allowed_updates: ['message', 'channel_post']
    }, 32000);
    if (!answer.ok) {
      this.failures += 1;
      if (answer.reason.indexOf('409') >= 0) {
        this.note('er', 'POLL CONFLICT — ANOTHER POLLER HOLDS THIS TOKEN');
        this.running = false;
      } else {
        this.note('wa', 'POLL FAILED — ' + answer.reason);
      }
      return 0;
    }
    const updates = Array.isArray(answer.result) ? answer.result : [];
    let handled = 0;
    for (const update of updates) {
      this.offset = Math.max(this.offset, Number(update.update_id) + 1);
      const command = await this.handle(update);
      if (command) handled += 1;
    }
    return handled;
  }

  async start() {
    if (!this.enabled) {
      this.note('wa', 'NOT CONFIGURED — LONG POLLING STAYS OFF');
      return { enabled: false };
    }
    if (this.running) return { enabled: true, running: true };
    this.running = true;
    this.startedAt = this.clock.nowMs();
    const me = await this.call('getMe', {}, 10000);
    if (!me.ok) {
      this.running = false;
      this.note('er', 'getMe FAILED — ' + me.reason);
      return { enabled: false, error: me.reason };
    }
    await this.send('<b>REYBOT · ONLINE</b>\nPAPER ONLY · LIVE EXECUTION DISABLED · ' +
      this.commands.join(' '));
    this.note('ok', 'LONG POLLING STARTED');
    const loop = async () => {
      while (this.running) {
        try { await this.poll(); } catch (e) { this.note('er', 'POLL THREW — ' + ((e && e.message) || e)); }
        if (!this.running) break;
        await new Promise((done) => {
          this.timer = setTimeout(done, 1500);
          if (this.timer && this.timer.unref) this.timer.unref();
        });
      }
    };
    loop().catch((e) => this.note('er', 'LOOP STOPPED — ' + ((e && e.message) || e)));
    return { enabled: true, running: true };
  }

  stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    return { enabled: this.enabled, running: false };
  }
}
