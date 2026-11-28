'use strict';

// What the same tokens would cost at pay-as-you-go API list prices.
//
// Prices come from OpenRouter's public model list, which carries each
// provider's list price per token, including separate rates for cache reads,
// cache writes and large prompts. A snapshot ships with the app; the app
// refreshes it once a day. No account or key is involved.

const SOURCE_URL = 'https://openrouter.ai/api/v1/models';
const SOURCE_NAME = 'OpenRouter';
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_PER_TOKEN = 0.01; // $10,000 per million tokens: anything above is bad data
const MIN_MODELS = 20;

// Our provider ids -> the prefix the price list uses.
const PREFIX = { anthropic: 'anthropic', openai: 'openai', antigravity: 'google', grok: 'x-ai' };

const rate = (v) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= MAX_PER_TOKEN ? n : null;
};

/** One price row: dollars per token for each kind of token, null where the list has no separate rate. */
function rates(p) {
  if (!p || typeof p !== 'object') return null;
  const input = rate(p.prompt);
  const output = rate(p.completion);
  if (input == null || output == null) return null;
  return { in: input, out: output, cr: rate(p.input_cache_read), cw: rate(p.input_cache_write), cw1h: rate(p.input_cache_write_1h) };
}

/** A model name in the form both sides are compared in: lower case, dots as dashes, no date stamp. */
function normalizeModel(name) {
  return String(name)
    .toLowerCase()
    .replace(/[-@]20\d{6}$/, '')
    .replace(/\./g, '-');
}

/** OpenRouter's model list -> our price table. Throws if the reply does not look like a price list. */
function fromOpenRouter(body, now = Date.now()) {
  const list = body && Array.isArray(body.data) ? body.data : null;
  if (!list) throw new Error('The price list was not in the expected form');
  const models = {};
  for (const m of list) {
    if (!m || typeof m.id !== 'string' || m.id.includes(':')) continue; // ":batch", ":free" and similar are not list price
    const slash = m.id.indexOf('/');
    if (slash <= 0) continue;
    const base = rates(m.pricing);
    if (!base) continue;
    const tiers = [];
    for (const o of Array.isArray(m.pricing.overrides) ? m.pricing.overrides : []) {
      const min = Number(o && o.min_prompt_tokens);
      const r = rates(o);
      if (r && Number.isFinite(min) && min > 0) tiers.push({ min, ...r });
    }
    tiers.sort((a, b) => a.min - b.min);
    const key = `${m.id.slice(0, slash).toLowerCase()}/${normalizeModel(m.id.slice(slash + 1))}`;
    models[key] = tiers.length ? { ...base, tiers } : base;
  }
  if (Object.keys(models).length < MIN_MODELS) throw new Error('The price list came back nearly empty');
  return { source: SOURCE_NAME, fetchedAt: now, models };
}

/** True if `table` is a price table this version can use (a saved file, or the bundled snapshot). */
function isTable(table) {
  return Boolean(table && typeof table === 'object' && table.models && typeof table.models === 'object' && Number.isFinite(table.fetchedAt));
}

async function fetchPrices({ fetchImpl = fetch, now = () => Date.now(), url = SOURCE_URL } = {}) {
  const res = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30000), redirect: 'error' });
  if (!res.ok) throw new Error(`The price list answered HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_BYTES) throw new Error('The price list was larger than expected');
  return fromOpenRouter(JSON.parse(text), now());
}

class PriceBook {
  constructor(table) {
    this.table = isTable(table) ? table : { source: SOURCE_NAME, fetchedAt: 0, models: {} };
    this.found = new Map();
  }

  /** The price row for a provider's model, or null if the list has no such model. Never a near match. */
  lookup(provider, model) {
    const norm = normalizeModel(model);
    let prefix = PREFIX[provider] || provider;
    if (provider === 'antigravity') {
      if (norm.startsWith('claude-')) prefix = 'anthropic';
      else if (/^(gpt-|o[134](-|$))/.test(norm)) prefix = 'openai';
    }
    const key = `${prefix}/${norm}`;
    let hit = this.found.get(key);
    if (hit === undefined) {
      hit = Object.prototype.hasOwnProperty.call(this.table.models, key) ? this.table.models[key] : null;
      this.found.set(key, hit);
    }
    return hit;
  }

  /**
   * Dollars for one model reply, or null if the model has no known price.
   * `rec` is a usage record: i fresh input, cw cache writes (w1 of them kept
   * for an hour), cr cache reads, o output.
   */
  cost(rec) {
    const entry = this.lookup(rec.p, rec.m);
    if (!entry) return null;
    let r = entry;
    const prompt = rec.i + rec.cw + rec.cr;
    for (const tier of entry.tiers || []) if (prompt >= tier.min) r = tier;
    const pick = (field) => r[field] ?? entry[field];
    const write = pick('cw') ?? r.in;
    const longWrite = pick('cw1h') ?? write;
    const read = pick('cr') ?? r.in;
    const w1 = Math.min(rec.w1 || 0, rec.cw);
    return rec.i * r.in + (rec.cw - w1) * write + w1 * longWrite + rec.cr * read + rec.o * r.out;
  }

  /** Dollars saved by prompt cache reads versus paying fresh input list rates, or 0 if unpriced. */
  savings(rec) {
    if (!rec.cr) return 0;
    const entry = this.lookup(rec.p, rec.m);
    if (!entry) return 0;
    let r = entry;
    const prompt = rec.i + rec.cw + rec.cr;
    for (const tier of entry.tiers || []) if (prompt >= tier.min) r = tier;
    const read = r.cr ?? entry.cr ?? r.in;
    return Math.max(0, rec.cr * (r.in - read));
  }
}

module.exports = { PriceBook, fetchPrices, fromOpenRouter, normalizeModel, isTable, SOURCE_URL, SOURCE_NAME };
