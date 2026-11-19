'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { mergeWindows, dueAlerts } = require('../src/limits');
const { createGrok, parseBilling, toMs } = require('../src/sources/grok');

const win = (usedPercent, resetsAt = 2000, key = 'five_hour') => ({ key, label: '5-hour', usedPercent, resetsAt, windowMins: 300 });

test('an older reading from an idle session does not pull a limit back down', () => {
  assert.equal(mergeWindows([win(40)], [win(31)])[0].usedPercent, 40);
  assert.equal(mergeWindows([win(40)], [win(45)])[0].usedPercent, 45);
  assert.equal(mergeWindows([win(40)], [win(2, 9000)])[0].usedPercent, 2); // a new window started
  assert.equal(mergeWindows([win(2, 9000)], [win(40, 2000)])[0].resetsAt, 9000); // stale window ignored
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
