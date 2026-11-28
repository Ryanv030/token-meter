'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readNewLines } = require('../src/tail');
const { UsageStore } = require('../src/usage-store');
const { Scanner } = require('../src/scanner');
const claude = require('../src/sources/claude');
const codex = require('../src/sources/codex');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'token-meter-'));
const NOW = Date.parse('2026-11-19T18:00:00Z');

const claudeLine = (id, out, extra = {}) =>
  JSON.stringify({
    type: 'assistant',
    timestamp: '2026-11-19T17:30:00.000Z',
    message: { id, model: 'claude-fable-5-2', usage: { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: out } },
    ...extra,
  });

const codexCount = (total, last, ts = '2026-11-19T17:27:49.341Z') =>
  JSON.stringify({
    timestamp: ts,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { total_tokens: total }, last_token_usage: { input_tokens: last, cached_input_tokens: last - 100, output_tokens: 50, total_tokens: last + 50 } },
      rate_limits: { primary: { used_percent: 3, window_minutes: 10080, resets_at: 1795648589 }, secondary: null, plan_type: 'prolite' },
    },
  });

test('readNewLines returns whole lines only and resumes where it stopped', async () => {
  const file = path.join(tmp(), 'a.jsonl');
  fs.writeFileSync(file, 'one\ntwo\nthr');
  const seen = [];
  let offset = await readNewLines(file, 0, (b) => seen.push(b.toString()));
  assert.deepEqual(seen, ['one', 'two']);
  assert.equal(offset, 8);
  fs.appendFileSync(file, 'ee\nfour\n');
  offset = await readNewLines(file, offset, (b) => seen.push(b.toString()));
  assert.deepEqual(seen, ['one', 'two', 'three', 'four']);
  assert.equal(offset, fs.statSync(file).size);
});

test('readNewLines handles a line longer than one read', async () => {
  const file = path.join(tmp(), 'big.jsonl');
  const long = 'x'.repeat(9 * 1024 * 1024);
  fs.writeFileSync(file, `${long}\nend\n`);
  const lengths = [];
  await readNewLines(file, 0, (b) => lengths.push(b.length));
  assert.deepEqual(lengths, [long.length, 3]);
});

test('a Claude reply logged twice is counted once, at its fullest', () => {
  const store = new UsageStore();
  for (const out of [5, 40, 40]) {
    const hit = claude.parseLine(Buffer.from(claudeLine('msg_1', out)));
    store.put(hit.id, hit.rec);
  }
  // No price list is set here, so the cost is 0 and every token counts as unpriced.
  assert.deepEqual(store.rows(), [['anthropic', 'claude-fable-5-2', Date.parse('2026-11-19T17:00:00Z'), 2, 100, 1000, 40, 0, 1142]]);
});

test('Claude lines that are not real model replies are skipped', () => {
  assert.equal(claude.parseLine(Buffer.from('{"type":"user","message":{"usage":{}}}')), null);
  assert.equal(claude.parseLine(Buffer.from(claudeLine('m', 5).replace('claude-fable-5-2', '<synthetic>'))), null);
  assert.equal(claude.parseLine(Buffer.from('{"usage" broken')), null);
});

test('Claude limit numbers become windows, shortest first', () => {
  const windows = claude.parseLimits({ rate_limits: { seven_day: { used_percentage: 28, resets_at: 1795597200 }, five_hour: { used_percentage: 12.5, resets_at: 1795130000 } } });
  assert.deepEqual(windows.map((w) => [w.label, w.usedPercent, w.resetsAt, w.windowMins]), [
    ['5-hour', 12.5, 1795130000000, 300],
    ['Weekly', 28, 1795597200000, 10080],
  ]);
  assert.deepEqual(claude.parseLimits({}), []);
});

test('Codex counts each call once and splits cached from fresh input', () => {
  const state = {};
  assert.equal(codex.parseLine(Buffer.from(JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6-astra' } })), state, 'x'), null);
  const first = codex.parseLine(Buffer.from(codexCount(20208, 20158)), state, 'o:f:1');
  assert.deepEqual(first.record.rec, { p: 'openai', m: 'gpt-6-astra', t: Date.parse('2026-11-19T17:27:49.341Z'), i: 100, cw: 0, w1: 0, cr: 20058, o: 50 });
  assert.equal(first.limits.plan, 'prolite');
  assert.deepEqual(first.limits.windows[0], { key: 'primary', label: 'Weekly', usedPercent: 3, resetsAt: 1795648589000, windowMins: 10080 });
  const repeat = codex.parseLine(Buffer.from(codexCount(20208, 20158)), state, 'o:f:2');
  assert.equal(repeat.record, undefined);
});

test('Codex limits are read from the app server form too', () => {
  const got = codex.parseLimits({ primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1795130000 }, secondary: { usedPercent: 9, windowDurationMins: 10080, resetsAt: 1795648589 }, planType: 'plus' });
  assert.deepEqual(got.windows.map((w) => w.label), ['5-hour', 'Weekly']);
  assert.equal(got.plan, 'plus');
  assert.deepEqual(codex.parseDaily({ dailyUsageBuckets: [{ startDate: '2026-11-18', tokens: 7 }, { startDate: 'bad', tokens: 1 }] }), [{ dayMs: Date.parse('2026-11-18T00:00:00Z'), tokens: 7 }]);
});

test('the scanner reads only what is new, survives a restart, and forgets old use', async () => {
  const dir = tmp();
  const claudeDir = path.join(dir, 'claude', 'proj', 'sess', 'subagents');
  const codexDir = path.join(dir, 'codex', '2026', '11', '19');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });
  const cFile = path.join(claudeDir, 'agent-1.jsonl');
  const oFile = path.join(codexDir, 'rollout-1.jsonl');
  const old = claudeLine('msg_old', 9).replace('2026-11-19T17:30', '2026-09-01T17:30');
  fs.writeFileSync(cFile, `${claudeLine('msg_1', 40)}\n${old}\n`);
  fs.writeFileSync(oFile, `${JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6-astra' } })}\n${codexCount(1000, 950)}\n`);
  const cacheFile = path.join(dir, 'cache.json');
  const make = () => new Scanner({ store: new UsageStore(), claudeDir: path.join(dir, 'claude'), codexDir: path.join(dir, 'codex'), cacheFile, now: () => NOW });

  const a = make();
  assert.equal(await a.scan(), true);
  assert.equal(a.store.records.size, 2); // the September reply is outside the 30 days
  assert.equal(a.codexLimits.plan, 'prolite');
  assert.equal(await a.scan(), false);
  a.saveCache();

  fs.appendFileSync(cFile, `${claudeLine('msg_2', 7)}\n`);
  fs.appendFileSync(oFile, `${codexCount(3000, 1950, '2026-11-19T17:40:00.000Z')}\n`);
  const b = make();
  b.loadCache();
  assert.equal(b.store.records.size, 2);
  assert.equal(await b.scan(), true);
  assert.equal(b.store.records.size, 4);
  const openai = b.store.rows().filter((r) => r[0] === 'openai');
  assert.equal(openai.length, 1);
  assert.equal(openai[0][1], 'gpt-6-astra'); // the model name carried over the restart
  assert.equal(openai[0][3] + openai[0][5], 950 + 1950);

  // A file rewritten from the start is read again without doubling anything.
  fs.writeFileSync(oFile, `${JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6-astra' } })}\n${codexCount(500, 450)}\n`);
  await b.scan();
  const after = b.store.rows().filter((r) => r[0] === 'openai');
  assert.equal(after[0][3] + after[0][5], 450);
});

test('the Claude plan is named from what Claude Code reports', async () => {
  assert.equal(claude.planLabel({ loggedIn: true, subscriptionType: 'max', planTier: 'max_20x' }), 'Ultra');
  assert.equal(claude.planLabel({ loggedIn: true, subscriptionType: 'pro' }), 'Pro');
  assert.equal(claude.planLabel({ loggedIn: false, subscriptionType: 'pro' }), null);
  assert.equal(claude.planLabel({ loggedIn: true }), null);
  const fake = (out) => (bin, args, opts, cb) => cb(null, out);
  assert.equal(await claude.readPlan({ bin: '/x/claude', execFileImpl: fake('{"loggedIn":true,"planTier":"max_5x"}') }), 'Max 5x');
  assert.equal(await claude.readPlan({ bin: '/x/claude', execFileImpl: fake('not json') }), null);
  assert.equal(await claude.readPlan({ bin: null }), null);
});

test('Claude /usage reports parse overall, model-scoped (Fable), 5-hour and extra usage limits', async () => {
  const { EventEmitter } = require('events');
  const report = {
    rate_limits: {
      limits: [
        {
          kind: 'weekly_scoped',
          group: 'weekly',
          percent: 76,
          resets_at: '2026-12-02T08:59:59.992403+00:00',
          scope: { model: { display_name: 'Fable' }, surface: null },
        },
        {
          kind: 'weekly_all',
          group: 'weekly',
          percent: 66,
          resets_at: '2026-12-02T08:59:59.740016+00:00',
          scope: null,
        },
        {
          kind: 'five_hour',
          group: 'five_hour',
          percent: 18,
          resets_at: '2026-11-28T23:59:59.812+00:00',
          scope: null,
        },
      ],
      extra_usage: { is_enabled: false, monthly_limit: 20000, used_credits: 0, utilization: 0, currency: 'USD' },
    },
  };
  const windows = claude.parseUsageReport(report);
  assert.deepEqual(windows, [
    { key: 'five_hour', label: '5-hour', usedPercent: 18, resetsAt: Date.parse('2026-11-29T00:00:00.000Z'), windowMins: 300 },
    { key: 'seven_day', label: 'Weekly', usedPercent: 66, resetsAt: Date.parse('2026-12-02T09:00:00.000Z'), windowMins: 10080 },
    { key: 'seven_day_fable', label: 'Weekly Fable', usedPercent: 76, resetsAt: Date.parse('2026-12-02T09:00:00.000Z'), windowMins: 10080 },
  ]);

  // Enabled extra_usage is included as a trailing window.
  const withExtra = claude.parseUsageReport({
    rate_limits: {
      limits: [report.rate_limits.limits[1]],
      extra_usage: { is_enabled: true, monthly_limit: 20000, used_credits: 5000, utilization: 25, currency: 'USD' },
    },
  });
  assert.deepEqual(withExtra.map((w) => [w.key, w.label, w.usedPercent]), [
    ['seven_day', 'Weekly', 66],
    ['extra_usage', 'Extra usage', 25],
  ]);

  // readAccount reads stream-json NDJSON output via spawnImpl.
  const fakeSpawn = (stdout, code = 0, stderr = '') => () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    process.nextTick(() => {
      if (stdout) child.stdout.emit('data', Buffer.from(stdout));
      if (stderr) child.stderr.emit('data', Buffer.from(stderr));
      child.emit('close', code);
    });
    return child;
  };
  const ndjson = `{"type":"system","subtype":"init"}\n${JSON.stringify({ type: 'user', usage_report: report })}\n{"type":"result","subtype":"success"}\n`;
  const acct = await claude.readAccount({ bin: '/x/claude', spawnImpl: fakeSpawn(ndjson) });
  assert.equal(acct.windows.length, 3);
  assert.equal(acct.windows[2].key, 'seven_day_fable');
  assert.equal(acct.windows[2].usedPercent, 76);

  await assert.rejects(claude.readAccount({ bin: null }), /not installed/);
  await assert.rejects(claude.readAccount({ bin: '/x/claude', spawnImpl: fakeSpawn('', 1, 'not logged in\n') }), /not logged in/);
});
