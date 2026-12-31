'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CapacityLog, measure, implied, modelMatcher, trackable } = require('../src/capacity');

const H = 3600 * 1000;
const WEEK_MINS = 7 * 24 * 60;
const NOW = Date.parse('2026-12-04T12:00:00Z');
const rec = (t, m, tokens, c = 1, p = 'anthropic') => ({ p, m, t, i: 0, cw: 0, cr: tokens - 100, o: 100, c });
const weekly = (resetsAt, usedPercent, key = 'seven_day') => ({ key, label: 'Weekly', usedPercent, resetsAt, windowMins: WEEK_MINS });

test('only windows a day or longer with a reset time are tracked', () => {
  assert.equal(trackable(weekly(NOW, 10)), true);
  assert.equal(trackable({ key: 'five_hour', usedPercent: 10, resetsAt: NOW, windowMins: 300 }), false);
  assert.equal(trackable({ key: 'extra_usage', usedPercent: 10, resetsAt: NOW, windowMins: null }), false);
  assert.equal(trackable(weekly(null, 10)), false);
});

test('model-scoped limits count only their own models', () => {
  assert.equal(modelMatcher('seven_day')('claude-opus-5-5'), true);
  assert.equal(modelMatcher('seven_day_fable')('claude-fable-5-2'), true);
  assert.equal(modelMatcher('seven_day_fable')('claude-opus-5-5'), false);
  assert.equal(modelMatcher('seven_day_opus')('claude-opus-5-5 (fast)'), true);
  // Antigravity names its pools in the label.
  assert.equal(modelMatcher('bucket_7', 'Gemini weekly')('gemini-3-pro'), true);
  assert.equal(modelMatcher('bucket_7', 'Gemini weekly')('claude-sonnet-5-5'), false);
  assert.equal(modelMatcher('bucket_8', 'Gemini Flash weekly')('gemini-3-pro'), false);
  assert.equal(modelMatcher('bucket_9', 'Claude/GPT weekly')('gpt-oss-120b'), true);
  assert.equal(modelMatcher('seven_day', 'Weekly')('claude-fable-5-2'), true);
});

test('measure counts only the window, the provider, the model and readings up to asOf', () => {
  const end = NOW + 2 * 24 * H;
  const start = end - WEEK_MINS * 60000;
  const records = [
    rec(start - 1, 'claude-fable-5-2', 1000), // before the window
    rec(start + H, 'claude-fable-5-2', 1000),
    rec(start + 2 * H, 'claude-opus-5-5', 500),
    rec(start + 3 * H, 'gpt-5', 700, 1, 'openai'),
    rec(NOW + H, 'claude-fable-5-2', 9999), // after the reading
  ];
  const all = measure(records, 'anthropic', 'seven_day', start, NOW);
  assert.equal(all.tokens, 1500);
  assert.equal(all.fresh, 200);
  assert.equal(all.cost, 2);
  const fable = measure(records, 'anthropic', 'seven_day_fable', start, NOW);
  assert.equal(fable.tokens, 1000);
});

test('implied size is tokens over share used, and is withheld when too little is used', () => {
  const e = { pct: 20, tokens: 2e6, fresh: 2e5, cost: 50, unpriced: 0 };
  const x = implied(e);
  assert.equal(x.tokens, 1e7);
  assert.equal(x.fresh, 1e6);
  assert.equal(x.cost, 250);
  assert.equal(implied({ ...e, pct: 3 }), null);
  assert.equal(implied({ ...e, unpriced: 1e6 }).cost, null);
});

test('a slightly lower or older reading never replaces a newer one in the same window', () => {
  const log = new CapacityLog({ now: () => NOW });
  const end = NOW + 2 * 24 * H;
  const records = [rec(NOW - H, 'claude-fable-5-2', 1000)];
  log.record('anthropic', [weekly(end, 20)], records, NOW);
  log.record('anthropic', [weekly(end, 19)], records, NOW + H); // stale session
  log.record('anthropic', [weekly(end, 25)], records, NOW - H); // older
  const [s] = log.series();
  assert.equal(s.weeks.length, 1);
  assert.equal(s.weeks[0].pct, 20);
  log.record('anthropic', [weekly(end + 2000, 30)], records, NOW + H); // reset time jitter: same window
  assert.equal(log.series()[0].weeks.length, 1);
  assert.equal(log.series()[0].weeks[0].pct, 30);
  assert.equal(log.series()[0].weeks[0].resets, 0);
});

test('tokens spent count the whole window up to now, past the last limit reading', () => {
  let clock = NOW;
  const log = new CapacityLog({ now: () => clock });
  const end = NOW + 2 * 24 * H;
  const records = [rec(NOW - H, 'claude-fable-5-2', 1000)];
  log.record('anthropic', [weekly(end, 10)], records, NOW);
  records.push(rec(NOW + 10 * 60000, 'claude-fable-5-2', 500));
  clock = NOW + 20 * 60000;
  log.recount(records);
  const [wk] = log.series()[0].weeks;
  assert.equal(wk.total, 1500);
  assert.equal(wk.implied.tokens, 1000 / 0.1); // the size uses only tokens up to the reading
});

test('a reset in the middle of a window keeps the week total and sizes from the reset on', () => {
  let clock = NOW;
  const log = new CapacityLog({ now: () => clock });
  const end = NOW + 4 * 24 * H;
  const records = [rec(NOW - 2 * H, 'gpt-5', 8000, 1, 'openai')];
  const w = (pct) => [{ key: 'secondary', label: '7-day', usedPercent: pct, resetsAt: end, windowMins: WEEK_MINS }];
  log.record('openai', w(80), records, NOW, { resetCredits: 2 });
  // The user spends a reset credit: share used drops to 0, then climbs again.
  records.push(rec(NOW + 2 * H, 'gpt-5', 1000, 1, 'openai'));
  clock = NOW + 3 * H;
  log.record('openai', w(10), records, clock, { resetCredits: 1 });
  const [wk] = log.series()[0].weeks;
  assert.equal(wk.resets, 1);
  assert.equal(wk.creditResets, 1);
  assert.equal(wk.total, 9000);
  assert.equal(wk.implied.tokens, 8000 / 0.8); // the fuller stretch, before the reset
  assert.equal(wk.current.tokens, 1000);
});

test('a reset that moves the reset time closes the old window early', () => {
  let clock = NOW;
  const log = new CapacityLog({ now: () => clock });
  const records = [rec(NOW - 2 * H, 'gpt-5', 5000, 1, 'openai')];
  const w = (pct, resetsAt) => [{ key: 'secondary', label: '7-day', usedPercent: pct, resetsAt, windowMins: WEEK_MINS }];
  log.record('openai', w(60, NOW + 3 * 24 * H), records, NOW);
  // Reset at NOW + 1h starts a new seven-day window; it is first seen an hour later.
  records.push(rec(NOW + 1.5 * H, 'gpt-5', 700, 1, 'openai'));
  clock = NOW + 2 * H;
  log.record('openai', w(1, NOW + H + 7 * 24 * H), records, clock);
  const weeks = log.series()[0].weeks;
  assert.equal(weeks.length, 2);
  assert.equal(weeks[0].done, true);
  assert.equal(weeks[0].resets, 1);
  assert.equal(weeks[0].total, 5000);
  assert.equal(weeks[1].done, false);
  assert.equal(weeks[1].total, 700);
});

test('a limit that shrank is flagged against the weeks before it', () => {
  let clock = NOW - 6 * 7 * 24 * H;
  const log = new CapacityLog({ now: () => clock });
  const records = [];
  // Five weeks at the same habit: 10M tokens, $100, reach 50%.
  // Then a week where the same use reaches 70%: the limit is ~29% smaller.
  const pcts = [50, 50, 50, 50, 50, 70];
  for (const pct of pcts) {
    const end = clock + 7 * 24 * H;
    records.push(rec(clock + H, 'claude-fable-5-2', 10e6, 100));
    log.record('anthropic', [weekly(end, pct)], records, clock + 6 * 24 * H);
    clock = end + 1;
  }
  const [s] = log.series();
  assert.equal(s.weeks.length, 6);
  assert.equal(s.trend.against, 4);
  assert.ok(Math.abs(s.trend.tokens.change - (50 / 70 - 1)) < 1e-9);
  assert.equal(s.trend.flag, 'down');
});

test('fewer tokens per limit but the same dollars is called a change in use, not a cut', () => {
  let clock = NOW - 4 * 7 * 24 * H;
  const log = new CapacityLog({ now: () => clock });
  const records = [];
  const weeks = [
    { tokens: 10e6, cost: 100 },
    { tokens: 10e6, cost: 100 },
    { tokens: 5e6, cost: 100 }, // fewer cache reads, same spend
  ];
  for (const w of weeks) {
    const end = clock + 7 * 24 * H;
    records.push(rec(clock + H, 'claude-fable-5-2', w.tokens, w.cost));
    log.record('anthropic', [weekly(end, 50)], records, clock + 6 * 24 * H);
    clock = end + 1;
  }
  assert.equal(log.series()[0].trend.flag, 'mixed');
});

test('history survives a save and load', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'token-meter-')), 'capacity-history.json');
  const a = new CapacityLog({ file, now: () => NOW });
  a.record('openai', [{ key: 'secondary', label: '7-day', usedPercent: 12, resetsAt: NOW + 24 * H, windowMins: WEEK_MINS }], [rec(NOW - H, 'gpt-5', 4000, 1, 'openai')], NOW);
  a.save();
  const b = new CapacityLog({ file, now: () => NOW });
  b.load();
  const [s] = b.series();
  assert.equal(s.provider, 'openai');
  assert.equal(s.weeks[0].total, 4000);
  assert.equal(Math.round(s.weeks[0].implied.tokens), Math.round(4000 / 0.12));
});

test('an all-models week is split by the model-scoped limits beside it', () => {
  const log = new CapacityLog({ now: () => NOW });
  const end = NOW + 2 * 24 * H;
  const records = [rec(NOW - 2 * H, 'claude-fable-5-2', 400), rec(NOW - H, 'claude-opus-5-5', 600)];
  log.record('anthropic', [weekly(end, 30), { ...weekly(end, 50, 'seven_day_fable'), label: 'Weekly Fable' }], records, NOW);
  const all = log.series().find((s) => s.key === 'seven_day').weeks[0];
  assert.equal(all.total, 1000);
  assert.deepEqual(all.parts, [{ key: 'seven_day_fable', label: 'Weekly Fable', tokens: 400 }]);
  assert.equal(log.series().find((s) => s.key === 'seven_day_fable').weeks[0].total, 400);
});
