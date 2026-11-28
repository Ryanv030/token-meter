'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const antigravity = require('../src/sources/antigravity');
const { UsageStore } = require('../src/usage-store');
const { Scanner } = require('../src/scanner');
const { PriceBook, fromOpenRouter } = require('../src/pricing');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'token-meter-ag-'));
const NOW = Date.parse('2026-11-28T18:30:00Z');

const agLine = (step, out, extra = {}) =>
  JSON.stringify({
    step_index: step,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-11-28T18:14:03Z',
    model: 'gemini-4-neon-high',
    input_tokens: 3249,
    cache_read_tokens: 32707,
    output_tokens: out,
    ...extra,
  });

test('Antigravity model names strip reasoning-effort suffixes and models/ prefix', () => {
  assert.equal(antigravity.normalizeModelName('gemini-4-neon-high'), 'gemini-4-neon');
  assert.equal(antigravity.normalizeModelName('gemini-3-1-pro-preview-low'), 'gemini-3-1-pro-preview');
  assert.equal(antigravity.normalizeModelName('claude-opus-4-6-thinking-high'), 'claude-opus-4-6');
  assert.equal(antigravity.normalizeModelName('models/gemini-2.5-pro'), 'gemini-2.5-pro');
  assert.equal(antigravity.normalizeModelName('gemini-3-5-flash'), 'gemini-3-5-flash');
});

test('Antigravity transcript lines parse PLANNER_RESPONSE and skip other entries', () => {
  const hit = antigravity.parseLine(Buffer.from(agLine(4, 521)), 'conv-1');
  assert.deepEqual(hit, {
    id: 'g:conv-1:4',
    rec: {
      p: 'antigravity',
      m: 'gemini-4-neon',
      t: Date.parse('2026-11-28T18:14:03Z'),
      i: 3249,
      cw: 0,
      w1: 0,
      cr: 32707,
      o: 521,
    },
  });
  assert.equal(antigravity.parseLine(Buffer.from(JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-11-28T18:13:55Z' })), 'conv-1'), null);
  assert.equal(antigravity.parseLine(Buffer.from(JSON.stringify({ step_index: 2, type: 'GENERIC', created_at: '2026-11-28T18:14:00Z' })), 'conv-1'), null);
  assert.equal(antigravity.parseLine(Buffer.from(agLine(5, 0, { input_tokens: 0, cache_read_tokens: 0 })), 'conv-1'), null);
  assert.equal(antigravity.parseLine(Buffer.from('{"PLANNER_RESPONSE" broken')), null);
});

test('conversationId extracts the conversation UUID from nested transcript paths', () => {
  assert.equal(
    antigravity.conversationId('/Users/test/.gemini/antigravity/brain/a6eb6fa9-6d7f-4532-ab3a-c64d1378f960/.system_generated/logs/transcript.jsonl'),
    'a6eb6fa9-6d7f-4532-ab3a-c64d1378f960',
  );
  assert.equal(antigravity.conversationId('/tmp/sessions/conv-42/transcript.jsonl'), 'conv-42');
});

test('Scanner tails Antigravity transcripts, deduplicates updates, persists cache, and handles rewrites', async () => {
  const dir = tmp();
  const agLogDir = path.join(dir, 'brain', 'conv-abc', '.system_generated', 'logs');
  fs.mkdirSync(agLogDir, { recursive: true });
  const tFile = path.join(agLogDir, 'transcript.jsonl');
  const fullFile = path.join(agLogDir, 'transcript_full.jsonl');
  const old = agLine(1, 50, { created_at: '2026-09-01T18:00:00Z' });
  fs.writeFileSync(tFile, `${old}\n${agLine(2, 100)}\n`);
  // transcript_full.jsonl must be ignored so nothing is double-counted
  fs.writeFileSync(fullFile, `${agLine(2, 100)}\n${agLine(99, 999)}\n`);

  const cacheFile = path.join(dir, 'cache.json');
  const make = () =>
    new Scanner({
      store: new UsageStore(),
      claudeDir: path.join(dir, 'no-claude'),
      codexDir: path.join(dir, 'no-codex'),
      antigravityDirs: [path.join(dir, 'brain'), path.join(dir, 'brain')], // duplicate dir deduplicated
      cacheFile,
      now: () => NOW,
    });

  const a = make();
  assert.equal(await a.scan(), true);
  assert.equal(a.store.records.size, 1); // old step pruned, fullFile ignored
  assert.equal(await a.scan(), false);
  a.saveCache();

  // Append an updated copy of step 2 (higher output) and a new step 3
  fs.appendFileSync(tFile, `${agLine(2, 250)}\n${agLine(3, 50)}\n`);
  const b = make();
  b.loadCache();
  assert.equal(b.store.records.size, 1);
  assert.equal(await b.scan(), true);
  assert.equal(b.store.records.size, 2);
  const rows = b.store.rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0][0], 'antigravity');
  assert.equal(rows[0][1], 'gemini-4-neon');
  assert.equal(rows[0][6], 300); // 250 + 50

  // Rewriting the transcript from scratch drops old steps cleanly
  fs.writeFileSync(tFile, `${agLine(10, 42)}\n`);
  await b.scan();
  assert.equal(b.store.records.size, 1);
  assert.equal(b.store.rows()[0][6], 42);
});

test('PriceBook prices Antigravity Gemini, Claude and OpenAI models accurately without near matches', () => {
  const filler = Array.from({ length: 20 }, (_, i) => ({ id: `acme/model-${i}`, pricing: { prompt: '0.000001', completion: '0.000002' } }));
  const table = fromOpenRouter(
    {
      data: [
        { id: 'google/gemini-4-neon', pricing: { prompt: '0.000003', completion: '0.000015', input_cache_read: '0.00000015' } },
        { id: 'anthropic/claude-sonnet-4-5', pricing: { prompt: '0.000003', completion: '0.000015', input_cache_read: '0.0000003' } },
        { id: 'openai/gpt-5', pricing: { prompt: '0.000002', completion: '0.00001' } },
        ...filler,
      ],
    },
    1000,
  );
  const book = new PriceBook(table);
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
  near(book.cost({ p: 'antigravity', m: 'gemini-4-neon', i: 1e6, cw: 0, cr: 1e6, o: 1e6 }), 3 + 0.15 + 15);
  near(book.cost({ p: 'antigravity', m: 'claude-sonnet-4-5', i: 1e6, cw: 0, cr: 0, o: 1e6 }), 18);
  near(book.cost({ p: 'antigravity', m: 'gpt-5', i: 1e6, cw: 0, cr: 0, o: 1e6 }), 12);
  assert.equal(book.cost({ p: 'antigravity', m: 'gemini-unknown', i: 100, cw: 0, cr: 0, o: 10 }), null);
});

test('Antigravity quota summary and user status replies parse into limit windows and plan', () => {
  const summary = antigravity.parseQuotaSummary({
    response: {
      groups: [
        {
          id: 'gemini-group',
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-weekly', displayName: 'Weekly limit', window: 'weekly', remainingFraction: 0.7, resetTime: '2026-12-03T10:00:00Z' },
            { bucketId: 'gemini-5h', displayName: '5-hour limit', window: '5h', remainingFraction: 0.85, resetTime: '2026-11-28T22:15:00Z' },
          ],
        },
        {
          id: '3p-group',
          displayName: 'Claude and GPT models',
          buckets: [{ bucketId: '3p-5h', displayName: '5-hour limit', window: '5h', remainingFraction: 0.5, resetTime: '2026-11-28T21:00:00Z' }],
        },
      ],
    },
  });
  assert.equal(summary.length, 3);
  assert.equal(summary[0].label, 'Gemini 5-hour');
  assert.ok(Math.abs(summary[0].usedPercent - 15) < 1e-9);
  assert.equal(summary[0].windowMins, 300);
  assert.equal(summary[1].label, 'Gemini weekly');
  assert.ok(Math.abs(summary[1].usedPercent - 30) < 1e-9);
  assert.equal(summary[1].windowMins, 10080);
  assert.equal(summary[2].label, 'Claude/GPT 5-hour');
  assert.equal(summary[2].usedPercent, 50);
  assert.equal(summary[2].windowMins, 300);

  const status = antigravity.parseUserStatus({
    userStatus: {
      userTier: { name: 'Google AI Ultra' },
      planStatus: { planName: 'Pro' },
      cascadeModelConfigData: {
        clientModelConfigs: [
          { label: 'Gemini 4 Neon (High)', quotaInfo: { remainingFraction: 0.75, resetTime: '2026-11-28T22:00:00Z' } },
          { label: 'Gemini 4 Neon (Low)', quotaInfo: { remainingFraction: 0.8, resetTime: '2026-11-28T22:00:00Z' } },
          { label: 'Gemini 3.5 Flash', quotaInfo: { remainingFraction: 0.9, resetTime: '2026-11-28T23:00:00Z' } },
          { label: 'Claude Sonnet 4.5', quotaInfo: { remainingFraction: 0.6, resetTime: '2026-11-28T21:30:00Z' } },
        ],
      },
    },
  });
  assert.equal(status.plan, 'Google AI Ultra');
  assert.deepEqual(
    status.windows.map((w) => [w.label, Math.round(w.usedPercent)]),
    [
      ['Gemini', 25],
      ['Gemini Flash', 10],
      ['Claude/GPT', 40],
    ],
  );
});

test('discoverDaemons and readAccount query live local daemons and skip dead ones', async () => {
  const dir = tmp();
  // Dead PID entry should be ignored
  fs.writeFileSync(path.join(dir, 'hub_dead.json'), JSON.stringify({ pid: 99999, httpPort: 40001, csrfToken: 'dead' }));
  // Live PID entry
  fs.writeFileSync(path.join(dir, 'hub_live.json'), JSON.stringify({ pid: 12345, httpPort: 40002, csrfToken: 'tok-live' }));

  const daemons = antigravity.discoverDaemons({ daemonDirs: [dir], isAlive: (pid) => pid === 12345 });
  assert.equal(daemons.length, 1);
  assert.equal(daemons[0].httpPort, 40002);

  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers });
    if (url.endsWith('/GetUserStatus')) {
      return { ok: true, json: async () => ({ userStatus: { userTier: { name: 'Google AI Pro' } } }) };
    }
    if (url.endsWith('/RetrieveUserQuotaSummary')) {
      return {
        ok: true,
        json: async () => ({
          response: {
            groups: [{ id: 'g', displayName: 'Gemini Models', buckets: [{ bucketId: 'b1', displayName: '5-hour limit', window: '5h', remainingFraction: 0.6, resetTime: '2026-11-28T22:00:00Z' }] }],
          },
        }),
      };
    }
    return { ok: false };
  };

  const acct = await antigravity.readAccount({ daemonDirs: [dir], isAlive: (pid) => pid === 12345, fetchImpl });
  assert.equal(acct.plan, 'Google AI Pro');
  assert.equal(acct.windows.length, 1);
  assert.equal(acct.windows[0].label, '5-hour');
  assert.equal(acct.windows[0].usedPercent, 40);
  for (const c of calls) {
    assert.match(c.url, /^http:\/\/127\.0\.0\.1:40002\//);
    assert.equal(c.headers['X-Codeium-Csrf-Token'], 'tok-live');
  }

  // No running daemon -> resolves to null cleanly
  const none = await antigravity.readAccount({ daemonDirs: [dir], isAlive: () => false, fetchImpl });
  assert.equal(none, null);
});
