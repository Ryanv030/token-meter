'use strict';

// Grok has no local usage log, so this signs in to the xAI subscription the
// same way xAI's own Grok CLI does (a code you approve in the browser) and
// reads the account's usage from the service the CLI uses. That usage service
// is not a published API: xAI can change it without notice.
//
// The sign-in belongs to this app alone and is kept in the app's data folder,
// readable only by you. Tokens are only ever sent to xAI.

const fs = require('fs');
const path = require('path');

const ISSUER = 'https://auth.x.ai';
const CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828'; // the public id of xAI's Grok CLI
const SCOPE = 'openid profile email offline_access grok-cli:access api:access';
const USAGE_URL = 'https://cli-chat-proxy.grok.com/v1/billing?format=credits';
const FALLBACK_USAGE_URL = 'https://cli-chat-proxy.grok.com/v1/billing';
const SETTINGS_URL = 'https://cli-chat-proxy.grok.com/v1/settings';
const CLIENT_VERSION = '1.0.92';
const PLAN_TTL_MS = 6 * 3600 * 1000;
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const REFRESH_EARLY_MS = 10 * 60 * 1000;

const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0);

class GrokError extends Error {
  constructor(message, { needsLogin = false } = {}) {
    super(message);
    this.name = 'GrokError';
    this.needsLogin = needsLogin;
  }
}

function trustedAuthUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new GrokError('Grok sign-in: xAI sent an address that is not valid');
  }
  if (u.protocol !== 'https:' || !(u.hostname === 'x.ai' || u.hostname.endsWith('.x.ai'))) {
    throw new GrokError(`Grok sign-in: refusing to use "${u.origin}" (not an xAI address)`);
  }
  return url;
}

function jwtExpiryMs(token) {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

/** A time in any of the forms a billing reply might use -> ms, or null. */
function toMs(v) {
  if (v == null) return null;
  if (typeof v === 'object') return toMs(v.seconds ?? v.val ?? null);
  if (typeof v === 'number' || /^\d+(\.\d+)?$/.test(String(v))) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return null;
    return n < 1e11 ? n * 1000 : n;
  }
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

const cents = (v) => {
  const n = Number(v && typeof v === 'object' ? v.val : v);
  return Number.isFinite(n) ? n : null;
};

const PRODUCTS = {
  api: 'API',
  grokbuild: 'Grok Build',
  grokchat: 'Chat',
  grokimagine: 'Imagine',
  grokappbuilder: 'App Builder',
};

const TIER_NAMES = {
  supergrok: 'SuperGrok',
  supergrokheavy: 'SuperGrok Heavy',
  heavy: 'SuperGrok Heavy',
  pro: 'Pro',
  free: 'Free',
};

function formatPlan(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const stripped = trimmed.replace(/^SUBSCRIPTION_TIER_/i, '');
  const key = stripped.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (TIER_NAMES[key]) return TIER_NAMES[key];
  if (trimmed === stripped) return trimmed;
  return stripped
    .toLowerCase()
    .split('_')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function pctNum(v) {
  if (v == null || v === '') return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

/** The usage reply -> { plan, windows, products }. Throws if it holds no usage number. */
function parseBilling(body) {
  const cfg = (body && (body.config || body.billingConfig || body.billing_config)) || {};
  const rawProducts = Array.isArray(cfg.productUsage)
    ? cfg.productUsage
    : Array.isArray(cfg.product_usage)
      ? cfg.product_usage
      : Array.isArray(body && body.productUsage)
        ? body.productUsage
        : Array.isArray(body && body.product_usage)
          ? body.product_usage
          : [];
  const products = [];
  for (const p of rawProducts) {
    const pct = pctNum(p && (p.usagePercent ?? p.percentage ?? p.usage_percent));
    if (!p || typeof p.product !== 'string' || !Number.isFinite(pct)) continue;
    const key = p.product.toLowerCase().replace(/[^a-z0-9]/g, '');
    products.push({ name: PRODUCTS[key] || p.product, usedPercent: Math.max(0, Math.min(100, pct)) });
  }

  const period = cfg.currentPeriod || cfg.current_period || {};
  const start = toMs(period.start) ?? toMs(cfg.billingPeriodStart) ?? toMs(cfg.billing_period_start);
  const end = toMs(period.end) ?? toMs(cfg.billingPeriodEnd) ?? toMs(cfg.billing_period_end);

  let used = pctNum(cfg.creditUsagePercent ?? cfg.credit_usage_percent ?? (body && (body.creditUsagePercent ?? body.credit_usage_percent)));
  if (!Number.isFinite(used)) {
    const limit = cents(cfg.monthlyLimit ?? cfg.monthly_limit);
    let spent = cents(cfg.used);
    if (spent == null && Array.isArray(cfg.history) && cfg.history.length) {
      const latest = cfg.history[cfg.history.length - 1];
      spent = cents(latest && (latest.includedUsed ?? latest.included_used ?? latest.totalUsed ?? latest.total_used));
    }
    if (limit && limit > 0) used = ((spent ?? 0) / limit) * 100;
  }
  if (!Number.isFinite(used) && products.length) {
    used = products.reduce((sum, p) => sum + p.usedPercent, 0);
  }
  // Proto3 JSON omits zero-valued numeric fields (e.g. creditUsagePercent: 0 at the start of a period).
  const hasBillingShape = Boolean(
    start ||
      end ||
      period.type ||
      cfg.isUnifiedBillingUser !== undefined ||
      cfg.is_unified_billing_user !== undefined ||
      cfg.onDemandCap !== undefined ||
      cfg.on_demand_cap !== undefined ||
      cfg.prepaidBalance !== undefined ||
      cfg.prepaid_balance !== undefined ||
      (Array.isArray(cfg.history) && cfg.history.length),
  );
  if (!Number.isFinite(used) && hasBillingShape) used = 0;

  if (!Number.isFinite(used)) throw new GrokError('xAI answered, but not with usage numbers this app understands');

  const type = String(period.type || '');
  const label = /WEEKLY/i.test(type) ? 'Weekly' : /MONTHLY/i.test(type) ? 'Monthly' : 'Credits';
  const plan = formatPlan(
    (body && (body.subscriptionTier || body.subscription_tier_display || body.subscription_tier)) ||
      cfg.subscriptionTier ||
      cfg.subscription_tier ||
      null,
  );
  return {
    plan,
    windows: [
      {
        key: 'credits',
        label,
        usedPercent: Math.max(0, Math.min(100, used)),
        resetsAt: end,
        windowMins: start && end && end > start ? Math.round((end - start) / 60000) : null,
      },
    ],
    products,
  };
}

/** Strips Grok Build's trailing "-build" routing suffix ("grok-4.7-build" -> "grok-4.7"). */
function normalizeModelName(name) {
  return String(name).trim().replace(/-build$/i, '');
}

/**
 * Parses one Grok CLI session usage.json file into usage records.
 * Returns { sessionId, records: [{ id, rec }] } or null.
 */
function parseUsageFile(text, fallbackId = '') {
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (!j || typeof j !== 'object') return null;
  const sessionId = typeof j.sessionId === 'string' && j.sessionId ? j.sessionId : fallbackId;
  if (!sessionId) return null;
  const turns = Array.isArray(j.turns) && j.turns.length ? j.turns : j.session ? [{ turnNumber: 1, endedAt: j.updatedAt, ...j.session }] : [];
  const records = [];
  for (let idx = 0; idx < turns.length; idx++) {
    const turn = turns[idx];
    if (!turn || typeof turn !== 'object') continue;
    const t = Date.parse(turn.endedAt || j.updatedAt);
    if (!Number.isFinite(t)) continue;
    const turnNo = Number.isFinite(turn.turnNumber) ? turn.turnNumber : idx + 1;
    const byModel = turn.modelUsage && typeof turn.modelUsage === 'object' ? Object.entries(turn.modelUsage) : [];
    const entries = byModel.length ? byModel : turn.primaryModelId ? [[turn.primaryModelId, turn]] : [];
    for (const [rawModel, u] of entries) {
      if (!rawModel || !u || typeof u !== 'object') continue;
      const m = normalizeModelName(rawModel);
      if (!m) continue;
      const cr = num(u.cachedReadTokens);
      const cw = num(u.cacheCreationTokens);
      const i = Math.max(0, num(u.inputTokens) - cr - cw);
      const o = num(u.outputTokens);
      if (!i && !cw && !cr && !o) continue;
      records.push({
        id: `x:${sessionId}:${turnNo}:${m}`,
        rec: { p: 'grok', m, t, i, cw, w1: 0, cr, o },
      });
    }
  }
  return { sessionId, records };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createGrok({ dir, fetchImpl = fetch, now = () => Date.now(), wait = sleep, issuer = ISSUER, usageUrl = USAGE_URL, settingsUrl = SETTINGS_URL, trust = trustedAuthUrl }) {
  const file = path.join(dir, 'grok-auth.json');
  let refreshing = null;
  let loginRun = 0;
  let plan = null; // { name, at }: the usage reply does not name the plan, the settings one does

  const apiHeaders = (token) => ({
    Authorization: `Bearer ${token}`,
    'x-xai-token-auth': 'xai-grok-cli',
    'x-grok-client-version': CLIENT_VERSION,
    'x-grok-client-identifier': 'grok-shell',
    'User-Agent': 'xai-grok-cli',
    Accept: 'application/json',
  });

  /** The plan name ("SuperGrok"), asked for now and then. Null if xAI does not say. */
  async function planName(token) {
    if (plan && now() - plan.at < PLAN_TTL_MS) return plan.name;
    try {
      const res = await fetchImpl(settingsUrl, { headers: apiHeaders(token), signal: AbortSignal.timeout(15000) });
      const doc = res.ok ? await res.json() : null;
      const raw =
        (doc && (doc.subscription_tier_display || doc.subscription_tier || (doc.settings && (doc.settings.subscription_tier_display || doc.settings.subscription_tier)))) ||
        null;
      const name = formatPlan(raw);
      if (name) plan = { name, at: now() };
    } catch {
      /* the plan name is a nicety; usage still shows without it */
    }
    return plan ? plan.name : null;
  }

  const read = () => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
  };

  function write(state) {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
    fs.chmodSync(file, 0o600);
  }

  async function postForm(url, params) {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(30000),
    });
    let body = {};
    try {
      body = await res.json();
    } catch {
      /* an error page instead of JSON */
    }
    return { status: res.status, ok: res.ok, body };
  }

  async function tokenEndpoint() {
    const res = await fetchImpl(`${issuer}/.well-known/openid-configuration`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new GrokError(`Grok sign-in: could not reach xAI (HTTP ${res.status})`);
    const doc = await res.json();
    if (!doc.token_endpoint) throw new GrokError('Grok sign-in: xAI did not say where to get a token');
    return trust(doc.token_endpoint);
  }

  function stateFrom(payload, endpoint, previous = {}) {
    const access = payload.access_token;
    return {
      access_token: access,
      refresh_token: payload.refresh_token || previous.refresh_token || '', // xAI swaps the refresh token on each use
      expires_at: jwtExpiryMs(access) ?? now() + (Number(payload.expires_in) || 3600) * 1000,
      token_endpoint: endpoint,
    };
  }

  /** Starts a sign-in. onPrompt gets { url, code } to show; resolves once it is approved in the browser. */
  async function login(onPrompt) {
    const run = ++loginRun;
    const endpoint = await tokenEndpoint();
    const start = await postForm(trust(`${issuer}/oauth2/device/code`), { client_id: CLIENT_ID, scope: SCOPE });
    if (!start.ok || !start.body.device_code) throw new GrokError(`Grok sign-in could not start (HTTP ${start.status} ${start.body.error || ''})`.trim());
    const url = start.body.verification_uri_complete || start.body.verification_uri;
    onPrompt({ url, code: start.body.user_code });
    let interval = (Number(start.body.interval) > 0 ? Number(start.body.interval) : 5) * 1000;
    const deadline = now() + Math.max(60, Number(start.body.expires_in) || 900) * 1000;
    while (now() < deadline) {
      await wait(interval);
      if (run !== loginRun) throw new GrokError('Sign-in was cancelled');
      const poll = await postForm(endpoint, { grant_type: DEVICE_GRANT, client_id: CLIENT_ID, device_code: start.body.device_code });
      if (poll.ok && poll.body.access_token) {
        write(stateFrom(poll.body, endpoint));
        return;
      }
      const err = poll.body.error;
      if (err === 'authorization_pending') continue;
      if (err === 'slow_down') interval += 5000;
      else if (err === 'access_denied') throw new GrokError('Grok sign-in was declined in the browser');
      else if (err === 'expired_token') break;
      else throw new GrokError(`Grok sign-in failed (HTTP ${poll.status} ${err || ''})`.trim());
    }
    throw new GrokError('Grok sign-in ran out of time before it was approved');
  }

  const cancelLogin = () => {
    loginRun++;
  };

  async function refresh(state) {
    if (!state.refresh_token) throw new GrokError('Grok sign-in has expired', { needsLogin: true });
    const endpoint = trust(state.token_endpoint || (await tokenEndpoint()));
    const res = await postForm(endpoint, { grant_type: 'refresh_token', client_id: CLIENT_ID, refresh_token: state.refresh_token });
    if (res.ok && res.body.access_token) {
      const next = stateFrom(res.body, endpoint, state);
      write(next);
      return next;
    }
    const dead = res.status >= 400 && res.status < 500;
    throw new GrokError(dead ? 'Grok sign-in is no longer valid' : `Grok sign-in could not be renewed right now (HTTP ${res.status})`, { needsLogin: dead });
  }

  async function accessToken(force = false) {
    const state = read();
    if (!state || !state.access_token) throw new GrokError('Not signed in to Grok', { needsLogin: true });
    if (!force && now() < Number(state.expires_at || 0) - REFRESH_EARLY_MS) return state.access_token;
    refreshing ??= refresh(state).finally(() => {
      refreshing = null;
    });
    return (await refreshing).access_token;
  }

  async function fetchBillingUrl(url, token) {
    const res = await fetchImpl(url, { headers: apiHeaders(token), signal: AbortSignal.timeout(20000) });
    if (res.status === 401) return { retry: true, status: 401 };
    if (res.status === 403) throw new GrokError(`xAI refused to show usage for this account (HTTP ${res.status})`, { needsLogin: false });
    if (!res.ok) throw new GrokError(`xAI's usage service answered HTTP ${res.status}`);
    try {
      return { body: await res.json() };
    } catch {
      throw new GrokError('xAI answered, but not with usage numbers this app understands');
    }
  }

  async function fetchUsage() {
    for (const force of [false, true]) {
      const token = await accessToken(force);
      const first = await fetchBillingUrl(usageUrl, token);
      if (first.retry) {
        if (!force) continue;
        throw new GrokError('xAI refused to show usage for this account (HTTP 401)', { needsLogin: true });
      }
      let usage;
      try {
        usage = parseBilling(first.body);
      } catch (err) {
        if (usageUrl !== FALLBACK_USAGE_URL && usageUrl.includes('format=credits')) {
          const fallback = await fetchBillingUrl(FALLBACK_USAGE_URL, token).catch(() => null);
          if (fallback && fallback.body) usage = parseBilling(fallback.body);
        }
        if (!usage) throw err;
      }
      if (!usage.plan) usage.plan = await planName(token);
      return usage;
    }
    throw new GrokError('Grok sign-in is no longer valid', { needsLogin: true });
  }

  const signedIn = () => Boolean(read()?.access_token);

  function logout() {
    cancelLogin();
    plan = null;
    fs.rmSync(file, { force: true });
  }

  return { login, cancelLogin, fetchUsage, signedIn, logout, file };
}

module.exports = { createGrok, parseBilling, parseUsageFile, normalizeModelName, toMs, GrokError };
