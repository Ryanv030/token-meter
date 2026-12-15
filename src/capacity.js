'use strict';

/**
 * Tokens spent per limit window (a week, mostly), and how big each window is.
 *
 * Spent: every token the logs show between the window's start and its reset.
 * Size: no provider says, but every provider says what share of a window is
 * used. Tokens ÷ share used = the window's full size. Measured week after
 * week, a falling size means the limit got smaller.
 *
 * Resets: a provider can empty a window before its time (a Codex reset credit,
 * or a reset handed to everyone). The share used then drops while the tokens
 * keep adding up, so the window is split there: tokens spent still count for
 * the whole window, and the size is measured from the part after the reset.
 *
 * Only this Mac's tokens are counted, while the share used covers the whole
 * account. Use elsewhere makes the size come out low, so it is a floor, and a
 * trend is only meaningful when the habit is steady.
 */

const fs = require('fs');

const DAY_MINS = 24 * 60;
// Below this share the provider's rounding (whole percents) swamps the estimate.
const MIN_PCT = 5;
// A week counts toward the "usual" size only with this much of the limit used.
const BASELINE_MIN_PCT = 10;
const BASELINE_WEEKS = 4;
// A drop this size against the usual size is called out.
const DROP_FLAG = 0.15;
// The share used falling by this many points within one window is a reset, not a stale reading.
const RESET_DROP = 3;
// Readings of one window can disagree on its reset time by a little.
const SAME_WINDOW_MS = 10 * 60 * 1000;
// Finished windows are summed again from the logs while the logs still hold them.
const RECOUNT_MS = 25 * 24 * 3600 * 1000;
const KEEP_MS = 400 * 24 * 3600 * 1000;

/** Windows long enough to track: a day or more, with a known length and reset. */
function trackable(w) {
  return !!w && Number.isFinite(w.usedPercent) && w.resetsAt != null && Number.isFinite(w.windowMins) && w.windowMins >= DAY_MINS;
}

/**
 * Which records a window covers. A model-scoped limit (`seven_day_opus`,
 * `seven_day_fable`, …) covers only replies from models whose name contains
 * one of the words in its key. Antigravity's pools say whose models they hold
 * in the label ("Gemini Flash weekly", "Claude/GPT weekly"). Anything else
 * covers every model.
 */
function modelMatcher(key, label = '') {
  const m = /^seven_day_(.+)$/.exec(key || '');
  const text = String(label || '').toLowerCase();
  let words;
  if (m) words = m[1].split('_').filter((w) => w.length > 2 && w !== 'code');
  else if (/\bgemini flash\b/.test(text)) words = ['flash'];
  else if (/\bgemini\b/.test(text)) words = ['gemini'];
  else if (/\b(claude|gpt)\b/.test(text)) words = ['claude', 'gpt'];
  else return () => true;
  if (!words.length) return () => true;
  return (model) => {
    const name = String(model || '').toLowerCase();
    return words.some((w) => name.includes(w));
  };
}

/** Sums the records of one provider and limit (key and label) between `from` and `until`. */
function measure(records, provider, key, from, until, label = '') {
  const covers = modelMatcher(key, label);
  const out = { tokens: 0, fresh: 0, cost: 0, unpriced: 0 };
  for (const r of records) {
    if (r.p !== provider || r.t < from || r.t > until || !covers(r.m)) continue;
    const all = r.i + r.cw + r.cr + r.o;
    out.tokens += all;
    out.fresh += r.i + r.cw + r.o;
    if (r.c == null) out.unpriced += all;
    else out.cost += r.c;
  }
  return out;
}

/** The full size implied by one stretch of a window ({ pct, tokens, … }), or null when too little is used to tell. */
function implied(seg) {
  if (!seg || !(seg.pct >= MIN_PCT)) return null;
  const share = Math.min(seg.pct, 100) / 100;
  return {
    tokens: seg.tokens / share,
    fresh: seg.fresh / share,
    // A dollar figure is only given when nearly every token had a price.
    cost: seg.unpriced <= seg.tokens * 0.02 ? seg.cost / share : null,
    // Whole-percent rounding: the true share is within half a point.
    spread: 0.5 / seg.pct,
    pct: seg.pct,
  };
}

/** The stretch of a window that gives the surest size: the one with the most of the limit used. */
function bestSegment(entry) {
  let best = null;
  for (const s of entry.segments || []) if (!best || s.pct > best.pct) best = s;
  return best;
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/** Entries written before windows were split at resets have their one stretch inline. */
function upgrade(e) {
  if (!Array.isArray(e.segments)) {
    e.segments = [{ start: e.start, at: e.at, pct: e.pct, tokens: e.tokens || 0, fresh: e.fresh || 0, cost: e.cost || 0, unpriced: e.unpriced || 0 }];
  }
  if (!Number.isFinite(e.total)) e.total = e.tokens || 0;
  if (!Number.isFinite(e.totalCost)) e.totalCost = e.cost || 0;
  e.resets = e.resets || [];
  delete e.samples;
  return e;
}

class CapacityLog {
  constructor({ file = null, now = () => Date.now() } = {}) {
    this.file = file;
    this.now = now;
    this.entries = [];
    this.dirty = false;
  }

  load() {
    if (!this.file) return;
    let data;
    try {
      data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      return;
    }
    for (const e of (data && data.entries) || []) {
      if (e && e.provider && e.key && Number.isFinite(e.end) && Number.isFinite(e.start)) this.entries.push(upgrade(e));
    }
  }

  save() {
    if (!this.file || !this.dirty) return;
    const tmp = `${this.file}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ v: 2, entries: this.entries }), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
      this.dirty = false;
    } catch {
      /* try again at the next save */
    }
  }

  _find(provider, w) {
    return this.entries.find((e) => e.provider === provider && e.key === w.key && Math.abs(e.end - w.resetsAt) <= SAME_WINDOW_MS);
  }

  /** When the window closed: at its reset, or earlier when a reset started a new one. */
  static closes(e) {
    return e.cutAt != null ? Math.min(e.cutAt, e.end) : e.end;
  }

  /**
   * Records one reading of a provider's limits. `records` is every usage
   * record known, `asOf` the time the share used was read, and `resetCredits`
   * (Codex) how many early resets the account has left.
   */
  record(provider, windows, records, asOf, { resetCredits = null } = {}) {
    const now = this.now();
    const list = Array.isArray(records) ? records : [...records];
    for (const w of windows || []) {
      if (!trackable(w) || w.resetsAt <= asOf) continue;
      const winStart = w.resetsAt - w.windowMins * 60000;
      if (winStart > asOf) continue;
      let e = this._find(provider, w);
      if (!e) {
        // A reset that also moved the reset time starts a new window while the old one is still open.
        for (const old of this.entries) {
          if (old.provider === provider && old.key === w.key && old.cutAt == null && old.end > winStart + SAME_WINDOW_MS && old.end > asOf) {
            old.cutAt = Math.max(old.at, winStart);
            old.resets.push({ at: old.cutAt, credit: resetCredits != null && old.credits != null && resetCredits < old.credits });
          }
        }
        e = { provider, key: w.key, label: w.label, windowMins: w.windowMins, start: winStart, end: w.resetsAt, at: asOf, pct: w.usedPercent, total: 0, totalCost: 0, credits: resetCredits, resets: [], segments: [] };
        e.segments.push({ start: winStart, at: asOf, pct: w.usedPercent, ...measure(list, provider, w.key, winStart, asOf, w.label) });
        this.entries.push(e);
        this.dirty = true;
        continue;
      }
      if (asOf < e.at) continue; // an older reading
      const seg = e.segments[e.segments.length - 1];
      if (w.usedPercent < seg.pct - RESET_DROP) {
        // Emptied early. The reset fell between the last reading and this one; counting from the last
        // reading puts the few tokens in between after it, which errs toward a smaller size, never a larger one.
        const from = e.at;
        e.resets.push({ at: from, credit: resetCredits != null && e.credits != null && resetCredits < e.credits });
        e.segments.push({ start: from, at: asOf, pct: w.usedPercent, ...measure(list, provider, w.key, from, asOf, w.label) });
      } else if (w.usedPercent >= seg.pct) {
        Object.assign(seg, { at: asOf, pct: w.usedPercent, ...measure(list, provider, w.key, seg.start, asOf, w.label) });
      }
      // A slightly lower share is an older reading from another session: the share is kept, the time moves on.
      e.at = asOf;
      e.pct = e.segments[e.segments.length - 1].pct;
      e.label = w.label;
      if (resetCredits != null) e.credits = resetCredits;
      this.dirty = true;
    }
    this.recount(list);
    for (let i = this.entries.length - 1; i >= 0; i--) {
      if (this.entries[i].end < now - KEEP_MS) {
        this.entries.splice(i, 1);
        this.dirty = true;
      }
    }
  }

  /** Tokens spent in each window the logs still cover, start to close (or to now for an open one). */
  recount(records) {
    const now = this.now();
    for (const e of this.entries) {
      const close = CapacityLog.closes(e);
      // A window is settled an hour after it closes, once the last of its logs have been read.
      if (e.settled || close < now - RECOUNT_MS) continue;
      const m = measure(records, e.provider, e.key, e.start, Math.min(close, now), e.label);
      if (m.tokens !== e.total || m.cost !== e.totalCost) {
        e.total = m.tokens;
        e.totalCost = m.cost;
        e.totalUnpriced = m.unpriced;
        this.dirty = true;
      }
      // An all-models window with model-scoped limits beside it (Claude's Fable weekly) is split by those models.
      const scoped = new Map();
      for (const o of this.entries) {
        if (o.provider === e.provider && o.key.startsWith(`${e.key}_`)) scoped.set(o.key, o.label);
      }
      if (scoped.size) {
        const parts = [...scoped].map(([key, label]) => ({ key, label, tokens: measure(records, e.provider, key, e.start, Math.min(close, now), label).tokens }));
        if (JSON.stringify(parts) !== JSON.stringify(e.parts)) {
          e.parts = parts;
          this.dirty = true;
        }
      }
      if (now > close + 3600 * 1000) {
        e.settled = true;
        this.dirty = true;
      }
    }
  }

  /**
   * One series per provider and limit, oldest window first. Each window has
   * the tokens spent in it, its implied full size, and any early resets; the
   * series has how the newest size compares with the ones before it.
   */
  series() {
    const groups = new Map();
    for (const e of this.entries) {
      const k = `${e.provider}|${e.key}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(e);
    }
    const now = this.now();
    const out = [];
    for (const list of groups.values()) {
      list.sort((a, b) => a.start - b.start || a.end - b.end);
      const weeks = list.map((e) => ({
        start: e.start,
        end: e.end,
        closes: CapacityLog.closes(e),
        done: CapacityLog.closes(e) <= now,
        pct: e.pct,
        at: e.at,
        total: e.total,
        totalCost: e.totalUnpriced > e.total * 0.02 ? null : e.totalCost,
        parts: e.parts || null,
        resets: e.resets.length,
        creditResets: e.resets.filter((r) => r.credit).length,
        implied: implied(bestSegment(e)),
        current: e.segments[e.segments.length - 1],
      }));
      const newest = list[list.length - 1];
      out.push({ provider: newest.provider, key: newest.key, label: newest.label, windowMins: newest.windowMins, weeks, trend: trend(weeks) });
    }
    return out;
  }
}

/**
 * The newest usable window's size against the median of up to four before
 * it, in tokens and in API dollars. Tokens alone swing with the model mix and
 * cache hits; dollars weight them roughly the way providers seem to, so a real
 * cut shows in both.
 */
function trend(weeks) {
  const usable = weeks.filter((w) => w.implied && w.implied.pct >= BASELINE_MIN_PCT);
  if (usable.length < 2) return null;
  const current = usable[usable.length - 1];
  const before = usable.slice(-1 - BASELINE_WEEKS, -1);
  const change = (pick) => {
    const vals = before.map(pick).filter((v) => v != null && v > 0);
    const now = pick(current);
    if (!vals.length || now == null) return null;
    const base = median(vals);
    return { base, now, change: now / base - 1 };
  };
  const tokens = change((w) => w.implied.tokens);
  const cost = change((w) => w.implied.cost);
  const dropped = (c) => c && c.change <= -DROP_FLAG;
  return {
    against: before.length,
    currentEnd: current.end,
    tokens,
    cost,
    // Both measures falling is the sign of a smaller limit; one alone is more likely a change in how it was used.
    flag: dropped(tokens) && (cost == null || dropped(cost)) ? 'down' : dropped(tokens) || dropped(cost) ? 'mixed' : null,
  };
}

module.exports = { CapacityLog, measure, implied, trend, modelMatcher, trackable, MIN_PCT, BASELINE_MIN_PCT, DROP_FLAG, RESET_DROP };
