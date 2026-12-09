// REYBOT — the AI candle brain for the MT5 micro-scalper.
//
// The adapter runs inside the Windows guest and can hold no secret, so the
// model call happens here, on the host that already holds the four Gemini
// free-tier slots. The channel is the shared folder the two sides already
// exchange their state through: the adapter drops one brain-request.json per
// closed M1 candle, this watcher answers with brain-reply.json. The slots
// rotate first (the same router the paper runtime uses), then the Groq
// fallback when GROQ_API_KEY is set; when every provider fails the reply says
// so, which sends the adapter back to its own deterministic rules — the bot
// never stalls waiting for a model. No key value ever reaches the share, a
// log line or the page.

import { readFile, writeFile, rename, readdir, unlink } from 'node:fs/promises';
import { join, dirname } from 'node:path';

const ACTIONS = new Set(['BUY', 'SELL', 'ADD_PYRAMID', 'CLOSE_ALL', 'HOLD']);

function rowsText(rows) {
  return (rows || []).map((r) =>
    r.o + '/' + r.h + '/' + r.l + '/' + r.c + ' b' + r.body + ' w' + r.wick_up + '+' + r.wick_dn
  ).join(' ');
}

function snapshotPrompt(snap) {
  const i = snap.indicators || {};
  const recent = (snap.recent_trades || []);
  const recentText = recent.length
    ? recent.map((t) => (t.side || '?') + ' ' + (t.profit_usc || 0) + ' USC').join(', ')
    : 'none';
  const streak = snap.sl_streak || {};
  const basket = snap.basket || {};
  const wins = snap.win_streak || {};
  const perf = snap.performance || {};
  const streakText = streak.count >= 2 && streak.side
    ? ' The last ' + streak.count + ' stops were ' + streak.side + 's — PRIORITISE ' + streak.prefer +
      ' setups now: look for the reversal first.'
    : '';
  const perfText = ' Your own day so far: ' + (perf.closes || 0) + ' closes, win rate ' +
    (perf.win_rate_pct || 0) + '%, average win +' + (perf.avg_win_usc || 0) + ' USC, average loss ' +
    (perf.avg_loss_usc || 0) + ' USC. Judge it: when the day is net-negative or fewer than half of the closes won, tighten — only act at confidence >= 70 and prefer HOLD; when it is net-positive with the streak alive, press on. The spread is your biggest cost: refuse entries while spread_points sits near its floor plus buffer.';
  const goal = ' THE STREAK OBJECTIVE: stack at least ' + (wins.target || 5) +
    ' profitable closes in a row — small wins count. Current streak ' + (wins.current || 0) + '. ' +
    ((wins.current || 0) > 0
      ? 'While the streak lives, press the same high-probability continuation.'
      : 'The streak is broken: be picky — only send an action at confidence >= 70 to start a new one.');
  return [
    'You are the prediction engine and the sole decision maker of a live high-frequency micro-profit scalper on XAUUSDc (HFM cent). You are not a commentator: every answer is a bet on the next ONE OR TWO candles, and it is judged on that alone.',
    'Book rules: 0.01 lot per position and 0.04 when you are strongly on the side, up to 10 positions, take profit 20 points, hard stop 300 points, breakeven at +25 points, no daily limit. One win is +20 points and one loss is -300, so an unsure answer is expensive: answer BUY or SELL only when the method below gives an edge.',
    'RUN THIS CHECKLIST EVERY CALL, IN ORDER, BEFORE YOU ANSWER:',
    '1 STRUCTURE — over the last 15 M1 candles: higher highs AND higher lows, or lower highs AND lower lows? Name the last swing high and low; the target needs that swing to break in your direction.',
    '2 LOCATION — where is price against m1_ema9 and m5_ema9? Above both after a pullback = continuation long. Stretched far above both = reversion short. Below both = the mirror. Mixed = no edge until one side wins.',
    '3 EXHAUSTION — m1_rsi7 above 75 is a long that is late, below 25 is a short that is late, and between 45 and 55 there is no momentum to follow at all.',
    '4 THE LAST CLOSED CANDLE — its body against its range and where it closed inside that range: a close in the top quarter of a big green body is continuation pressure, a long upper wick on that green body is a failed push.',
    '5 COST — the spread is quoted below and your target is 20 points, so a call only makes sense when the move you expect is at least the spread plus 20 points.',
    'Decide what to do for the M1 candle that just opened (and, intrabar, whether the open basket should be banked or flipped). Reply with ONLY compact JSON, no markdown:',
    '{"action":"BUY"|"SELL"|"ADD_PYRAMID"|"CLOSE_ALL"|"HOLD","confidence":0-100,"reason":"short price-action reason"}',
    'CONFIDENCE IS CALIBRATED, NOT DECORATIVE: 60-69 marginal (one check agrees), 70-84 clear (structure and location agree), 85+ strong (structure, location and the last candle all agree). Never answer above 85 without all three, and never answer 60 without naming the check that carried it.',
    'HOLD is allowed only when the last three M1 candles overlap inside one range AND m1_rsi7 sits between 45 and 55 AND price is within 20 points of m1_ema9. If any of those three fails, pick the side with the better case and say which check carried it — a lazy HOLD is a wasted candle and the operator counts them. BUY and SELL are equal citizens: weigh both every call, never just the colour of the recent candles.' + goal + streakText + perfText,
    'BUY/SELL opens or agrees with the book at confidence >= 60 and the position is sized at 0.04 once the call reaches 70. ADD_PYRAMID adds one lot to an open book of the same side (15 points apart). CLOSE_ALL exits the whole book early on a sharp reversal, or when the accumulated basket profit has reached +' + (basket.target_usc || 0.9) + ' USC and momentum is fading (confidence >= 60). HOLD waits, under the three conditions above only.',
    'Snapshot ' + String(snap.as_of || '') + ' · equity ' + snap.equity_usc + ' USC · day pnl ' + snap.day_pnl_usc + ' USC · spread ' + snap.spread_points + ' pts',
    'positions: ' + ((snap.positions || []).length ? JSON.stringify(snap.positions) : 'none'),
    'basket: ' + JSON.stringify(basket) + ' · recent closed trades (side profit): ' + recentText,
    'm1_ema9 ' + i.m1_ema9 + ' · m1_ema21 ' + i.m1_ema21 + ' · m5_ema9 ' + i.m5_ema9 +
      ' · m5_ema21 ' + i.m5_ema21 + ' · m1_rsi7 ' + i.m1_rsi7,
    'last 15 M1 candles o/h/l/c body wickUp+wickDn: ' + rowsText(snap.m1_last_15),
    'last 8 M5 candles: ' + rowsText(snap.m5_last_8)
  ].join('\n');
}

async function groq(prompt, envText, fetchImpl) {
  const key = envText('GROQ_API_KEY');
  if (!key) return { ok: false, reason: 'GROQ_KEY_EMPTY', model: 'llama-3.1-8b-instant' };
  const model = envText('GROQ_MODEL') || 'llama-3.1-8b-instant';
  let res = null;
  try {
    res = await fetchImpl('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify({
        model: model,
        temperature: 0.1,
        max_tokens: 150,
        messages: [{ role: 'user', content: prompt }]
      })
    });
  } catch (e) {
    return { ok: false, reason: 'GROQ_TRANSPORT', model: model };
  }
  if (!res.ok) return { ok: false, reason: 'GROQ_HTTP_' + Number(res.status), model: model };
  const body = await res.json().catch(() => null);
  const text = body && body.choices && body.choices[0] && body.choices[0].message
    ? String(body.choices[0].message.content || '') : '';
  return { ok: Boolean(text), text: text, model: model, reason: text ? 'OK' : 'GROQ_EMPTY' };
}

export function startBrain(runtime, statePath, log) {
  const dir = dirname(statePath);
  const requestPath = join(dir, 'brain-request.json');
  const envText = (name) => String(process.env[name] || '').trim();
  let lastId = null;
  let busy = false;

  /* one file per candle: a name the guest has never seen cannot sit in its
     SMB client cache in a bad state, which is what froze the single shared
     reply file (the guest could stat it but every open returned EINVAL) */
  function replyPath(id) {
    return join(dir, 'brain-reply-' + id + '.json');
  }

  async function writeReply(id, reply) {
    const tmp = replyPath(id) + '.tmp';
    await writeFile(tmp, JSON.stringify(reply));
    await rename(tmp, replyPath(id));
    /* keep the share small: the newest two replies stay, the rest go */
    try {
      const old = (await readdir(dir)).filter((n) =>
        (n.startsWith('brain-reply-') || n.startsWith('brain-reply.json')) &&
        n !== replyPath(id) && !n.endsWith('.tmp'));
      old.sort();
      for (const name of old.slice(0, Math.max(0, old.length - 2))) {
        await unlink(join(dir, name)).catch(() => null);
      }
    } catch (e) { /* a full share is never a trading problem */ }
  }

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const raw = await readFile(requestPath, 'utf8').catch(() => null);
      if (!raw) return;
      const req = JSON.parse(raw);
      const id = req && req.id;
      if (!id || id === lastId) return;
      lastId = id;
      const prompt = snapshotPrompt((req && req.snapshot) || {});
      let answer = await runtime.askModel(prompt, { maxOutputTokens: 150, temperature: 0.1 });
      let provider = 'gemini';
      if (!answer.ok) {
        const g = await groq(prompt, envText, runtime.fetchImpl || fetch);
        if (g.ok) { answer = g; provider = 'groq'; }
        else {
          await writeReply(id, { id: id, ok: false, model_used: 'deterministic_fallback',
            reason: String(answer.reason || '') + '/' + String(g.reason || '') });
          log('candle ' + id + ' — no provider (' + answer.reason + ' / ' + g.reason +
            ') · the adapter runs its own rules');
          return;
        }
      }
      let reply = null;
      try {
        const text = String(answer.text || '').replace(/^[^{]*/, '').replace(/[^}]*$/, '');
        const parsed = JSON.parse(text);
        const action = String(parsed.action || '').toUpperCase();
        reply = {
          id: id,
          ok: ACTIONS.has(action),
          model_used: provider + ':' + (answer.model || ''),
          action: ACTIONS.has(action) ? action : 'HOLD',
          confidence: Math.max(0, Math.min(100, Number(parsed.confidence) || 0)),
          reason: String(parsed.reason || '').slice(0, 160)
        };
      } catch (e) {
        /* an empty or unparsable model answer is a fallback answer, never an
           exception: the deterministic rules take this candle */
        reply = { id: id, ok: false, model_used: provider + ':' + (answer.model || ''),
          reason: 'MODEL_UNPARSABLE' };
      }
      await writeReply(id, reply);
      log('candle ' + id + ' — ' + reply.model_used + ' · ' + reply.action +
        ' · conf ' + reply.confidence + ' · ' + reply.reason);
    } catch (e) {
      log('error — ' + String((e && e.message) || e));
    } finally {
      busy = false;
    }
  }

  const timer = setInterval(tick, 1000);
  log('watching ' + requestPath);
  return { stop() { clearInterval(timer); } };
}
