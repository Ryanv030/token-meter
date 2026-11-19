'use strict';

const THRESHOLDS = [95, 80];

/**
 * Claude Code's limit numbers reach us from whichever session drew its status
 * line last, and an idle session can hold older numbers. Within one window the
 * amount used only goes up, so keep the higher reading until the window resets.
 */
function mergeWindows(prev, next) {
  const before = new Map((prev || []).map((w) => [w.key, w]));
  return next.map((w) => {
    const old = before.get(w.key);
    if (!old || old.resetsAt == null || w.resetsAt == null) return w;
    if (w.resetsAt < old.resetsAt) return old;
    if (w.resetsAt === old.resetsAt && old.usedPercent > w.usedPercent) return { ...w, usedPercent: old.usedPercent };
    return w;
  });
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
