'use strict';

// Claude Code keeps a transcript of every session under ~/.claude/projects.
// Each model reply in it carries the token counts Anthropic reported.

const { execFile } = require('child_process');

const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0);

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
    execFileImpl(bin, ['auth', 'status'], { timeout: 20000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      try {
        resolve(planLabel(JSON.parse(String(stdout))));
      } catch {
        resolve(null);
      }
    });
  });
}

module.exports = { parseLine, parseLimits, planLabel, readPlan };
