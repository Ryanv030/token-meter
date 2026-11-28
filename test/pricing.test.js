'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PriceBook, fromOpenRouter, fetchPrices, normalizeModel, isTable } = require('../src/pricing');
const { UsageStore } = require('../src/usage-store');
const claude = require('../src/sources/claude');

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
const filler = Array.from({ length: 20 }, (_, i) => ({ id: `acme/model-${i}`, pricing: { prompt: '0.000001', completion: '0.000002' } }));

// The shape OpenRouter's model list has, with made-up round prices.
const LIST = {
  data: [
    { id: 'anthropic/claude-test-5.5', pricing: { prompt: '0.000004', completion: '0.00002', input_cache_read: '0.0000002', input_cache_write: '0.000005', input_cache_write_1h: '0.000008' } },
    { id: 'anthropic/claude-test-5.5:batch', pricing: { prompt: '0.000002', completion: '0.00001' } },
    {
      id: 'openai/gpt-test',
      pricing: {
        prompt: '0.00001',
        completion: '0.00005',
        input_cache_read: '0.000001',
        overrides: [{ min_prompt_tokens: 272000, prompt: '0.00002', completion: '0.000075', input_cache_read: '0.000002' }],
      },
    },
    { id: 'x-ai/grok-test', pricing: { prompt: '0.000002', completion: '0.000006' } },
    { id: 'acme/broken', pricing: { prompt: 'free', completion: '0.1' } },
    { id: 'acme/absurd', pricing: { prompt: '5', completion: '5' } },
    ...filler,
  ],
};
const book = () => new PriceBook(fromOpenRouter(LIST, 1000));

test('model names are compared with dots, case and date stamps set aside', () => {
  assert.equal(normalizeModel('Claude-Opus-5.5'), 'claude-opus-5-5');
  assert.equal(normalizeModel('claude-haiku-4-5-20251001'), 'claude-haiku-4-5');
  assert.equal(normalizeModel('gpt-6.2-astra'), 'gpt-6-2-astra');
});

test('each kind of token is charged at its own rate', () => {
  // 1M fresh input, 1M cache writes (400K of them hour-long), 1M cache reads, 1M output.
  const cost = book().cost({ p: 'anthropic', m: 'claude-test-5-5', i: 1e6, cw: 1e6, w1: 4e5, cr: 1e6, o: 1e6 });
  near(cost, 4 + 0.6 * 5 + 0.4 * 8 + 0.2 + 20);
});

test('a large prompt moves the whole request to the higher rate', () => {
  const small = book().cost({ p: 'openai', m: 'gpt-test', i: 1e5, cw: 0, cr: 1e5, o: 1000 });
  near(small, 1e5 * 0.00001 + 1e5 * 0.000001 + 1000 * 0.00005);
  const large = book().cost({ p: 'openai', m: 'gpt-test', i: 1e5, cw: 0, cr: 2e5, o: 1000 });
  near(large, 1e5 * 0.00002 + 2e5 * 0.000002 + 1000 * 0.000075);
});

test('tokens with no separate cache rate are charged as plain input', () => {
  near(book().cost({ p: 'grok', m: 'grok-test', i: 10, cw: 20, cr: 30, o: 0 }), 60 * 0.000002);
});

test('a model the list does not have is left unpriced, never matched to a similar one', () => {
  const b = book();
  assert.equal(b.cost({ p: 'anthropic', m: 'claude-test-5', i: 1, cw: 0, cr: 0, o: 1 }), null);
  assert.equal(b.cost({ p: 'anthropic', m: 'claude-test-5-5 (fast)', i: 1, cw: 0, cr: 0, o: 1 }), null);
  assert.equal(b.cost({ p: 'anthropic', m: 'constructor', i: 1, cw: 0, cr: 0, o: 1 }), null);
  assert.equal(new PriceBook(null).cost({ p: 'anthropic', m: 'claude-test-5-5', i: 1, cw: 0, cr: 0, o: 1 }), null);
});

test('discount variants and bad rows are left out of the table', () => {
  const table = fromOpenRouter(LIST, 1000);
  assert.equal(table.models['anthropic/claude-test-5-5'].in, 0.000004); // not the batch price
  assert.equal(table.models['acme/broken'], undefined);
  assert.equal(table.models['acme/absurd'], undefined);
  assert.ok(isTable(table));
  assert.throws(() => fromOpenRouter({ data: [] }));
  assert.throws(() => fromOpenRouter({ error: 'nope' }));
  assert.equal(isTable({ models: [] , fetchedAt: 'x' }), false);
});

test('a failed or odd download is an error, so the old prices stay in use', async () => {
  const reply = (status, body) => async () => ({ ok: status === 200, status, text: async () => body });
  await assert.rejects(fetchPrices({ fetchImpl: reply(503, '') }));
  await assert.rejects(fetchPrices({ fetchImpl: reply(200, '<html>') }));
  const table = await fetchPrices({ fetchImpl: reply(200, JSON.stringify(LIST)), now: () => 42 });
  assert.equal(table.fetchedAt, 42);
});

test('the store prices every reply, and reprices when the list changes', () => {
  const store = new UsageStore();
  store.setPricer((rec) => book().cost(rec));
  store.put('a', { p: 'anthropic', m: 'claude-test-5-5', t: 0, i: 1e6, cw: 0, cr: 0, o: 0 });
  store.put('b', { p: 'anthropic', m: 'mystery', t: 0, i: 5, cw: 0, cr: 0, o: 5 });
  const row = (model) => store.rows().find((r) => r[1] === model);
  near(row('claude-test-5-5')[7], 4);
  assert.equal(row('claude-test-5-5')[8], 0);
  assert.deepEqual(row('mystery').slice(7), [0, 10]);
  store.setPricer(() => 1);
  assert.deepEqual(row('mystery').slice(7), [1, 0]);
  // A fuller copy of the same reply replaces the first one's cost, it does not add to it.
  store.setPricer((rec) => rec.o);
  store.put('a', { p: 'anthropic', m: 'claude-test-5-5', t: 0, i: 1e6, cw: 0, cr: 0, o: 7 });
  near(row('claude-test-5-5')[7], 7);
  // Saved and loaded again, the hour-long cache writes are kept.
  store.put('c', { p: 'anthropic', m: 'claude-test-5-5', t: 0, i: 0, cw: 10, w1: 4, cr: 0, o: 1 });
  const copy = new UsageStore();
  copy.load(JSON.parse(JSON.stringify(store.toJSON())));
  assert.equal(copy.records.get('c').w1, 4);
});

test('Claude logs give the hour-long share of cache writes, and fast mode is kept apart', () => {
  const line = (usage) => Buffer.from(JSON.stringify({ type: 'assistant', timestamp: '2026-11-19T17:30:00.000Z', message: { id: 'm1', model: 'claude-test-5-5', usage } }));
  const base = { input_tokens: 2, cache_read_input_tokens: 0, output_tokens: 5 };
  const std = claude.parseLine(line({ ...base, cache_creation_input_tokens: 100, cache_creation: { ephemeral_1h_input_tokens: 60, ephemeral_5m_input_tokens: 40 }, speed: 'standard' }));
  assert.equal(std.rec.w1, 60);
  assert.equal(std.rec.m, 'claude-test-5-5');
  const fast = claude.parseLine(line({ ...base, cache_creation_input_tokens: 0, speed: 'fast' }));
  assert.equal(fast.rec.m, 'claude-test-5-5 (fast)');
  assert.equal(fast.rec.w1, 0);
});

test('cache savings computes the dollar difference between uncached input and cache read rates', () => {
  const b = book();
  // 1M cache reads on claude-test-5-5: input $4/M vs cache read $0.20/M => $3.80 saved
  near(b.savings({ p: 'anthropic', m: 'claude-test-5-5', i: 0, cw: 0, cr: 1e6, o: 0 }), 3.8);
  // Large prompt tier on gpt-test: input $20/M vs cache read $2/M => $18/M saved on 300k cached
  near(b.savings({ p: 'openai', m: 'gpt-test', i: 1e5, cw: 0, cr: 3e5, o: 0 }), 3e5 * (0.00002 - 0.000002));
  assert.equal(b.savings({ p: 'anthropic', m: 'unknown', i: 0, cw: 0, cr: 1e6, o: 0 }), 0);

  const store = new UsageStore();
  store.setPricer(
    (rec) => b.cost(rec),
    (rec) => b.savings(rec),
  );
  store.put('s1', { p: 'anthropic', m: 'claude-test-5-5', t: 0, i: 0, cw: 0, cr: 1e6, o: 10 });
  const saved = store.savingsRows();
  assert.equal(saved.length, 1);
  near(saved[0][3], 3.8);
});
