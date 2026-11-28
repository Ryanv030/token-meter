'use strict';

// Antigravity keeps plaintext JSONL transcripts of every session under
// <appDataDir>/brain/<conversation-id>/.system_generated/logs/transcript.jsonl
// (both in ~/.gemini/antigravity* and in T3 Code's Antigravity ACP folder).
// Each PLANNER_RESPONSE line records the model and token counts for one call.
//
// When the Antigravity daemon is running, it also writes a loopback discovery
// file in ~/.gemini/antigravity/daemon/ so local tools can ask it for the
// account's subscription plan and remaining quota windows.

const fs = require('fs');
const os = require('os');
const path = require('path');

const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
const clampPct = (v) => Math.max(0, Math.min(100, v));

/** Default folders where Antigravity stores session transcripts on macOS. */
function defaultDirs(home = os.homedir()) {
  return [
    path.join(home, '.gemini', 'antigravity', 'brain'),
    path.join(home, '.gemini', 'antigravity-ide', 'brain'),
    path.join(home, '.gemini', 'antigravity-cli', 'brain'),
    path.join(home, '.t3', 'userdata', 'providers', 'antigravity'),
  ];
}

/** Default folders where a running Antigravity daemon writes its loopback discovery file. */
function defaultDaemonDirs(home = os.homedir()) {
  return [
    path.join(home, '.gemini', 'antigravity', 'daemon'),
    path.join(home, '.gemini', 'antigravity-ide', 'daemon'),
    path.join(home, '.gemini', 'antigravity-cli', 'daemon'),
  ];
}

/** Extracts the conversation id from .../brain/<id>/.system_generated/logs/transcript.jsonl. */
function conversationId(file) {
  const parts = path.dirname(file).split(path.sep).filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i] === 'logs' || parts[i] === '.system_generated') continue;
    return parts[i];
  }
  return path.basename(file);
}

/**
 * Strips Antigravity's reasoning-effort suffixes ("gemini-4-neon-high" ->
 * "gemini-4-neon") so turns group by model and match the API price list.
 */
function normalizeModelName(name) {
  return String(name)
    .trim()
    .replace(/^models\//i, '')
    .replace(/(?:-(?:minimal|low|medium|high|thinking))+$/i, '');
}

/** One transcript line -> { id, rec } for a model reply, or null for anything else. */
function parseLine(buf, convId, offset = 0) {
  if (!buf.includes('"PLANNER_RESPONSE"')) return null;
  let j;
  try {
    j = JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }
  if (!j || j.type !== 'PLANNER_RESPONSE') return null;
  if (typeof j.model !== 'string' || !j.model || j.model.startsWith('<')) return null;
  const t = Date.parse(j.created_at);
  if (!Number.isFinite(t)) return null;
  const model = normalizeModelName(j.model);
  if (!model) return null;
  const rec = {
    p: 'antigravity',
    m: model,
    t,
    i: num(j.input_tokens),
    cw: num(j.cache_write_tokens),
    w1: 0,
    cr: num(j.cache_read_tokens),
    o: num(j.output_tokens),
  };
  if (!rec.i && !rec.cw && !rec.cr && !rec.o) return null;
  const step = Number.isFinite(j.step_index) ? j.step_index : offset;
  return { id: `g:${convId}:${step}`, rec };
}

function windowMinsFrom(win, label) {
  const text = `${win || ''} ${label || ''}`.toLowerCase();
  if (/\bweekly\b|\b7\s*-?\s*d(ay)?s?\b/.test(text)) return 7 * 24 * 60;
  const hours = text.match(/\b(\d+)\s*-?\s*h(?:our)?s?\b/);
  if (hours) return Number(hours[1]) * 60;
  const days = text.match(/\b(\d+)\s*-?\s*d(?:ay)?s?\b/);
  if (days) return Number(days[1]) * 24 * 60;
  return null;
}

function shortGroup(name) {
  if (!name) return '';
  if (/gemini/i.test(name)) return 'Gemini';
  if (/claude|gpt|3p/i.test(name)) return 'Claude/GPT';
  return name.replace(/\s+models?$/i, '').trim();
}

function shortWindow(mins, displayName) {
  if (mins === 300) return '5-hour';
  if (mins === 7 * 24 * 60) return 'Weekly';
  if (displayName) return displayName.replace(/\s+limit$/i, '').trim();
  if (mins && mins < 24 * 60) return `${Math.round(mins / 60)}-hour`;
  if (mins) return `${Math.round(mins / 1440)}-day`;
  return 'Quota';
}

function parseResetMs(value) {
  if (value == null) return null;
  if (typeof value === 'number') return value > 0 ? (value < 1e11 ? value * 1000 : value) : null;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/** RetrieveUserQuotaSummary reply -> list of limit windows. */
function parseQuotaSummary(body) {
  const groups = (body && body.response && Array.isArray(body.response.groups) ? body.response.groups : body && Array.isArray(body.groups) ? body.groups : []) || [];
  const multi = groups.length > 1;
  const out = [];
  for (const g of groups) {
    if (!g || !Array.isArray(g.buckets)) continue;
    const prefix = multi ? shortGroup(g.displayName || g.id) : '';
    for (const b of g.buckets) {
      if (!b || typeof b !== 'object') continue;
      const rem = Number(b.remainingFraction ?? b.remaining_fraction);
      if (!Number.isFinite(rem)) continue;
      const mins = windowMinsFrom(b.window, b.displayName);
      const base = shortWindow(mins, b.displayName);
      const label = prefix ? `${prefix} ${base.toLowerCase()}` : base;
      out.push({
        key: String(b.bucketId || b.bucket_id || `${g.id || 'g'}_${b.window || base}`).toLowerCase(),
        label,
        usedPercent: clampPct((1 - rem) * 100),
        resetsAt: parseResetMs(b.resetTime ?? b.reset_time),
        windowMins: mins,
      });
    }
  }
  const rank = (w) => (/^gemini\b/i.test(w.label) ? 0 : 1);
  return out.sort((a, b) => rank(a) - rank(b) || (a.windowMins ?? 1e9) - (b.windowMins ?? 1e9) || a.label.localeCompare(b.label));
}

function modelPool(cfg) {
  const label = String((cfg && cfg.label) || '');
  const id = String((cfg && cfg.modelOrAlias && (cfg.modelOrAlias.model || cfg.modelOrAlias.alias)) || '');
  const text = `${label} ${id}`.toLowerCase();
  if (text.includes('flash')) return { key: 'gemini_flash', label: 'Gemini Flash' };
  if (text.includes('gemini')) return { key: 'gemini', label: 'Gemini' };
  if (text.includes('claude') || text.includes('gpt')) return { key: 'third_party', label: 'Claude/GPT' };
  const clean = label.replace(/\s*\([^)]*\)\s*$/, '').trim() || id || 'Quota';
  return { key: clean.toLowerCase().replace(/[^a-z0-9]+/g, '_'), label: clean };
}

/** GetUserStatus reply -> { plan, windows }. */
function parseUserStatus(body) {
  const st = (body && body.userStatus) || body;
  if (!st || typeof st !== 'object') return { plan: null, windows: [] };
  const plan =
    (st.userTier && typeof st.userTier.name === 'string' && st.userTier.name) ||
    (st.planStatus && st.planStatus.planInfo && typeof st.planStatus.planInfo.planName === 'string' && st.planStatus.planInfo.planName) ||
    (st.planStatus && typeof st.planStatus.planName === 'string' && st.planStatus.planName) ||
    (typeof st.planName === 'string' && st.planName) ||
    null;

  const configs = (st.cascadeModelConfigData && Array.isArray(st.cascadeModelConfigData.clientModelConfigs) ? st.cascadeModelConfigData.clientModelConfigs : []) || [];
  const pools = new Map();
  for (const cfg of configs) {
    const q = cfg && cfg.quotaInfo;
    if (!q || typeof q !== 'object') continue;
    const rem = Number(q.remainingFraction ?? q.remaining_fraction);
    if (!Number.isFinite(rem)) continue;
    const used = clampPct((1 - rem) * 100);
    const resetsAt = parseResetMs(q.resetTime ?? q.reset_time);
    const pool = modelPool(cfg);
    const prev = pools.get(pool.key);
    if (!prev || used > prev.usedPercent) {
      pools.set(pool.key, { key: pool.key, label: pool.label, usedPercent: used, resetsAt, windowMins: null });
    } else if (resetsAt && (!prev.resetsAt || resetsAt < prev.resetsAt)) {
      prev.resetsAt = resetsAt;
    }
  }
  return { plan: plan ? plan.trim() : null, windows: [...pools.values()] };
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

/** Reads active Antigravity loopback daemon discovery files, newest first. */
function discoverDaemons({ daemonDirs = defaultDaemonDirs(), isAlive = pidAlive } = {}) {
  const found = [];
  const seen = new Set();
  for (const dir of daemonDirs) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.json')) continue;
      const full = path.join(dir, e.name);
      if (seen.has(full)) continue;
      seen.add(full);
      try {
        const st = fs.statSync(full);
        const data = JSON.parse(fs.readFileSync(full, 'utf8'));
        const httpPort = Number(data && (data.httpPort ?? data.http_port));
        const pid = Number(data && data.pid);
        const csrfToken = String((data && (data.csrfToken ?? data.csrf_token)) || '');
        if (!Number.isInteger(httpPort) || httpPort <= 0 || httpPort > 65535) continue;
        if (Number.isInteger(pid) && pid > 0 && !isAlive(pid)) continue;
        found.push({ file: full, pid: Number.isInteger(pid) ? pid : null, httpPort, csrfToken, mtimeMs: st.mtimeMs });
      } catch {
        /* ignore unreadable or partial discovery files */
      }
    }
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

async function callLocalRpc(daemon, method, { fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  const headers = { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1' };
  if (daemon.csrfToken) {
    headers['X-Codeium-Csrf-Token'] = daemon.csrfToken;
    headers['x-antigravity-csrf-token'] = daemon.csrfToken;
  }
  const res = await fetchImpl(`http://127.0.0.1:${daemon.httpPort}/exa.language_server_pb.LanguageServerService/${method}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' } }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Asks a running local Antigravity daemon for the account's subscription plan
 * and current quota windows. Resolves to null if Antigravity is not running,
 * or { plan, windows } when available.
 */
async function readAccount({ daemonDirs = defaultDaemonDirs(), fetchImpl = fetch, isAlive = pidAlive, timeoutMs = 8000 } = {}) {
  const daemons = discoverDaemons({ daemonDirs, isAlive });
  if (!daemons.length) return null;
  for (const daemon of daemons) {
    const [statusBody, summaryBody] = await Promise.all([
      callLocalRpc(daemon, 'GetUserStatus', { fetchImpl, timeoutMs }).catch(() => null),
      callLocalRpc(daemon, 'RetrieveUserQuotaSummary', { fetchImpl, timeoutMs }).catch(() => null),
    ]);
    const status = parseUserStatus(statusBody);
    const summaryWindows = parseQuotaSummary(summaryBody);
    const windows = summaryWindows.length ? summaryWindows : status.windows;
    if (windows.length || status.plan) return { plan: status.plan, windows };
  }
  throw new Error('Antigravity did not answer with limit numbers');
}

module.exports = {
  defaultDirs,
  defaultDaemonDirs,
  conversationId,
  normalizeModelName,
  parseLine,
  parseQuotaSummary,
  parseUserStatus,
  discoverDaemons,
  readAccount,
};
