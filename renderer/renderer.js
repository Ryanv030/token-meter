'use strict';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const PROVIDERS = ['anthropic', 'openai', 'antigravity', 'grok'];

let state = null;
let view = pref('view', 'limits'); // 'cost' | 'tokens' | 'limits'
let range = pref('range', '24h'); // '24h' | '7d' | '30d'
let count = pref('count', 'all'); // 'all' | 'fresh'
let breakdownMode = pref('breakdown', 'model'); // 'model' | 'time'
let providerFilter = pref('provider', 'all'); // 'all' | provider id

function pref(key, fallback) {
  try {
    return localStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
}
function savePref(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* not remembered, still works */
  }
}

// ---------------------------------------------------------------- DOM & SVG helpers

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style') Object.assign(el.style, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

function s(tag, attrs, text) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v != null) el.setAttribute(k, v);
  if (text != null) el.textContent = text;
  return el;
}

/** Crisp inline monochrome brand icons for each provider (zero external assets). */
function providerIcon(id, size = 15) {
  const svg = s('svg', { viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': 'true' });
  if (id === 'anthropic') {
    // Claude starburst
    for (let i = 0; i < 6; i++) {
      const a = (i * Math.PI) / 6;
      const x1 = (8 + Math.cos(a) * 6.2).toFixed(2);
      const y1 = (8 + Math.sin(a) * 6.2).toFixed(2);
      const x2 = (8 - Math.cos(a) * 6.2).toFixed(2);
      const y2 = (8 - Math.sin(a) * 6.2).toFixed(2);
      svg.append(s('line', { x1, y1, x2, y2, stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round' }));
    }
  } else if (id === 'openai') {
    // OpenAI hexagonal knot
    svg.append(
      s('path', {
        d: 'M8 2.1a3.2 3.2 0 0 1 2.9 1.85 3.2 3.2 0 0 1 2.5 4.45 3.2 3.2 0 0 1-1.9 4.55 3.2 3.2 0 0 1-5.1.8A3.2 3.2 0 0 1 2.6 10a3.2 3.2 0 0 1 1.9-4.55A3.2 3.2 0 0 1 8 2.1Z',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.35',
        'stroke-linejoin': 'round',
      }),
      s('circle', { cx: 8, cy: 8, r: 2.1, fill: 'none', stroke: 'currentColor', 'stroke-width': '1.25' }),
    );
  } else if (id === 'antigravity') {
    // Antigravity chevron / arch
    svg.append(
      s('path', {
        d: 'M3.1 13.1 7.15 3.35a.92.92 0 0 1 1.7 0l4.05 9.75c.22.52-.28 1.02-.78.75L9.1 12.1a2.3 2.3 0 0 0-2.2 0l-3.02 1.75c-.5.27-1-.23-.78-.75Z',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.5',
        'stroke-linejoin': 'round',
      }),
    );
  } else {
    // Grok slash-circle
    svg.append(
      s('circle', { cx: 8, cy: 8, r: 5.4, fill: 'none', stroke: 'currentColor', 'stroke-width': '1.45' }),
      s('line', { x1: 4.1, y1: 11.9, x2: 12.8, y2: 3.2, stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round' }),
    );
  }
  return h('span', { class: `prov-ico ${id}` }, svg);
}

function smallClockIcon() {
  const svg = s('svg', { viewBox: '0 0 14 14', width: 12, height: 12, fill: 'none', stroke: 'currentColor', 'stroke-width': '1.4', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
  svg.append(s('path', { d: 'M11.6 7a4.6 4.6 0 1 1-1.2-3.1' }), s('path', { d: 'M11.6 2.6v2.2H9.4' }));
  return svg;
}

function paceIcon(ahead) {
  const svg = s('svg', { viewBox: '0 0 14 14', width: 13, height: 13, fill: 'none', stroke: 'currentColor', 'stroke-width': '1.4', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
  if (ahead) {
    svg.append(s('path', { d: 'M2.2 9.8 5.6 6.4l2.1 2.1 4.1-4.3' }), s('path', { d: 'M8.8 4.2h3v3' }));
  } else {
    svg.append(s('path', { d: 'M2.2 4.4 5.6 7.8l2.1-2.1 4.1 4.1' }), s('path', { d: 'M8.8 9.8h3v-3' }));
  }
  return svg;
}

// ---------------------------------------------------------------- formatting

function tokens(n) {
  if (!Number.isFinite(n)) return '–';
  const abs = Math.abs(n);
  if (abs < 1000) return String(Math.round(n));
  const units = [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
  for (const [size, unit] of units) {
    if (abs >= size) {
      const v = n / size;
      return `${v >= 100 ? Math.round(v) : v >= 10 ? v.toFixed(1) : v.toFixed(2)}${unit}`.replace(/\.0+(?=[A-Z])/, '');
    }
  }
  return String(n);
}

const full = (n) => Math.round(n).toLocaleString();

function money(n) {
  if (!Number.isFinite(n)) return '–';
  if (n < 100) return `$${n.toFixed(2)}`;
  if (n < 100000) return `$${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return `$${tokens(n)}`;
}

function moneyShort(n) {
  if (!Number.isFinite(n)) return '–';
  if (n < 100) return `$${n.toFixed(2)}`;
  if (n < 100000) return `$${Math.round(n).toLocaleString()}`;
  return `$${tokens(n)}`;
}

function moneyTick(n) {
  if (n === 0) return '$0';
  if (n < 10) return `$${n.toFixed(2).replace(/\.00$/, '')}`;
  return `$${tokens(n)}`;
}

function countdownShort(ms) {
  const mins = Math.max(0, Math.round(ms / 60000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function ago(ms) {
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

const clock = (ms) => new Date(ms).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });

const tok = (row) => row[3] + row[4] + (count === 'all' ? row[5] : 0) + row[6];
const usd = (row) => row[7] || 0;

function planName(plan) {
  if (!plan) return null;
  const known = { prolite: 'Pro Lite', plus: 'Plus', pro: 'Pro', team: 'Team', free: 'Free', go: 'Go' };
  return known[plan] || plan.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
}

function activeProviders() {
  return providerFilter === 'all' ? PROVIDERS : PROVIDERS.filter((p) => p === providerFilter);
}

// ---------------------------------------------------------------- data helpers

function totalsFor(provider, now) {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const week = new Date(today);
  week.setDate(week.getDate() - 6);
  const out = { day: 0, dayCost: 0, seven: 0, sevenCost: 0 };
  for (const row of state.rows) {
    if (row[0] !== provider) continue;
    if (row[2] >= today.getTime()) {
      out.day += tok(row);
      out.dayCost += usd(row);
    }
    if (row[2] >= week.getTime()) {
      out.seven += tok(row);
      out.sevenCost += usd(row);
    }
  }
  return out;
}

function codexAccount(fromMs) {
  const start = Math.floor(fromMs / DAY) * DAY;
  let account = 0;
  let local = 0;
  for (const d of state.providers.openai.daily || []) if (d.dayMs >= start) account += d.tokens;
  for (const r of state.rows) if (r[0] === 'openai' && r[2] >= start) local += r[3] + r[4] + r[5] + r[6];
  return account > 0 ? { account, local } : null;
}

// ---------------------------------------------------------------- LIMITS VIEW

function meterLevel(pct) {
  return pct >= 85 ? 'critical' : pct >= 60 ? 'warning' : '';
}

function formatWindowLabel(label) {
  return String(label)
    .replace(/^Gemini\s+/i, 'Gemini · ')
    .replace(/^Claude\/GPT\s+/i, 'Claude/GPT · ')
    .replace(/^Weekly\s+/i, 'Weekly · ')
    .replace(/\b5-hour\b/i, '5-hour')
    .replace(/\bweekly\b/i, 'Weekly');
}

function limitWindowCard(id, w, now, extra = {}) {
  const reset = w.resetsAt != null && w.resetsAt <= now;
  const pct = reset ? 0 : Math.max(0, Math.min(100, w.usedPercent));
  const level = meterLevel(pct);
  let elapsed = null;
  if (!reset && w.resetsAt && w.windowMins) {
    elapsed = Math.max(0, Math.min(100, 100 - ((w.resetsAt - now) / (w.windowMins * 60000)) * 100));
  }
  const aheadOfPace = elapsed != null && pct > elapsed + 5;
  const titleParts = [];
  if (reset) titleParts.push(`Reset ${clock(w.resetsAt)}; nothing used since`);
  else if (w.resetsAt) titleParts.push(`Resets ${clock(w.resetsAt)}`);
  else titleParts.push('No reset time given');
  if (elapsed != null) titleParts.push(`${Math.round(elapsed)}% of window elapsed`);

  const pillKids = [];
  if (reset) {
    pillKids.push(smallClockIcon(), 'Reset');
  } else if (w.resetsAt) {
    pillKids.push(smallClockIcon(), countdownShort(w.resetsAt - now));
  } else {
    pillKids.push('No reset time');
  }
  if (extra.resetCredits) {
    pillKids.push(h('span', { class: 'pill-sep' }, '·'), `${extra.resetCredits} ${extra.resetCredits === 1 ? 'reset' : 'resets'}`);
  }

  const fillCls = `track-fill${pct <= 0 ? ' empty' : pct >= 99.5 ? ' full' : ''}`;
  const flag = level === 'critical' ? 'Near limit' : level === 'warning' ? 'Getting high' : null;

  return h(
    'div',
    { class: 'limit-card' },
    h(
      'div',
      { class: 'limit-metric' },
      h('span', { class: 'limit-label' }, formatWindowLabel(w.label)),
      h(
        'div',
        { class: 'limit-val' },
        h('span', { class: 'limit-pct' }, `${Math.floor(pct)}%`),
        h('span', { class: 'limit-unit' }, 'used'),
        elapsed != null &&
          h(
            'span',
            {
              class: `pace-ico ${level === 'critical' ? 'critical' : aheadOfPace ? 'fast' : ''}`,
              title: aheadOfPace ? 'Using faster than linear pace' : 'On or below linear pace',
            },
            paceIcon(aheadOfPace),
          ),
      ),
      flag && h('span', { class: `limit-flag ${level}` }, h('i'), flag),
    ),
    h(
      'div',
      {
        class: `track ${id} ${level}`,
        role: 'meter',
        'aria-valuemin': 0,
        'aria-valuemax': 100,
        'aria-valuenow': Math.round(pct),
        'aria-label': `${state.providers[id].name} ${w.label} limit: ${Math.floor(pct)}% used`,
        title: titleParts.join(' · '),
      },
      h('div', { class: fillCls, style: { width: `${pct}%` } }),
      elapsed != null && h('div', { class: 'track-tick', style: { left: `${elapsed}%` }, title: `${Math.round(elapsed)}% of window elapsed` }),
      h('span', { class: 'track-pill' }, ...pillKids),
    ),
    extra.products &&
      extra.products.length > 0 &&
      h(
        'div',
        { class: 'products-inline' },
        extra.products.map((prod) =>
          h(
            'span',
            { class: 'prod-chip' },
            prod.name,
            h('span', { class: 'prod-bar' }, h('b', { style: { width: `${prod.usedPercent}%` } })),
            h('strong', null, `${Math.round(prod.usedPercent)}%`),
          ),
        ),
      ),
    extra.capacity || null,
  );
}

// ---------------------------------------------------------------- TOKENS PER WEEK AND LIMIT SIZE

const openHistory = new Set(); // `${provider}|${key}` rows whose week table is shown
const MIN_CAP_PCT = 5; // matches MIN_PCT in src/capacity.js

function capacitySeries(id, key) {
  return (state.capacity || []).find((c) => c.provider === id && c.key === key) || null;
}

const shortDate = (ms) => new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' });
const pctChange = (c) => (Math.round(c * 100) === 0 ? '±0%' : `${c > 0 ? '+' : '−'}${Math.abs(Math.round(c * 100))}%`);
const periodWord = (mins) => (Math.abs(mins - 7 * 24 * 60) < 60 ? 'week' : mins >= 27 * 24 * 60 ? 'month' : `${Math.round(mins / 1440)} days`);
const resetWords = (wk) => {
  if (!wk.resets) return null;
  const n = wk.resets === 1 ? 'once' : `${wk.resets} times`;
  if (wk.creditResets === wk.resets) return `Reset early ${n} with a reset credit`;
  return `Reset early ${n}`;
};

/** "Fable 426M · other models 797M" for an all-models window with model-scoped limits beside it. */
function splitWords(wk) {
  const named = wk.parts.map((p) => `${String(p.label).replace(/^weekly\s*/i, '') || p.key} ${tokens(p.tokens)}`);
  const rest = wk.total - wk.parts.reduce((sum, p) => sum + p.tokens, 0);
  return [...named, `other models ${tokens(Math.max(0, rest))}`].join(' · ');
}

function capacityTip(e, wk, period) {
  const x = wk.implied;
  tip.replaceChildren(
    h('div', { class: 'tip-head' }, `${period === 'week' ? 'Week' : 'Window'} ${wk.done ? 'ending' : 'ends'} ${shortDate(wk.closes)}${wk.done ? '' : ' (so far)'}`),
    h('div', { class: 'tip-row' }, h('span', null, 'Tokens used'), h('strong', null, tokens(wk.total))),
    wk.totalCost != null && h('div', { class: 'tip-row' }, h('span', null, 'API value'), h('strong', null, moneyShort(wk.totalCost))),
    wk.parts && wk.parts.length > 0 && h('div', { class: 'tip-row' }, h('span', null, splitWords(wk))),
    h('div', { class: 'tip-row' }, h('span', null, 'Limit used'), h('strong', null, `${Math.floor(wk.pct)}%`)),
    h('div', { class: 'tip-row' }, h('span', null, `Full ${period}`), h('strong', null, x ? `≈ ${tokens(x.tokens)}` : '–')),
    resetWords(wk) && h('div', { class: 'tip-row' }, h('span', null, resetWords(wk))),
  );
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  tip.style.left = `${Math.min(e.clientX + 14, window.innerWidth - r.width - 8)}px`;
  tip.style.top = `${Math.max(8, e.clientY - r.height - 10)}px`;
}

/** Tokens used per window, newest on the right; the open one lighter, since it is still filling. */
function capacityBars(id, series, period) {
  const weeks = series.weeks.slice(-12);
  const top = Math.max(...weeks.map((w) => w.total), 1);
  return h(
    'div',
    { class: 'cap-bars', role: 'img', 'aria-label': `Tokens used per ${period}, last ${weeks.length}` },
    weeks.map((wk) =>
      h(
        'div',
        { class: 'cap-slot', onmousemove: (e) => capacityTip(e, wk, period), onmouseleave: hideTip },
        h('div', {
          class: `cap-bar ${id}${wk.total > 0 ? '' : ' none'}${wk.done ? '' : ' partial'}`,
          style: { height: wk.total > 0 ? `${Math.max(6, (wk.total / top) * 100)}%` : '3px' },
        }),
      ),
    ),
  );
}

function capacityTable(series, period) {
  const rows = [...series.weeks].reverse();
  return h(
    'table',
    { class: 'cap-table' },
    h(
      'thead',
      null,
      h(
        'tr',
        null,
        h('th', { class: 'left' }, `${period === 'week' ? 'Week' : 'Window'} ending`),
        h('th', null, 'Tokens used'),
        h('th', null, 'API value'),
        h('th', null, 'Limit used'),
        h('th', null, `Full ${period}`),
        h('th', { class: 'left' }, 'Resets'),
      ),
    ),
    h(
      'tbody',
      null,
      rows.map((wk) =>
        h(
          'tr',
          null,
          h('td', { class: 'left' }, shortDate(wk.closes), wk.done ? '' : h('span', { class: 'cap-so-far' }, ' so far')),
          h('td', null, tokens(wk.total)),
          h('td', null, wk.totalCost != null ? moneyShort(wk.totalCost) : '–'),
          h('td', null, `${Math.floor(wk.pct)}%`),
          h('td', null, wk.implied ? `≈ ${tokens(wk.implied.tokens)}` : '–'),
          h('td', { class: 'left' }, wk.resets ? `${wk.resets}${wk.creditResets ? ' (credit)' : ''}` : ''),
        ),
      ),
    ),
  );
}

/** Tokens used so far this window, the window's full size, its history, and whether it has shrunk. */
function capacityFooter(id, w, now) {
  if (!w.windowMins || w.windowMins < 1440 || w.resetsAt == null) return null;
  const series = capacitySeries(id, w.key);
  const period = periodWord(w.windowMins);
  const current = series && series.weeks.find((wk) => !wk.done && Math.abs(wk.end - w.resetsAt) < 10 * 60000);
  const latestSized = series && [...series.weeks].reverse().find((wk) => wk.implied);
  const sized = current && current.implied ? current : latestSized;

  const used = current
    ? h(
        'span',
        { class: 'cap-head' },
        h('span', { class: 'cap-label' }, `Used this ${period}`),
        h('strong', null, `${tokens(current.total)} tokens`),
        current.totalCost != null && h('span', { class: 'cap-sub' }, `· ${moneyShort(current.totalCost)} API value`),
        current.parts && current.parts.length > 0 && h('span', { class: 'cap-sub' }, `· ${splitWords(current)}`),
      )
    : h('span', { class: 'cap-head' }, h('span', { class: 'cap-label' }, `Used this ${period}`), h('span', { class: 'cap-sub' }, 'counting…'));

  const sizeBits = [];
  if (sized) {
    const x = sized.implied;
    sizeBits.push(
      h(
        'span',
        { title: `Between ${tokens(x.tokens / (1 + x.spread))} and ${tokens(x.tokens / Math.max(0.01, 1 - x.spread))}: the share used is given in whole percents` },
        `Full ${period} ≈ ${tokens(x.tokens)} tokens${x.cost != null ? ` (${moneyShort(x.cost)})` : ''}`,
      ),
    );
    if (sized !== current) sizeBits.push(` as of the ${period} ending ${shortDate(sized.closes)}`);
  } else {
    sizeBits.push(`Full ${period} size ${w.usedPercent < MIN_CAP_PCT ? `measured once ${MIN_CAP_PCT}% is used` : 'measuring…'}`);
  }

  const t = series && series.trend;
  let badge = null;
  if (t && t.flag === 'down') {
    badge = h('span', { class: 'limit-flag critical', title: `Full ${period} size against the median of the ${t.against} before` }, h('i'), `Limit down ${pctChange(t.tokens.change).slice(1)} vs usual`);
  } else if (t && t.flag === 'mixed') {
    const what = t.tokens && t.tokens.change <= -0.15 ? `Size in tokens ${pctChange(t.tokens.change)}` : `Size in API value ${pctChange(t.cost.change)}`;
    badge = h('span', { class: 'limit-flag warning', title: 'Only one of tokens and API value fell: more likely a change in models or caching than a smaller limit' }, h('i'), `${what} vs usual`);
  } else if (t && t.tokens) {
    badge = h('span', { class: 'cap-steady', title: `Full ${period} size against the median of the ${t.against} before` }, `size ${pctChange(t.tokens.change)} vs usual`);
  }

  const notes = [];
  const resets = current && resetWords(current);
  if (resets) notes.push(`${resets} this ${period}; the size is measured from the fullest stretch.`);
  const others = (state.machines || []).length;
  notes.push(
    others
      ? `Counts this Mac and ${others === 1 ? state.machines[0].host : `${others} other machines`}. Use anywhere else (chat apps, cloud sessions) counts toward the % but not here, so the full ${period} is a floor.`
      : `This Mac only: tokens used elsewhere count toward the % but not here, so the full ${period} is a floor. Add other machines below.`,
  );

  const rowKey = `${id}|${w.key}`;
  const open = openHistory.has(rowKey);
  const hasHistory = series && series.weeks.length > 0;
  return h(
    'div',
    { class: 'cap' },
    h(
      'div',
      { class: 'cap-text' },
      h('div', { class: 'cap-line' }, used),
      h('div', { class: 'cap-line cap-size' }, ...sizeBits, badge),
      h(
        'p',
        { class: 'cap-note' },
        notes.join(' '),
        ' ',
        hasHistory &&
          h(
            'button',
            {
              class: 'link',
              type: 'button',
              'aria-expanded': String(open),
              onclick: () => {
                if (open) openHistory.delete(rowKey);
                else openHistory.add(rowKey);
                renderLimits();
              },
            },
            open ? 'Hide weeks' : 'All weeks',
          ),
      ),
    ),
    hasHistory && capacityBars(id, series, period),
    open && hasHistory && capacityTable(series, period),
  );
}

function limitGroup(id, now) {
  const p = state.providers[id];
  const t = totalsFor(id, now);
  const meta = [];
  if (t.day > 0) meta.push(h('span', null, 'Today ', h('strong', null, tokens(t.day)), ' · ', h('strong', null, moneyShort(t.dayCost))));
  else if (t.seven > 0) meta.push(h('span', null, '7d ', h('strong', null, tokens(t.seven)), ' · ', h('strong', null, moneyShort(t.sevenCost))));
  if (p.asOf) meta.push(h('span', null, `Checked ${ago(now - p.asOf)}`));
  if (id === 'grok' && p.signedIn && !p.signIn) {
    meta.push(h('button', { class: 'link', type: 'button', onclick: () => window.tokenMeter.grokSignOut() }, 'Sign out'));
  }

  const cards = [];
  if (id === 'grok' && p.signIn) {
    cards.push(
      h(
        'div',
        { class: 'limit-card stack' },
        h('p', { class: 'note' }, p.signIn.code ? 'Approve the sign-in in your browser. If it asks for a code:' : 'Starting the sign-in…'),
        p.signIn.code && h('div', { class: 'code' }, p.signIn.code),
        h(
          'div',
          { class: 'row' },
          p.signIn.url && h('button', { class: 'btn', type: 'button', onclick: () => window.tokenMeter.openSignInPage() }, 'Open the page again'),
          h('button', { class: 'link', type: 'button', onclick: () => window.tokenMeter.grokCancel() }, 'Cancel'),
        ),
      ),
    );
  } else if (id === 'grok' && !p.signedIn) {
    cards.push(
      h(
        'div',
        { class: 'limit-card stack' },
        h('p', { class: 'note' }, 'Sign in with your SuperGrok account to read your account-wide limits from xAI.'),
        h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'button', onclick: () => window.tokenMeter.grokSignIn() }, 'Sign in to Grok')),
      ),
    );
  } else if (!p.windows.length) {
    const waiting = {
      anthropic: 'No limit numbers yet. They arrive once Claude Code answers.',
      openai: 'No limit numbers yet. They arrive once Codex answers.',
      antigravity: 'No limit numbers yet. They arrive while Antigravity is running.',
      grok: 'Waiting for xAI to answer…',
    };
    cards.push(h('div', { class: 'limit-card stack' }, p.error ? h('p', { class: 'err' }, p.error) : h('p', { class: 'note' }, waiting[id])));
  } else {
    p.windows.forEach((w, idx) => {
      cards.push(
        limitWindowCard(id, w, now, {
          resetCredits: id === 'openai' && idx === p.windows.length - 1 ? p.resetCredits : null,
          products: id === 'grok' && idx === 0 ? p.products : null,
          capacity: capacityFooter(id, w, now),
        }),
      );
    });
    if (p.error) cards.push(h('div', { class: 'limit-card stack' }, h('p', { class: 'err' }, p.error)));
  }

  return h(
    'section',
    { class: 'limit-group', 'aria-label': p.name },
    h(
      'div',
      { class: 'limit-group-head' },
      providerIcon(id, 15),
      h('h2', { class: 'limit-group-title' }, p.name),
      planName(p.plan) && h('span', { class: 'plan-chip' }, planName(p.plan)),
      meta.length ? h('div', { class: 'limit-group-meta' }, meta) : null,
    ),
    ...cards,
  );
}

// ---------------------------------------------------------------- OTHER MACHINES

let machineDraft = { host: '', users: '', node: '', error: null, busy: false };

function machineRow(m, now) {
  const status = m.pulling
    ? 'Fetching…'
    : m.error
      ? null
      : m.at
        ? `${m.count.toLocaleString()} replies from the last 30 days · fetched ${ago(now - m.at)}`
        : 'Not fetched yet';
  return h(
    'div',
    { class: 'machine-row' },
    h('div', { class: 'machine-name' }, h('strong', null, m.host), m.users && m.users.length > 0 && h('span', { class: 'cap-sub' }, `as ${m.users.join(', ')}`), m.node && h('span', { class: 'cap-sub' }, m.node)),
    status ? h('span', { class: 'machine-status' }, status) : h('p', { class: 'err' }, m.error),
    h('button', { class: 'link', type: 'button', onclick: () => window.tokenMeter.removeMachine(m.host) }, 'Remove'),
  );
}

function machinesGroup(now) {
  const list = state.machines || [];
  const submit = async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    machineDraft = { host: form.host.value, users: form.users.value, node: form.node.value, error: null, busy: true };
    const res = await window.tokenMeter.addMachine(machineDraft.host.trim(), machineDraft.node.trim() || null, machineDraft.users.trim());
    machineDraft = res && res.ok ? { host: '', users: '', node: '', error: null, busy: false } : { ...machineDraft, error: (res && res.error) || 'Could not add it', busy: false };
    renderLimits();
  };
  return h(
    'section',
    { class: 'limit-group', 'aria-label': 'Other machines' },
    h('div', { class: 'limit-group-head' }, h('h2', { class: 'limit-group-title' }, 'Other machines'), h('div', { class: 'limit-group-meta' }, h('span', null, 'Token counts over SSH'))),
    h(
      'div',
      { class: 'limit-card stack' },
      list.map((m) => machineRow(m, now)),
      h(
        'form',
        { class: 'machine-form', onsubmit: submit },
        h('input', { name: 'host', class: 'field', placeholder: 'SSH host, e.g. vps', value: machineDraft.host, oninput: (e) => (machineDraft.host = e.target.value), autocomplete: 'off', spellcheck: 'false', 'aria-label': 'SSH host' }),
        h('input', { name: 'users', class: 'field narrow', placeholder: 'Users (optional): ci, agent', value: machineDraft.users, oninput: (e) => (machineDraft.users = e.target.value), autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Users to read on that machine' }),
        h('input', { name: 'node', class: 'field narrow', placeholder: 'Path to node (optional)', value: machineDraft.node, oninput: (e) => (machineDraft.node = e.target.value), autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Path to node on that machine' }),
        h('button', { class: 'btn', type: 'submit', disabled: machineDraft.busy }, 'Add machine'),
      ),
      machineDraft.error && h('p', { class: 'err' }, machineDraft.error),
      h(
        'p',
        { class: 'cap-note' },
        'Every 5 minutes this Mac runs ',
        h('code', null, 'ssh <host>'),
        ', sends a small script to Node there, and gets back token counts only: no prompts, replies or files. It must log in without a prompt (a key, or Tailscale SSH). With users listed, it reads each one through ',
        h('code', null, 'sudo -n -u <user>'),
        ', which needs passwordless sudo. That machine\'s Claude Code, Codex, Antigravity and Grok use then counts everywhere in this app.',
      ),
    ),
  );
}

function renderLimits() {
  const now = Date.now();
  const host = document.getElementById('view-limits');
  // Typing in the form would be lost to a redraw.
  const active = document.activeElement;
  if (active && active.closest && active.closest('.machine-form')) return;
  const groups = activeProviders().map((id) => limitGroup(id, now));
  if (providerFilter === 'all') groups.push(machinesGroup(now));
  host.replaceChildren(...groups);
}

// ---------------------------------------------------------------- USAGE VIEW (TOKENS & COST)

function slots() {
  const now = new Date();
  const out = [];
  if (range === '24h') {
    const end = new Date(now);
    end.setMinutes(0, 0, 0);
    for (let i = 23; i >= 0; i--) {
      const start = end.getTime() - i * HOUR;
      const d = new Date(start);
      out.push({ start, end: start + HOUR, tick: d.toLocaleTimeString([], { hour: 'numeric' }), name: d.toLocaleString([], { weekday: 'short', hour: 'numeric' }) });
    }
  } else {
    const days = range === '7d' ? 7 : 30;
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(now);
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() - i);
      const next = new Date(d);
      next.setDate(next.getDate() + 1);
      out.push({
        start: d.getTime(),
        end: next.getTime(),
        tick: days === 7 ? d.toLocaleDateString([], { weekday: 'short', day: 'numeric' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric' }),
        name: d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }),
      });
    }
  }
  for (const slot of out) {
    slot.tok = {};
    slot.usd = {};
    for (const p of PROVIDERS) slot.tok[p] = slot.usd[p] = 0;
  }
  return out;
}

function rowsInRange(list, filterProvider = true) {
  const from = list[0].start;
  const to = list[list.length - 1].end;
  return state.rows.filter((r) => r[2] >= from && r[2] < to && (!filterProvider || providerFilter === 'all' || r[0] === providerFilter));
}

function savingsInRange(list) {
  const from = list[0].start;
  const to = list[list.length - 1].end;
  let total = 0;
  for (const r of state.savings || []) {
    if (r[2] >= from && r[2] < to && (providerFilter === 'all' || r[0] === providerFilter)) total += r[3] || 0;
  }
  return total;
}

function fillSlots(list, rows) {
  let i = 0;
  for (const row of [...rows].sort((a, b) => a[2] - b[2])) {
    while (i < list.length - 1 && row[2] >= list[i].end) i++;
    if (slotHas(list[i], row[0])) {
      list[i].tok[row[0]] += tok(row);
      list[i].usd[row[0]] += usd(row);
    }
  }
  const isCost = view === 'cost';
  for (const slot of list) {
    for (const p of PROVIDERS) slot[p] = isCost ? slot.usd[p] : slot.tok[p];
  }
}

const slotHas = (slot, p) => Object.prototype.hasOwnProperty.call(slot.tok, p);

function niceTop(max) {
  if (max <= 0) return 3;
  const rough = max / 3;
  const mag = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((v) => v >= rough);
  return step * 3;
}

/** Monotone cubic spline SVG path (smooth like T3 Code, never overshoots below 0). */
function smoothPath(pts, baseline) {
  if (!pts.length) return { line: '', area: '' };
  if (pts.length === 1) {
    const [x, y] = pts[0];
    return { line: `M${x},${y}`, area: `M${x},${baseline}L${x},${y}L${x},${baseline}Z` };
  }
  const n = pts.length;
  const dx = [];
  const dy = [];
  const m = [];
  for (let i = 0; i < n - 1; i++) {
    dx[i] = pts[i + 1][0] - pts[i][0];
    dy[i] = pts[i + 1][1] - pts[i][1];
    m[i] = dx[i] ? dy[i] / dx[i] : 0;
  }
  const t = new Array(n);
  t[0] = m[0];
  t[n - 1] = m[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (m[i - 1] * m[i] <= 0) t[i] = 0;
    else t[i] = (m[i - 1] + m[i]) / 2;
  }
  for (let i = 0; i < n - 1; i++) {
    if (m[i] === 0) {
      t[i] = 0;
      t[i + 1] = 0;
    } else {
      const a = t[i] / m[i];
      const b = t[i + 1] / m[i];
      const mag = Math.hypot(a, b);
      if (mag > 3) {
        const scale = 3 / mag;
        t[i] = scale * a * m[i];
        t[i + 1] = scale * b * m[i];
      }
    }
  }
  let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const step = dx[i] / 3;
    const x1 = pts[i][0] + step;
    const y1 = Math.min(baseline, pts[i][1] + step * t[i]);
    const x2 = pts[i + 1][0] - step;
    const y2 = Math.min(baseline, pts[i + 1][1] - step * t[i + 1]);
    d += `C${x1.toFixed(1)},${y1.toFixed(1)} ${x2.toFixed(1)},${y2.toFixed(1)} ${pts[i + 1][0].toFixed(1)},${pts[i + 1][1].toFixed(1)}`;
  }
  const area = `${d}L${pts[n - 1][0].toFixed(1)},${baseline.toFixed(1)}L${pts[0][0].toFixed(1)},${baseline.toFixed(1)}Z`;
  return { line: d, area };
}

// ---------------------------------------------------------------- Tooltip

const tip = document.getElementById('tip');

function showTip(slot, shownProviders, x, y) {
  const isCost = view === 'cost';
  tip.replaceChildren(
    h('div', { class: 'tip-head' }, slot.name),
    ...shownProviders.map((p) =>
      h(
        'div',
        { class: 'tip-row' },
        h('i', { class: p }),
        h('span', null, state.providers[p].name),
        h('strong', null, isCost ? money(slot.usd[p]) : tokens(slot.tok[p])),
        h('em', null, isCost ? tokens(slot.tok[p]) : moneyShort(slot.usd[p])),
      ),
    ),
  );
  tip.hidden = false;
  const box = tip.getBoundingClientRect();
  const left = x + 14 + box.width > window.innerWidth - 8 ? x - 14 - box.width : x + 14;
  tip.style.left = `${Math.max(8, left)}px`;
  tip.style.top = `${Math.max(8, Math.min(window.innerHeight - box.height - 8, y - box.height / 2))}px`;
}

function hideTip() {
  tip.hidden = true;
}

// ---------------------------------------------------------------- Render Usage View

function renderUsage() {
  const isCost = view === 'cost';
  const list = slots();
  const allRows = rowsInRange(list, false);
  const rows = rowsInRange(list, true);
  fillSlots(list, rows);

  // Totals across filtered rows
  let totalInput = 0;
  let totalCW = 0;
  let totalCR = 0;
  let totalOut = 0;
  let totalTok = 0;
  let totalCost = 0;
  for (const r of rows) {
    totalInput += r[3];
    totalCW += r[4];
    totalCR += r[5];
    totalOut += r[6];
    totalTok += tok(r);
    totalCost += usd(r);
  }
  const cacheSaved = savingsInRange(list);

  // Hero left: headline + provider breakdown
  document.getElementById('hero-total').textContent = isCost ? money(totalCost) : tokens(totalTok);
  document.getElementById('hero-sub').textContent = isCost ? `${tokens(totalTok)} processed tokens` : `${money(totalCost)} at API list prices`;
  const cacheToggle = document.getElementById('cache-toggle');
  cacheToggle.hidden = isCost;
  cacheToggle.setAttribute('aria-pressed', String(count === 'fresh'));

  // Per-provider summary (always show all providers that have usage in range, or the active filter)
  const byProv = new Map(PROVIDERS.map((p) => [p, { id: p, tok: 0, usd: 0 }]));
  for (const r of allRows) {
    const entry = byProv.get(r[0]);
    if (!entry) continue;
    entry.tok += tok(r);
    entry.usd += usd(r);
  }
  const allPrimaryTotal = [...byProv.values()].reduce((acc, e) => acc + (isCost ? e.usd : e.tok), 0);
  const provEntries = [...byProv.values()]
    .filter((e) => e.tok > 0 || e.id === providerFilter)
    .sort((a, b) => (isCost ? b.usd - a.usd : b.tok - a.tok));

  const provList = document.getElementById('provider-list');
  if (!provEntries.length) {
    provList.replaceChildren(h('p', { class: 'note' }, state.scanning ? 'Reading logs…' : 'No local token use in this period.'));
  } else {
    provList.replaceChildren(
      ...provEntries.map((e) => {
        const primary = isCost ? e.usd : e.tok;
        const share = allPrimaryTotal > 0 ? (primary / allPrimaryTotal) * 100 : 0;
        const dim = providerFilter !== 'all' && providerFilter !== e.id;
        return h(
          'div',
          {
            class: `prov-row${dim ? ' dim' : ''}`,
            role: 'button',
            tabindex: 0,
            title: providerFilter === e.id ? 'Click to show all providers' : `Filter to ${state.providers[e.id].name}`,
            onclick: () => setProviderFilter(providerFilter === e.id ? 'all' : e.id),
            onkeydown: (ev) => {
              if (ev.key === 'Enter' || ev.key === ' ') {
                ev.preventDefault();
                setProviderFilter(providerFilter === e.id ? 'all' : e.id);
              }
            },
          },
          h(
            'div',
            { class: 'prov-row-top' },
            h('span', { class: `prov-dot ${e.id}` }),
            providerIcon(e.id, 14),
            h('span', { class: 'prov-row-name' }, state.providers[e.id].name),
            h('span', { class: 'prov-row-val' }, isCost ? money(e.usd) : tokens(e.tok)),
          ),
          h(
            'div',
            { class: 'prov-row-sub' },
            `${share.toFixed(1)}% of ${isCost ? 'cost' : 'tokens'} · ${isCost ? `${tokens(e.tok)} tokens` : money(e.usd)}`,
          ),
        );
      }),
    );
  }

  // Hero right: smooth area chart
  const unit = range === '24h' ? 'Hourly' : 'Daily';
  document.getElementById('chart-title').textContent = isCost
    ? `${unit} API-equivalent cost`
    : count === 'all'
      ? `${unit} processed tokens`
      : `${unit} tokens (excluding cache reads)`;
  renderAreaChart(list, provEntries.length ? activeProviders().filter((p) => provEntries.some((e) => e.id === p)) : activeProviders());

  // Totals strip
  document.getElementById('totals').replaceChildren(
    metricCell('Processed tokens', tokens(totalInput + totalCW + totalCR + totalOut), `${full(totalInput + totalCW + totalCR + totalOut)} tokens`),
    metricCell('Cached input', tokens(totalCR), `${full(totalCR)} tokens`),
    metricCell('Uncached input', tokens(totalInput), `${full(totalInput)} tokens`),
    metricCell('Output', tokens(totalOut), `${full(totalOut)} tokens`),
    metricCell('Cache savings', money(cacheSaved), 'Saved by prompt caching vs uncached input list rates'),
  );

  // Tokens by type bar
  renderTypeBar(totalInput, totalCR, totalCW, totalOut);

  // Breakdown toggle label (Hour vs Day)
  const timeBtn = document.querySelector('#breakdown-mode button[data-v="time"]');
  if (timeBtn) timeBtn.textContent = range === '24h' ? 'Hour' : 'Day';

  if (breakdownMode === 'time') renderTimeBreakdown(list, isCost ? totalCost : totalTok);
  else renderModelBreakdown(rows, isCost ? totalCost : totalTok);
}

function metricCell(label, val, title) {
  return h('div', { class: 'metric-cell', title }, h('span', { class: 'metric-label' }, label), h('span', { class: 'metric-val' }, val));
}

function renderTypeBar(input, read, write, output) {
  const sum = input + read + write + output;
  const host = document.getElementById('type-bar');
  const parts = [
    { key: 'input', label: 'Input', value: input },
    { key: 'read', label: 'Cache read', value: read },
    { key: 'write', label: 'Cache write', value: write },
    { key: 'output', label: 'Output', value: output },
  ];
  host.replaceChildren(
    h(
      'div',
      { class: 'type-track', role: 'img', 'aria-label': parts.map((p) => `${p.label} ${tokens(p.value)}`).join(', ') },
      ...parts
        .filter((p) => p.value > 0)
        .map((p) => h('div', { class: `type-seg ${p.key}`, style: { flex: `${p.value} 1 0%` }, title: `${p.label}: ${full(p.value)} (${((p.value / sum) * 100).toFixed(1)}%)` })),
    ),
    h(
      'div',
      { class: 'type-legend' },
      ...parts.map((p) => h('span', { class: 'type-leg-item', title: `${full(p.value)} tokens` }, h('i', { class: p.key }), p.label, ' ', h('strong', null, tokens(p.value)))),
    ),
  );
}

function renderAreaChart(list, shownProviders) {
  const host = document.getElementById('chart');
  const isCost = view === 'cost';
  const tickFmt = isCost ? moneyTick : tokens;

  let maxVal = 0;
  for (const slot of list) for (const p of shownProviders) if (slot[p] > maxVal) maxVal = slot[p];

  if (maxVal <= 0) {
    host.replaceChildren(h('p', { class: 'empty' }, state.scanning ? 'Reading logs…' : 'No token use recorded in this period.'));
    return;
  }

  const width = Math.max(300, host.clientWidth || 560);
  const height = 216;
  const left = 44;
  const right = 10;
  const top = 12;
  const bottom = 26;
  const plotW = width - left - right;
  const plotH = height - top - bottom;
  const baseline = top + plotH;
  const max = niceTop(maxVal);
  const xAt = (i) => (list.length <= 1 ? left + plotW / 2 : left + (i / (list.length - 1)) * plotW);
  const yAt = (v) => baseline - (v / max) * plotH;

  const svg = s('svg', { viewBox: `0 0 ${width} ${height}`, height, role: 'img', 'aria-label': document.getElementById('chart-title').textContent });

  // Soft translucent area gradients per provider
  const defs = s('defs');
  const colors = getComputedStyle(document.documentElement);
  for (const p of shownProviders) {
    const col = colors.getPropertyValue(`--s-${p}`).trim() || '#666';
    const grad = s('linearGradient', { id: `grad-${p}`, x1: '0', y1: '0', x2: '0', y2: '1' });
    grad.append(
      s('stop', { offset: '0%', 'stop-color': col, 'stop-opacity': '0.22' }),
      s('stop', { offset: '100%', 'stop-color': col, 'stop-opacity': '0.02' }),
    );
    defs.append(grad);
  }
  svg.append(defs);

  // Horizontal gridlines (0, 1/3, 2/3, max)
  for (const frac of [0, 0.3333, 0.6667, 1]) {
    const v = max * frac;
    const y = yAt(v);
    svg.append(s('line', { class: frac === 0 ? 'axis' : 'grid', x1: left, x2: width - right, y1: y, y2: y }));
    if (frac === 0 || frac === 0.3333 || frac === 0.6667 || frac === 1) {
      svg.append(s('text', { x: left - 8, y: y + 3.5, 'text-anchor': 'end' }, frac === 0 ? '0' : tickFmt(v)));
    }
  }

  // Draw providers largest-last so smaller series stay legible on top
  const seriesOrder = [...shownProviders].sort((a, b) => {
    const sa = list.reduce((acc, sl) => acc + sl[a], 0);
    const sb = list.reduce((acc, sl) => acc + sl[b], 0);
    return sb - sa;
  });

  const seriesPts = new Map();
  for (const p of seriesOrder) {
    const pts = list.map((slot, i) => [xAt(i), yAt(slot[p])]);
    seriesPts.set(p, pts);
    const { line, area } = smoothPath(pts, baseline);
    svg.append(s('path', { d: area, fill: `url(#grad-${p})` }));
    svg.append(s('path', { class: `line ${p}`, d: line }));
  }

  // Clean X-axis labels (first, middle, last)
  const labelIdxs = list.length <= 7 ? list.map((_, i) => i) : [0, Math.floor((list.length - 1) / 2), list.length - 1];
  for (const idx of labelIdxs) {
    const anchor = idx === 0 ? 'start' : idx === list.length - 1 ? 'end' : 'middle';
    svg.append(s('text', { x: xAt(idx), y: height - 6, 'text-anchor': anchor }, list[idx].tick));
  }

  // Hover crosshair + dots
  const crosshair = s('line', { class: 'crosshair', x1: 0, x2: 0, y1: top, y2: baseline, visibility: 'hidden' });
  const dots = new Map();
  svg.append(crosshair);
  for (const p of shownProviders) {
    const dot = s('circle', { class: `pt ${p}`, r: 3.5, cx: 0, cy: 0, visibility: 'hidden' });
    dots.set(p, dot);
    svg.append(dot);
  }

  const stepW = list.length <= 1 ? plotW : plotW / (list.length - 1);
  list.forEach((slot, i) => {
    const cx = xAt(i);
    const x0 = i === 0 ? left : cx - stepW / 2;
    const w = i === 0 || i === list.length - 1 ? stepW / 2 : stepW;
    const hit = s('rect', {
      class: 'hit',
      x: x0,
      y: top,
      width: Math.max(4, w),
      height: plotH,
      tabindex: 0,
      'aria-label': `${slot.name}: ${shownProviders.map((p) => `${state.providers[p].name} ${isCost ? money(slot.usd[p]) : full(slot.tok[p])}`).join('; ')}`,
    });
    const activate = (clientX, clientY) => {
      crosshair.setAttribute('x1', cx);
      crosshair.setAttribute('x2', cx);
      crosshair.setAttribute('visibility', 'visible');
      for (const p of shownProviders) {
        const pt = seriesPts.get(p)[i];
        const d = dots.get(p);
        d.setAttribute('cx', pt[0]);
        d.setAttribute('cy', pt[1]);
        d.setAttribute('visibility', slot[p] > 0 ? 'visible' : 'hidden');
      }
      showTip(slot, shownProviders, clientX, clientY);
    };
    const clear = () => {
      crosshair.setAttribute('visibility', 'hidden');
      for (const d of dots.values()) d.setAttribute('visibility', 'hidden');
      hideTip();
    };
    hit.addEventListener('pointermove', (e) => activate(e.clientX, e.clientY));
    hit.addEventListener('pointerleave', clear);
    hit.addEventListener('focus', () => {
      const box = hit.getBoundingClientRect();
      activate(box.right, box.top + box.height / 2);
    });
    hit.addEventListener('blur', clear);
    svg.append(hit);
  });

  host.replaceChildren(svg);
}

// ---------------------------------------------------------------- Breakdown tables

function renderModelBreakdown(rows, totalPrimary) {
  const isCost = view === 'cost';
  const by = new Map();
  for (const r of rows) {
    const key = `${r[0]}|${r[1]}`;
    let m = by.get(key);
    if (!m) by.set(key, (m = { provider: r[0], model: r[1], input: 0, cacheWrite: 0, cacheRead: 0, output: 0, total: 0, cost: 0, unpriced: 0 }));
    m.input += r[3];
    m.cacheWrite += r[4];
    m.cacheRead += r[5];
    m.output += r[6];
    m.total += tok(r);
    m.cost += usd(r);
    m.unpriced += r[8] || 0;
  }
  const rankVal = (m) => (isCost ? m.cost : m.total);
  const list = [...by.values()].filter((m) => m.total > 0).sort((a, b) => rankVal(b) - rankVal(a) || b.total - a.total);
  const host = document.getElementById('breakdown');
  if (!list.length) return host.replaceChildren(h('p', { class: 'empty' }, 'Nothing to show for this period.'));

  const maxPrimary = Math.max(...list.map(rankVal), 1e-9);
  const sumTok = list.reduce((t, m) => t + m.total, 0);
  const sumCost = list.reduce((t, m) => t + m.cost, 0);

  const costCell = (m) =>
    m.unpriced > 0 && m.cost === 0 ? h('td', { class: 'na', title: 'No list price is known for this model' }, 'no price') : h('td', { class: 'cost-col' }, money(m.cost));

  host.replaceChildren(
    h(
      'table',
      null,
      h('thead', null, h('tr', null, h('th', { class: 'left' }, '#'), h('th', { class: 'left' }, 'Model'), h('th', null, 'Cost'), h('th', null, 'Share'), h('th', null, 'Tokens'))),
      h(
        'tbody',
        null,
        list.map((m, idx) => {
          const share = totalPrimary > 0 ? (rankVal(m) / totalPrimary) * 100 : 0;
          const barPct = Math.max(1.5, (rankVal(m) / maxPrimary) * 100);
          const detail = `Input: ${full(m.input)} · Cache write: ${full(m.cacheWrite)} · Cache read: ${full(m.cacheRead)} · Output: ${full(m.output)}`;
          return h(
            'tr',
            { title: detail },
            h('td', { class: 'rank' }, idx + 1),
            h(
              'td',
              { class: 'left' },
              h(
                'div',
                { class: 'model-cell' },
                h('div', { class: 'model-head' }, providerIcon(m.provider, 14), h('span', null, m.model)),
                h('div', { class: `model-bar ${m.provider}`, style: { width: `${barPct}%` } }),
              ),
            ),
            costCell(m),
            h('td', { class: 'share-col' }, `${share.toFixed(1)}%`),
            h('td', { class: 'tok-col', title: `${full(m.total)} tokens` }, tokens(m.total)),
          );
        }),
      ),
      h(
        'tfoot',
        null,
        h('tr', null, h('td'), h('td', { class: 'left' }, 'All models'), h('td', null, money(sumCost)), h('td', null, '100%'), h('td', { title: `${full(sumTok)} tokens` }, tokens(sumTok))),
      ),
    ),
    codexNote(),
  );
}

function renderTimeBreakdown(list, totalPrimary) {
  const isCost = view === 'cost';
  const shown = activeProviders();
  const host = document.getElementById('breakdown');
  const rows = [...list].reverse();
  const label = range === '24h' ? 'Hour' : 'Day';

  host.replaceChildren(
    h(
      'table',
      null,
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          h('th', { class: 'left' }, label),
          ...(shown.length > 1 ? shown.map((p) => h('th', null, state.providers[p].name)) : []),
          h('th', null, 'Cost'),
          h('th', null, 'Share'),
          h('th', null, 'Tokens'),
        ),
      ),
      h(
        'tbody',
        null,
        rows.map((slot) => {
          const slotTok = shown.reduce((a, p) => a + slot.tok[p], 0);
          const slotCost = shown.reduce((a, p) => a + slot.usd[p], 0);
          const primary = isCost ? slotCost : slotTok;
          const share = totalPrimary > 0 ? (primary / totalPrimary) * 100 : 0;
          return h(
            'tr',
            null,
            h('td', { class: 'left' }, slot.name),
            ...(shown.length > 1 ? shown.map((p) => h('td', { class: 'tok-col' }, isCost ? money(slot.usd[p]) : tokens(slot.tok[p]))) : []),
            h('td', { class: 'cost-col' }, money(slotCost)),
            h('td', { class: 'share-col' }, `${share.toFixed(1)}%`),
            h('td', { class: 'tok-col', title: `${full(slotTok)} tokens` }, tokens(slotTok)),
          );
        }),
      ),
    ),
  );
}

function codexNote() {
  if (providerFilter !== 'all' && providerFilter !== 'openai') return null;
  const days = { '7d': 7, '30d': 30 }[range];
  const acct = days && codexAccount(Date.now() - (days - 1) * DAY);
  if (!acct) return null;
  const other = acct.account - acct.local;
  const text =
    other > acct.account * 0.01
      ? `Codex reports ${tokens(acct.account)} tokens across your whole account for these days. ${tokens(acct.local)} are in this Mac's logs above; the other ${tokens(other)} were used elsewhere without model or cost detail.`
      : `Codex reports ${tokens(acct.account)} tokens across your whole account for these days, matching this Mac's logs.`;
  return h('p', { class: 'table-note' }, text);
}

// ---------------------------------------------------------------- wiring

function renderPrices() {
  const p = state.prices;
  const when = p && p.fetchedAt ? new Date(p.fetchedAt).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) : null;
  document.getElementById('prices').textContent = when ? `Prices: ${p.source} list prices, updated ${when} (refreshed daily).` : 'No price list yet, so costs show as unknown.';
}

function renderStatus() {
  const status = document.getElementById('status');
  if (state.scanning) status.textContent = `Reading logs… ${state.scanning.done} of ${state.scanning.total}`;
  else status.textContent = '';
}

function setProviderFilter(next) {
  providerFilter = next;
  savePref('provider', next);
  const sel = document.getElementById('provider-filter');
  if (sel) sel.value = next;
  render();
}

function render() {
  if (!state) return;
  renderStatus();
  renderPrices();
  const isLimits = view === 'limits';
  document.getElementById('range').hidden = isLimits;
  document.getElementById('view-limits').hidden = !isLimits;
  document.getElementById('view-usage').hidden = isLimits;
  if (isLimits) renderLimits();
  else renderUsage();
}

function bindSeg(id, get, set) {
  const group = document.getElementById(id);
  const paint = () => {
    for (const b of group.querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.v === get()));
  };
  group.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    set(b.dataset.v);
    paint();
    render();
  });
  paint();
}

bindSeg('view', () => view, (v) => savePref('view', (view = v)));
bindSeg('range', () => range, (v) => savePref('range', (range = v)));
bindSeg('breakdown-mode', () => breakdownMode, (v) => savePref('breakdown', (breakdownMode = v)));

const providerSelect = document.getElementById('provider-filter');
providerSelect.value = providerFilter;
providerSelect.addEventListener('change', (e) => setProviderFilter(e.target.value));

document.getElementById('cache-toggle').addEventListener('click', () => {
  count = count === 'all' ? 'fresh' : 'all';
  savePref('count', count);
  render();
});

const refreshButton = document.getElementById('refresh');
refreshButton.addEventListener('click', async () => {
  refreshButton.disabled = true;
  refreshButton.classList.add('spinning');
  try {
    await window.tokenMeter.refresh();
  } finally {
    refreshButton.disabled = false;
    refreshButton.classList.remove('spinning');
  }
});

let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => state && view !== 'limits' && renderUsage(), 80);
});
window.addEventListener('scroll', hideTip, true);

window.tokenMeter.onState((next) => {
  state = next;
  if (document.activeElement && document.activeElement.classList.contains('hit')) return;
  render();
});
window.tokenMeter.getState().then((first) => {
  state = first;
  render();
});
setInterval(() => state && view === 'limits' && renderLimits(), 30 * 1000);
