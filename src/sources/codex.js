'use strict';

// Codex keeps a log of every session under ~/.codex/sessions. Each model call
// in it records the tokens used and the account's limit numbers at that moment.
// Codex can also be asked for the live account numbers through its own
// app server ("codex app-server"), which uses Codex's own sign-in.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0);

function windowLabel(mins) {
  if (mins === 300) return '5-hour';
  if (mins === 7 * 24 * 60) return 'Weekly';
  if (!Number.isFinite(mins) || mins <= 0) return 'Limit';
  if (mins < 24 * 60) return `${Math.round(mins / 60)}-hour`;
  return `${Math.round(mins / 1440)}-day`;
}

/** Codex's limit numbers (from a session log or the app server) -> { plan, windows }. */
function parseLimits(rl) {
  if (!rl || typeof rl !== 'object') return null;
  const windows = [];
  for (const key of ['primary', 'secondary']) {
    const w = rl[key];
    if (!w) continue;
    const used = Number(w.used_percent ?? w.usedPercent);
    if (!Number.isFinite(used)) continue;
    const mins = Number(w.window_minutes ?? w.windowDurationMins);
    const resets = Number(w.resets_at ?? w.resetsAt);
    windows.push({
      key,
      label: windowLabel(mins),
      usedPercent: used,
      resetsAt: Number.isFinite(resets) && resets > 0 ? resets * 1000 : null,
      windowMins: Number.isFinite(mins) && mins > 0 ? mins : null,
    });
  }
  windows.sort((a, b) => (a.windowMins ?? 1e9) - (b.windowMins ?? 1e9));
  const plan = rl.plan_type ?? rl.planType ?? null;
  return { plan: typeof plan === 'string' ? plan : null, windows };
}

/**
 * Reads one session log line. `state` belongs to the file and is updated in
 * place: { model, lastTotal }. Returns { record, limits, at } with whichever
 * parts the line had, or null.
 */
function parseLine(buf, state, id) {
  const isCount = buf.includes('"token_count"');
  if (!isCount && !buf.includes('"turn_context"')) return null;
  let j;
  try {
    j = JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }
  const p = j && j.payload;
  if (!p || typeof p !== 'object') return null;
  if (j.type === 'turn_context') {
    if (typeof p.model === 'string') state.model = p.model;
    return null;
  }
  if (j.type !== 'event_msg' || p.type !== 'token_count') return null;
  const at = Date.parse(j.timestamp);
  if (!Number.isFinite(at)) return null;
  const out = { at };
  if (p.rate_limits) out.limits = parseLimits(p.rate_limits);
  const total = p.info && p.info.total_token_usage && p.info.total_token_usage.total_tokens;
  const last = p.info && p.info.last_token_usage;
  // The same count is sometimes logged twice; the running total only moves on a real call.
  if (last && Number.isFinite(total) && total !== state.lastTotal) {
    state.lastTotal = total;
    const cached = num(last.cached_input_tokens);
    const written = num(last.cache_write_input_tokens);
    const rec = {
      p: 'openai',
      m: state.model || 'unknown',
      t: at,
      i: Math.max(0, num(last.input_tokens) - cached - written),
      cw: written,
      w1: 0,
      cr: cached,
      o: num(last.output_tokens),
    };
    if (rec.i || rec.cw || rec.cr || rec.o) out.record = { id, rec };
  }
  return out.record || out.limits ? out : null;
}

/** Codex's per-day account totals -> [{ dayMs (start of the UTC day), tokens }]. */
function parseDaily(result) {
  const out = [];
  for (const b of (result && result.dailyUsageBuckets) || []) {
    const dayMs = Date.parse(`${b && b.startDate}T00:00:00Z`);
    const tokens = Number(b && b.tokens);
    if (Number.isFinite(dayMs) && Number.isFinite(tokens) && tokens > 0) out.push({ dayMs, tokens });
  }
  return out;
}

/** Where a command-line program lives. Apps opened from Finder do not get the shell's PATH. */
function findProgram(name, env = process.env) {
  const home = os.homedir();
  const dirs = [path.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', ...(env.PATH || '').split(':')];
  for (const d of dirs) {
    if (!d) continue;
    const full = path.join(d, name);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

const findCodex = (env) => findProgram('codex', env);

/**
 * Asks Codex for the account's live limit numbers.
 * Resolves to { plan, windows, resetCredits } or rejects with a short reason.
 */
function readAccount({ bin = findCodex(), timeoutMs = 20000, spawnImpl = spawn } = {}) {
  return new Promise((resolve, reject) => {
    if (!bin) return reject(new Error('Codex is not installed'));
    let child;
    try {
      child = spawnImpl(bin, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] });
    } catch (err) {
      return reject(new Error(`Could not start Codex: ${err.message}`));
    }
    let buf = '';
    let done = false;
    let account = null;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => (account ? finish(null, account) : finish(new Error('Codex did not answer in time'))), timeoutMs);
    const send = (msg) => {
      try {
        child.stdin.write(`${JSON.stringify(msg)}\n`);
      } catch {
        /* the exit handler reports it */
      }
    };
    child.on('error', (err) => finish(new Error(`Could not start Codex: ${err.message}`)));
    child.on('exit', () => (account ? finish(null, account) : finish(new Error('Codex stopped before answering'))));
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) return finish(new Error(msg.error.message || 'Codex refused the connection'));
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/rateLimits/read' });
        } else if (msg.id === 2) {
          if (msg.error) return finish(new Error(msg.error.message || 'Codex could not read the limits'));
          const limits = parseLimits(msg.result && msg.result.rateLimits);
          if (!limits) return finish(new Error('Codex sent no limit numbers'));
          const credits = msg.result.rateLimitResetCredits;
          account = { ...limits, resetCredits: credits && Number.isFinite(credits.availableCount) ? credits.availableCount : null, daily: [] };
          send({ id: 3, method: 'account/usage/read' });
        } else if (msg.id === 3) {
          // Whole-account tokens per UTC day, across every device. Optional: the limits stand without it.
          account.daily = parseDaily(msg.result);
          finish(null, account);
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'token-meter', title: 'Token Meter', version: '0.1.0' } } });
  });
}

module.exports = { parseLine, parseLimits, parseDaily, windowLabel, findProgram, findCodex, readAccount };
