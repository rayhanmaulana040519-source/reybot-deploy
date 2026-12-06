// REYBOT — the one clock for the server runtime. Every cooldown, replay step
// and trailing timer reads nowMs() here; no other server module calls Date.now.

export class SystemClock {
  nowMs() { return Date.now(); }
}

export const clock = new SystemClock();
