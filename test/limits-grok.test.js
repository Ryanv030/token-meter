'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { mergeWindows, dueAlerts } = require('../src/limits');
const { createGrok, parseBilling, parseUsageFile, normalizeModelName, toMs } = require('../src/sources/grok');
const { Scanner } = require('../src/scanner');
const { UsageStore } = require('../src/usage-store');

const win = (usedPercent, resetsAt = 2000, key = 'five_hour') => ({ key, label: '5-hour', usedPercent, resetsAt, windowMins: 300 });

test('an older reading from an idle session does not pull a limit back down', () => {
  assert.equal(mergeWindows([win(40)], [win(31)])[0].usedPercent, 40);
  assert.equal(mergeWindows([win(40)], [win(45)])[0].usedPercent, 45);
  assert.equal(mergeWindows([win(40)], [win(2, 9000)])[0].usedPercent, 2); // a new window started
  assert.equal(mergeWindows([win(2, 9000)], [win(40, 2000)])[0].resetsAt, 9000); // stale window ignored
  // Sub-second reset-time jitter is treated as the same window, not an older one.
  const week = (pct, resetsAt, key = 'seven_day') => ({ key, label: 'Weekly', usedPercent: pct, resetsAt, windowMins: 10080 });
  assert.equal(mergeWindows([week(12, 1796202000000)], [week(66, 1796201999992)])[0].usedPercent, 66);
  // keepMissing preserves scoped windows (like Fable) when a partial status-line update arrives.
  const prev = [week(66, 1796202000000), { key: 'seven_day_fable', label: 'Weekly Fable', usedPercent: 76, resetsAt: 1796202000000, windowMins: 10080 }];
  const merged = mergeWindows(prev, [week(68, 1796202000000)], { keepMissing: true });
  assert.deepEqual(merged.map((w) => [w.key, w.usedPercent]), [
    ['seven_day', 68],
    ['seven_day_fable', 76],
  ]);
});

test('each limit alerts once per threshold, and not after it has reset', () => {
  const seen = new Set();
  assert.equal(dueAlerts('Claude', [win(50)], seen, 1000).length, 0);
  assert.match(dueAlerts('Claude', [win(81.9)], seen, 1000)[0].title, /Claude: 81% of the 5-hour limit used/);
  assert.equal(dueAlerts('Claude', [win(84)], seen, 1000).length, 0);
  assert.equal(dueAlerts('Claude', [win(96)], seen, 1000).length, 1);
  assert.equal(dueAlerts('Claude', [win(99)], seen, 1000).length, 0);
  assert.equal(dueAlerts('Claude', [win(99, 500)], new Set(), 1000).length, 0);
  // Straight to 95: one alert, and the 80 one does not trail behind it.
  const fresh = new Set();
  assert.equal(dueAlerts('Codex', [win(97)], fresh, 1000).length, 1);
  assert.equal(dueAlerts('Codex', [win(97)], fresh, 1000).length, 0);
});

test('Grok usage replies are read in the shapes xAI has used', () => {
  const got = parseBilling({
    subscriptionTier: 'SuperGrok',
    config: {
      creditUsagePercent: 12.4,
      currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-11-16T00:00:00Z', end: '2026-11-23T00:00:00Z' },
      productUsage: [{ product: 'GrokBuild', usagePercent: 1 }, { product: 'GrokChat', usagePercent: 11.4 }, { product: 5 }],
    },
  });
  assert.equal(got.plan, 'SuperGrok');
  assert.deepEqual(got.windows[0], { key: 'credits', label: 'Weekly', usedPercent: 12.4, resetsAt: Date.parse('2026-11-23T00:00:00Z'), windowMins: 10080 });
  assert.deepEqual(got.products, [{ name: 'Grok Build', usedPercent: 1 }, { name: 'Chat', usedPercent: 11.4 }]);

  const older = parseBilling({ config: { used: { val: 250 }, monthlyLimit: { val: 1000 }, billingPeriodEnd: 1795600000 } });
  assert.equal(older.windows[0].usedPercent, 25);
  assert.equal(older.windows[0].label, 'Credits');
  assert.equal(older.windows[0].resetsAt, 1795600000000);
  assert.throws(() => parseBilling({ config: {} }), /not with usage numbers/);
  assert.equal(toMs({ seconds: 10 }), 10000);
  assert.equal(toMs('nonsense'), null);
});

function fakeXai() {
  const calls = [];
  let polls = 0;
  const jwt = (exp) => `h.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.s`;
  const json = (status, body) => ({ status, ok: status < 400, json: async () => body });
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    if (url.endsWith('/.well-known/openid-configuration')) return json(200, { token_endpoint: 'https://auth.x.ai/oauth2/token' });
    if (url.endsWith('/oauth2/device/code')) return json(200, { device_code: 'dev', user_code: 'ABCD-1234', verification_uri: 'https://accounts.x.ai/device', interval: 1 });
    if (url.endsWith('/oauth2/token')) {
      const form = new URLSearchParams(init.body);
      if (form.get('grant_type') === 'refresh_token') return json(200, { access_token: jwt(9e9), refresh_token: 'r2' });
      return ++polls < 2 ? json(400, { error: 'authorization_pending' }) : json(200, { access_token: jwt(1), refresh_token: 'r1' });
    }
    if (url.includes('/billing')) return json(200, { config: { creditUsagePercent: 7, productUsage: [{ product: 'Api', usagePercent: 7 }] } });
    if (url.endsWith('/v1/settings')) return json(200, { subscription_tier_display: 'SuperGrok' });
    return json(404, {});
  };
  return { calls, fetchImpl };
}

test('Grok sign-in waits for approval, keeps the token private, and renews it before reading usage', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-meter-grok-'));
  const { calls, fetchImpl } = fakeXai();
  const grok = createGrok({ dir, fetchImpl, wait: async () => {}, now: () => 5000 });
  assert.equal(grok.signedIn(), false);
  await assert.rejects(grok.fetchUsage(), /Not signed in/);
  let prompt;
  await grok.login((p) => (prompt = p));
  assert.deepEqual(prompt, { url: 'https://accounts.x.ai/device', code: 'ABCD-1234' });
  assert.equal(grok.signedIn(), true);
  assert.equal(fs.statSync(grok.file).mode & 0o777, 0o600);

  // The token from sign-in (expiry 1 s) is already stale at now = 5 s, so it is renewed first.
  const usage = await grok.fetchUsage();
  assert.equal(usage.windows[0].usedPercent, 7);
  assert.equal(usage.plan, 'SuperGrok'); // named by the settings reply, since the usage reply does not say
  assert.deepEqual(usage.products, [{ name: 'API', usedPercent: 7 }]);
  await grok.fetchUsage();
  assert.equal(calls.filter((c) => c.url.endsWith('/v1/settings')).length, 1); // asked once, then remembered
  const billing = calls.find((c) => c.url.includes('/billing'));
  assert.equal(billing.url, 'https://cli-chat-proxy.grok.com/v1/billing?format=credits');
  assert.match(billing.init.headers.Authorization, /^Bearer h\./);
  assert.equal(JSON.parse(fs.readFileSync(grok.file, 'utf8')).refresh_token, 'r2');
  // Tokens went nowhere except xAI's sign-in and usage services.
  for (const c of calls) assert.match(new URL(c.url).hostname, /(^|\.)x\.ai$|^cli-chat-proxy\.grok\.com$/);

  grok.logout();
  assert.equal(grok.signedIn(), false);
});

test('Grok sign-in refuses a token address that is not xAI', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-meter-grok-'));
  const fetchImpl = async () => ({ status: 200, ok: true, json: async () => ({ token_endpoint: 'https://evil.example/token' }) });
  await assert.rejects(createGrok({ dir, fetchImpl }).login(() => {}), /not an xAI address/);
});

test('Grok billing handles proto3 omitted zero usage, root productUsage, snake_case tier, and /v1/billing fallback', async () => {
  // Zero usage at start of period: proto3 omits creditUsagePercent
  const zero = parseBilling({
    subscription_tier: 'SUBSCRIPTION_TIER_SUPERGROK',
    config: {
      currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-11-23T00:00:00Z', end: '2026-11-30T00:00:00Z' },
      isUnifiedBillingUser: false,
    },
  });
  assert.equal(zero.plan, 'SuperGrok');
  assert.equal(zero.windows[0].usedPercent, 0);
  assert.equal(zero.windows[0].label, 'Weekly');

  // Root-level productUsage with `percentage`
  const rootProd = parseBilling({
    config: { currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-11-23T00:00:00Z', end: '2026-11-30T00:00:00Z' } },
    productUsage: [{ product: 'grokbuild', percentage: 14.5 }, { product: 'api', percentage: 2.5 }],
  });
  assert.equal(rootProd.windows[0].usedPercent, 17);
  assert.deepEqual(rootProd.products, [{ name: 'Grok Build', usedPercent: 14.5 }, { name: 'API', usedPercent: 2.5 }]);

  // Monthly limit with omitted zero `used` and history entry
  const hist = parseBilling({
    config: { monthlyLimit: { val: 1000 }, history: [{ includedUsed: { val: 200 } }] },
  });
  assert.equal(hist.windows[0].usedPercent, 20);

  // Fallback from ?format=credits to /v1/billing when ?format=credits lacks usage numbers
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-meter-grok-fb-'));
  fs.writeFileSync(path.join(dir, 'grok-auth.json'), JSON.stringify({ access_token: 'tok', expires_at: Date.now() + 1e9 }));
  const seenUrls = [];
  const fetchImpl = async (url) => {
    seenUrls.push(url);
    if (url.includes('format=credits')) return { status: 200, ok: true, json: async () => ({ config: {} }) };
    if (url.endsWith('/v1/billing')) return { status: 200, ok: true, json: async () => ({ config: { used: { val: 100 }, monthlyLimit: { val: 500 } } }) };
    if (url.endsWith('/v1/settings')) return { status: 200, ok: true, json: async () => ({ settings: { subscription_tier_display: 'SuperGrok' } }) };
    return { status: 404, ok: false, json: async () => ({}) };
  };
  const usage = await createGrok({ dir, fetchImpl }).fetchUsage();
  assert.equal(usage.windows[0].usedPercent, 20);
  assert.equal(usage.plan, 'SuperGrok');
  assert.ok(seenUrls.some((u) => u.endsWith('/v1/billing')));
});

test('Grok CLI session usage.json files are parsed and scanned into UsageStore', async () => {
  assert.equal(normalizeModelName('grok-4.7-build'), 'grok-4.7');
  assert.equal(normalizeModelName('grok-build-0.1'), 'grok-build-0.1');

  const raw = JSON.stringify({
    sessionId: 'sess-1',
    updatedAt: '2026-11-25T20:46:12Z',
    turns: [
      {
        turnNumber: 1,
        endedAt: '2026-11-25T20:46:12Z',
        modelUsage: {
          'grok-4.7-build': { inputTokens: 79444, outputTokens: 2218, cachedReadTokens: 27520, cacheCreationTokens: 0 },
        },
      },
    ],
  });
  const parsed = parseUsageFile(raw);
  assert.equal(parsed.sessionId, 'sess-1');
  assert.deepEqual(parsed.records[0], {
    id: 'x:sess-1:1:grok-4.7',
    rec: { p: 'grok', m: 'grok-4.7', t: Date.parse('2026-11-25T20:46:12Z'), i: 51924, cw: 0, w1: 0, cr: 27520, o: 2218 },
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-meter-grok-scan-'));
  const sessDir = path.join(dir, 'proj', 'sess-1');
  fs.mkdirSync(sessDir, { recursive: true });
  const file = path.join(sessDir, 'usage.json');
  fs.writeFileSync(file, raw);
  const scanner = new Scanner({
    store: new UsageStore(),
    claudeDir: path.join(dir, 'none-c'),
    codexDir: path.join(dir, 'none-o'),
    grokDir: dir,
    now: () => Date.parse('2026-11-28T18:00:00Z'),
  });
  assert.equal(await scanner.scan(), true);
  assert.equal(scanner.store.records.size, 1);
  assert.equal(scanner.store.rows()[0][0], 'grok');
  assert.equal(scanner.store.rows()[0][1], 'grok-4.7');
});
