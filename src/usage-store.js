'use strict';

const HOUR = 3600 * 1000;

/**
 * Token use, one record per model reply, summed into hourly buckets.
 * A record is { p: provider, m: model, t: time in ms, i: fresh input,
 * cw: written to cache (w1 of those kept for an hour), cr: read from cache,
 * o: output }. A bucket is [input, cacheWrite, cacheRead, output, dollars,
 * tokens that have no known price].
 */
class UsageStore {
  constructor() {
    this.records = new Map();
    this.buckets = new Map();
    this.version = 0;
    this.pricer = () => null;
    this.savingsPricer = () => 0;
  }

  static key(rec) {
    return `${rec.p}|${rec.m}|${Math.floor(rec.t / HOUR) * HOUR}`;
  }

  _apply(rec, sign) {
    const k = UsageStore.key(rec);
    let b = this.buckets.get(k);
    if (!b) this.buckets.set(k, (b = [0, 0, 0, 0, 0, 0, 0]));
    b[0] += sign * rec.i;
    b[1] += sign * rec.cw;
    b[2] += sign * rec.cr;
    b[3] += sign * rec.o;
    if (rec.c == null) b[5] += sign * (rec.i + rec.cw + rec.cr + rec.o);
    else b[4] += sign * rec.c;
    b[6] += sign * (rec.s || 0);
    if (sign < 0 && !b[0] && !b[1] && !b[2] && !b[3]) this.buckets.delete(k);
  }

  /**
   * Sets how a record is priced: fn(rec) -> dollars, or null when the model
   * has no known price. Optional savingsFn(rec) -> dollars saved by cache reads.
   * Every record is priced again, since prices change.
   */
  setPricer(fn, savingsFn = () => 0) {
    this.pricer = fn;
    this.savingsPricer = savingsFn;
    this.buckets.clear();
    for (const rec of this.records.values()) {
      rec.c = fn(rec);
      rec.s = savingsFn(rec) || 0;
      this._apply(rec, 1);
    }
    this.version++;
  }

  /**
   * Adds a record, or replaces the one with the same id. The same reply can
   * show up more than once (it is logged as it streams, and copied into
   * resumed sessions), so the fullest copy wins and nothing is counted twice.
   */
  put(id, rec) {
    const old = this.records.get(id);
    if (old) {
      if (rec.o < old.o) return;
      if (rec.o === old.o && rec.i === old.i && rec.cw === old.cw && rec.cr === old.cr) return;
      this._apply(old, -1);
    }
    rec.w1 = rec.w1 || 0;
    rec.c = this.pricer(rec);
    rec.s = this.savingsPricer(rec) || 0;
    this.records.set(id, rec);
    this._apply(rec, 1);
    this.version++;
  }

  /** Drops every record older than `beforeMs`. */
  prune(beforeMs) {
    for (const [id, rec] of this.records) {
      if (rec.t < beforeMs) {
        this._apply(rec, -1);
        this.records.delete(id);
        this.version++;
      }
    }
  }

  /** Drops every record whose id starts with `prefix` (a file that was rewritten). */
  dropPrefix(prefix) {
    for (const [id, rec] of this.records) {
      if (id.startsWith(prefix)) {
        this._apply(rec, -1);
        this.records.delete(id);
        this.version++;
      }
    }
  }

  /** Rows of [provider, model, hourMs, input, cacheWrite, cacheRead, output, dollars, unpricedTokens]. */
  rows() {
    const out = [];
    for (const [k, b] of this.buckets) {
      const [p, m, h] = k.split('|');
      // Adding and removing dollar amounts can leave a hair of rounding error behind.
      out.push([p, m, Number(h), b[0], b[1], b[2], b[3], Math.max(0, b[4]), Math.max(0, b[5])]);
    }
    return out;
  }

  /** Rows of [provider, model, hourMs, savedDollars] for buckets with cache read savings. */
  savingsRows() {
    const out = [];
    for (const [k, b] of this.buckets) {
      if (b[6] <= 0) continue;
      const [p, m, h] = k.split('|');
      out.push([p, m, Number(h), Math.max(0, b[6])]);
    }
    return out;
  }

  toJSON() {
    const recs = [];
    for (const [id, r] of this.records) recs.push([id, r.p, r.m, r.t, r.i, r.cw, r.cr, r.o, r.w1]);
    return recs;
  }

  load(recs) {
    for (const [id, p, m, t, i, cw, cr, o, w1] of recs || []) this.put(id, { p, m, t, i, cw, cr, o, w1: w1 || 0 });
  }
}

module.exports = { UsageStore, HOUR };
