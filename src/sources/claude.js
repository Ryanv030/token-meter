'use strict';

// Claude Code keeps a transcript of every session under ~/.claude/projects.
// Each model reply in it carries the token counts Anthropic reported.

const { execFile, spawn } = require('child_process');
const os = require('os');
const path = require('path');

const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0);

/** Ensures Finder-launched apps can still find helper binaries referenced via env. */
function withBinPath(env = process.env) {
  const extra = [path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  const current = (env.PATH || '').split(':').filter(Boolean);
  const merged = [...extra.filter((d) => !current.includes(d)), ...current];
  return { ...env, PATH: merged.join(':') };
}

/** One transcript line -> { id, rec } for a model reply, or null for anything else. */
function parseLine(buf) {
  if (!buf.includes('"usage"')) return null;
  let j;
  try {
    j = JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }
  if (!j || j.type !== 'assistant') return null;
  const msg = j.message;
  const u = msg && msg.usage;
  if (!u || !msg.id || typeof msg.model !== 'string' || msg.model.startsWith('<')) return null;
  const t = Date.parse(j.timestamp);
  if (!Number.isFinite(t)) return null;
  const written = num(u.cache_creation_input_tokens);
  const rec = {
    p: 'anthropic',
    // Fast mode is billed at a different rate, so it is kept apart from the standard model.
    m: u.speed === 'fast' ? `${msg.model} (fast)` : msg.model,
    t,
    i: num(u.input_tokens),
    cw: written,
    // Cache writes kept for an hour cost more than the five-minute kind.
    w1: Math.min(written, num(u.cache_creation && u.cache_creation.ephemeral_1h_input_tokens)),
    cr: num(u.cache_read_input_tokens),
    o: num(u.output_tokens),
  };
  if (!rec.i && !rec.cw && !rec.cr && !rec.o) return null;
  return { id: `a:${msg.id}`, rec };
}

const LABELS = { five_hour: '5-hour', seven_day: 'Weekly' };
const MINUTES = { five_hour: 300, seven_day: 7 * 24 * 60 };

/**
 * The limit numbers Claude Code hands its status line, as saved by the hook in
 * ~/.claude/statusline.sh -> a list of windows. Returns [] when there are none.
 */
function parseLimits(snapshot) {
  const rl = snapshot && snapshot.rate_limits;
  if (!rl || typeof rl !== 'object') return [];
  const out = [];
  for (const [key, w] of Object.entries(rl)) {
    if (!w || typeof w !== 'object') continue;
    const used = Number(w.used_percentage);
    if (!Number.isFinite(used)) continue;
    const resets = Number(w.resets_at);
    const pretty = key.replace(/^seven_day_/, 'weekly ').replace(/_/g, ' ');
    out.push({
      key,
      label: LABELS[key] || pretty.charAt(0).toUpperCase() + pretty.slice(1),
      usedPercent: used,
      resetsAt: Number.isFinite(resets) && resets > 0 ? resets * 1000 : null,
      windowMins: MINUTES[key] || (key.startsWith('seven_day') ? MINUTES.seven_day : null),
    });
  }
  const order = (w) => (w.windowMins == null ? 1e9 : w.windowMins);
  return out.sort((a, b) => order(a) - order(b));
}

/** Rounds a reset timestamp to the nearest minute so sub-second API jitter does not shift window IDs. */
function parseResetMs(v) {
  let ms = null;
  if (typeof v === 'string') {
    ms = Date.parse(v);
  } else {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) ms = n < 1e12 ? n * 1000 : n;
  }
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.round(ms / 60000) * 60000;
}

function scopeLabel(part) {
  if (!part) return null;
  if (typeof part === 'string') return part.trim() || null;
  if (typeof part === 'object') return part.display_name || part.displayName || part.name || part.id || null;
  return null;
}

/**
 * Structured `usage_report.rate_limits` returned by `claude -p --output-format stream-json --verbose /usage`
 * -> a list of windows (including model-scoped limits such as Fable).
 */
function parseUsageReport(report) {
  const rl = (report && report.usage_report && report.usage_report.rate_limits) || (report && report.rate_limits) || report;
  if (!rl || !Array.isArray(rl.limits)) return [];
  const out = [];
  for (const item of rl.limits) {
    if (!item || typeof item !== 'object') continue;
    const used = Number(item.percent ?? item.used_percentage ?? item.utilization);
    if (!Number.isFinite(used)) continue;
    const kind = String(item.kind || '').toLowerCase();
    const group = String(item.group || '').toLowerCase();
    let baseKey;
    let baseLabel;
    let windowMins = null;
    if (group === 'five_hour' || group === 'session' || kind.startsWith('five_hour') || kind.startsWith('session') || kind === '5h') {
      baseKey = 'five_hour';
      baseLabel = '5-hour';
      windowMins = MINUTES.five_hour;
    } else if (group === 'weekly' || kind.startsWith('weekly') || kind.startsWith('seven_day')) {
      baseKey = 'seven_day';
      baseLabel = 'Weekly';
      windowMins = MINUTES.seven_day;
    } else {
      baseKey = kind || group || 'limit';
      const pretty = baseKey.replace(/_/g, ' ');
      baseLabel = pretty.charAt(0).toUpperCase() + pretty.slice(1);
    }
    const scope = item.scope && typeof item.scope === 'object' ? item.scope : null;
    const parts = scope ? [scopeLabel(scope.model), scopeLabel(scope.surface)].filter(Boolean) : [];
    const scoped = parts.length > 0;
    const slug = parts.join('_').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    out.push({
      key: scoped && slug ? `${baseKey}_${slug}` : baseKey,
      label: scoped ? `${baseLabel} ${parts.join(' ')}` : baseLabel,
      usedPercent: used,
      resetsAt: parseResetMs(item.resets_at),
      windowMins,
      _scoped: scoped ? 1 : 0,
    });
  }
  const eu = rl.extra_usage;
  if (eu && eu.is_enabled === true) {
    const lim = Number(eu.monthly_limit);
    const usedCredits = Number(eu.used_credits);
    const util = Number(eu.utilization);
    let pct = null;
    if (Number.isFinite(lim) && lim > 0 && Number.isFinite(usedCredits) && usedCredits >= 0) pct = (usedCredits / lim) * 100;
    else if (Number.isFinite(util)) pct = util;
    if (pct != null) {
      out.push({ key: 'extra_usage', label: 'Extra usage', usedPercent: pct, resetsAt: parseResetMs(eu.resets_at), windowMins: null, _scoped: 1 });
    }
  }
  const order = (w) => (w.windowMins == null ? 1e9 : w.windowMins);
  out.sort((a, b) => order(a) - order(b) || a._scoped - b._scoped);
  return out.map(({ _scoped, ...w }) => w);
}

/** Parses NDJSON output from `claude -p --output-format stream-json --verbose /usage`. */
function parseUsageStream(output) {
  let found = null;
  for (const line of String(output || '').split('\n')) {
    if (!line.includes('usage_report')) continue;
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    if (j && j.usage_report && j.usage_report.rate_limits) found = j.usage_report;
  }
  if (!found) return null;
  const windows = parseUsageReport(found);
  return windows.length ? { windows } : null;
}

const USAGE_ARGS = [
  '-p',
  '--no-session-persistence',
  '--strict-mcp-config',
  '--setting-sources',
  '',
  '--tools',
  '',
  '--output-format',
  'stream-json',
  '--verbose',
  '/usage',
];

/**
 * Asks Claude Code for the account's live usage limits via its local `/usage` command.
 * Runs with no hooks, no MCP servers, no tools, and no saved session; never reads sign-in tokens.
 * Resolves to `{ windows }` or rejects with a short reason.
 */
function readAccount({ bin, timeoutMs = 25000, spawnImpl = spawn } = {}) {
  return new Promise((resolve, reject) => {
    if (!bin) return reject(new Error('Claude Code is not installed'));
    let child;
    try {
      child = spawnImpl(bin, USAGE_ARGS, { cwd: os.tmpdir(), stdio: ['ignore', 'pipe', 'pipe'], env: withBinPath() });
    } catch (err) {
      return reject(new Error(`Could not start Claude Code: ${err.message}`));
    }
    let out = '';
    let errText = '';
    let done = false;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
        reject(err);
      } else {
        resolve(value);
      }
    };
    const timer = setTimeout(() => finish(new Error('Claude Code did not answer in time')), timeoutMs);
    child.on('error', (err) => finish(new Error(`Could not start Claude Code: ${err.message}`)));
    child.stdout.on('data', (chunk) => {
      if (out.length < 4 * 1024 * 1024) out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      if (errText.length < 64 * 1024) errText += chunk;
    });
    child.on('close', (code) => {
      const parsed = parseUsageStream(out);
      if (parsed) return finish(null, parsed);
      const detail = errText.trim().split('\n')[0];
      finish(new Error(detail || (code ? `Claude Code exited with code ${code}` : 'Claude Code returned no limit numbers')));
    });
  });
}

// Plans whose public name differs from the id Claude Code reports.
const PLAN_NAMES = { max_20x: 'Ultra' };

/** What `claude auth status` reports -> a plan name such as "Ultra", or null. */
function planLabel(status) {
  if (!status || status.loggedIn === false) return null;
  const raw = [status.planTier, status.subscriptionType].find((v) => typeof v === 'string' && v);
  if (!raw) return null;
  if (PLAN_NAMES[raw]) return PLAN_NAMES[raw];
  return raw
    .split('_')
    .map((word) => (/^\d+x$/i.test(word) ? word.toLowerCase() : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(' ');
}

/**
 * Asks Claude Code which subscription it is signed in with. This reads only
 * what the program prints about the account, never its sign-in token.
 * Resolves to a plan name or null; never rejects.
 */
function readPlan({ bin, execFileImpl = execFile } = {}) {
  return new Promise((resolve) => {
    if (!bin) return resolve(null);
    execFileImpl(bin, ['auth', 'status'], { timeout: 20000, maxBuffer: 1024 * 1024, env: withBinPath() }, (err, stdout) => {
      try {
        resolve(planLabel(JSON.parse(String(stdout))));
      } catch {
        resolve(null);
      }
    });
  });
}

module.exports = { parseLine, parseLimits, parseUsageReport, parseUsageStream, readAccount, planLabel, readPlan };
