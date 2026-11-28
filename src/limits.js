'use strict';

const THRESHOLDS = [95, 80];
// Status-line hooks truncate reset times to whole seconds while live API replies
// include sub-second jitter (~10–500 ms). Treat values within 2 s as one window.
const RESET_JITTER_MS = 2000;

/**
 * Claude Code's limit numbers reach us from whichever session drew its status
 * line last, and an idle session can hold older numbers. Within one window the
 * amount used only goes up, so keep the higher reading until the window resets.
 * When `keepMissing` is true, windows from `prev` absent in `next` (such as
 * model-scoped limits the status line does not carry) are kept alongside `next`.
 */
function mergeWindows(prev, next, { keepMissing = false } = {}) {
  const before = new Map((prev || []).map((w) => [w.key, w]));
  const seen = new Set();
  const merged = next.map((w) => {
    seen.add(w.key);
    const old = before.get(w.key);
    if (!old || old.resetsAt == null || w.resetsAt == null) return w;
    if (w.resetsAt < old.resetsAt - RESET_JITTER_MS) return old;
    if (Math.abs(w.resetsAt - old.resetsAt) <= RESET_JITTER_MS && old.usedPercent > w.usedPercent) {
      return { ...w, usedPercent: old.usedPercent };
    }
    return w;
  });
  if (keepMissing) {
    for (const old of prev || []) {
      if (!seen.has(old.key)) merged.push(old);
    }
  }
  return merged;
}

/** True once a window's reset time has passed: its numbers no longer describe the present. */
const hasReset = (w, now) => w.resetsAt != null && w.resetsAt <= now;

/**
 * Which "you are close to a limit" alerts are due. `seen` is a Set of alert
 * ids already shown; each window alerts once per threshold until it resets.
 */
function dueAlerts(providerName, windows, seen, now) {
  const out = [];
  for (const w of windows || []) {
    if (hasReset(w, now)) continue;
    const hit = THRESHOLDS.find((t) => w.usedPercent >= t);
    if (!hit) continue;
    const id = `${providerName}:${w.key}:${w.resetsAt ?? ''}:${hit}`;
    if (seen.has(id)) continue;
    seen.add(id);
    // Reaching 95 also covers 80, so the lower alert does not follow it.
    for (const t of THRESHOLDS) if (t < hit) seen.add(`${providerName}:${w.key}:${w.resetsAt ?? ''}:${t}`);
    out.push({ id, title: `${providerName}: ${Math.floor(w.usedPercent)}% of the ${w.label.toLowerCase()} limit used`, window: w });
  }
  return out;
}

module.exports = { mergeWindows, hasReset, dueAlerts, THRESHOLDS };
