'use strict';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const PROVIDERS = ['anthropic', 'openai', 'grok'];
const CHARTED = ['anthropic', 'openai']; // Grok leaves no token counts to chart

let state = null;
let range = pref('range', '24h');
let count = pref('count', 'all');
let measure = pref('measure', 'tokens');
let asTable = false;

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

// ---------------------------------------------------------------- small helpers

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
  if (n < 100000) return `$${Math.round(n).toLocaleString()}`;
  return `$${tokens(n)}`;
}

/** Shorter money for axis ticks: $0.50, $20, $1.5K. */
function moneyTick(n) {
  if (n < 10) return `$${n.toFixed(2).replace(/\.00$/, '')}`;
  return `$${tokens(n)}`;
}

function countdown(ms) {
  const mins = Math.max(0, Math.round(ms / 60000));
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} h ${mins % 60} min`;
  return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

function ago(ms) {
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

const clock = (ms) => new Date(ms).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });

/** Tokens in a row, by the "which tokens to count" choice. Row: [provider, model, hour, input, cacheWrite, cacheRead, output, dollars, unpricedTokens]. */
const tok = (row) => row[3] + row[4] + (count === 'all' ? row[5] : 0) + row[6];
const usd = (row) => row[7] || 0;

function planName(plan) {
  if (!plan) return null;
  const known = { prolite: 'Pro Lite', plus: 'Plus', pro: 'Pro', team: 'Team', free: 'Free', go: 'Go' };
  return known[plan] || plan.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
}

// ---------------------------------------------------------------- limit cards

function meterLevel(pct) {
  return pct >= 85 ? 'critical' : pct >= 60 ? 'warning' : '';
}

function windowBlock(w, now) {
  const reset = w.resetsAt != null && w.resetsAt <= now;
  const pct = reset ? 0 : Math.max(0, Math.min(100, w.usedPercent));
  const level = meterLevel(pct);
  let elapsed = null;
  if (!reset && w.resetsAt && w.windowMins) {
    elapsed = Math.max(0, Math.min(100, 100 - ((w.resetsAt - now) / (w.windowMins * 60000)) * 100));
  }
  let sub;
  if (reset) sub = `Reset ${clock(w.resetsAt)}; nothing used since, as far as this app has seen`;
  else if (w.resetsAt) sub = `Resets in ${countdown(w.resetsAt - now)} (${clock(w.resetsAt)})`;
  else sub = 'No reset time given';
  if (elapsed != null) sub += ` · ${Math.round(elapsed)}% of the time gone`;
  const flag = level === 'critical' ? 'Near limit' : level === 'warning' ? 'Getting high' : null;
  return h(
    'div',
    { class: 'win' },
    h(
      'div',
      { class: 'win-top' },
      h('span', { class: 'win-label' }, `${w.label} limit`),
      flag && h('span', { class: `win-flag ${level}` }, h('i'), flag),
      h('span', { class: 'win-pct' }, Math.floor(pct), h('small', null, '% used')),
    ),
    h(
      'div',
      { class: `meter ${level}`, role: 'meter', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(pct), 'aria-label': `${w.label} limit used` },
      h('b', { style: { width: `${pct}%` } }),
      elapsed != null && h('u', { style: { left: `${elapsed}%` }, title: 'How much of this period has passed' }),
    ),
    h('div', { class: 'win-sub' }, sub),
  );
}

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

/**
 * What Codex says the whole account used since `fromMs`, beside what this Mac's
 * logs hold for the same days. Codex reports one total per UTC day, so the
 * period starts at a UTC midnight. Null when there is no account figure.
 */
function codexAccount(fromMs) {
  const start = Math.floor(fromMs / DAY) * DAY;
  let account = 0;
  let local = 0;
  for (const d of state.providers.openai.daily || []) if (d.dayMs >= start) account += d.tokens;
  for (const r of state.rows) if (r[0] === 'openai' && r[2] >= start) local += r[3] + r[4] + r[5] + r[6];
  return account > 0 ? { account, local } : null;
}

function providerCard(id, now) {
  const p = state.providers[id];
  const body = [];

  if (id === 'grok' && p.signIn) {
    body.push(
      h('p', { class: 'prov-note' }, p.signIn.code ? 'Approve the sign-in in your browser. If it asks for a code:' : 'Starting the sign-in…'),
      p.signIn.code && h('div', { class: 'code' }, p.signIn.code),
      h(
        'div',
        { class: 'row' },
        p.signIn.url && h('button', { class: 'btn', type: 'button', onclick: () => window.tokenMeter.openSignInPage() }, 'Open the page again'),
        h('button', { class: 'link', type: 'button', onclick: () => window.tokenMeter.grokCancel() }, 'Cancel'),
      ),
    );
  } else if (id === 'grok' && !p.signedIn) {
    body.push(
      h('p', { class: 'prov-note' }, 'Grok keeps no usage record on this Mac. Sign in with your SuperGrok account and this app will read your usage from xAI every few minutes.'),
      h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'button', onclick: () => window.tokenMeter.grokSignIn() }, 'Sign in to Grok')),
    );
  } else if (!p.windows.length) {
    const waiting = {
      anthropic: 'No limit numbers yet. They arrive the next time a Claude Code session is active.',
      openai: 'No limit numbers yet. They arrive once Codex answers.',
      grok: 'Waiting for xAI to answer…',
    };
    if (!p.error) body.push(h('p', { class: 'prov-note' }, waiting[id]));
  } else {
    for (const w of p.windows) body.push(windowBlock(w, now));
  }

  if (id === 'grok' && p.signedIn && p.products.length) {
    body.push(
      h(
        'div',
        { class: 'products' },
        p.products.map((prod) =>
          h(
            'div',
            null,
            h('div', { class: 'product-top' }, h('span', null, prod.name), h('span', null, `${Math.round(prod.usedPercent)}%`)),
            h('div', { class: `meter thin ${meterLevel(prod.usedPercent)}` }, h('b', { style: { width: `${prod.usedPercent}%` } })),
          ),
        ),
      ),
    );
  }
  if (p.error) body.push(h('p', { class: 'prov-err' }, p.error));

  const foot = [];
  if (id !== 'grok') {
    const t = totalsFor(id, now);
    foot.push(
      h('div', { class: 'stats' }, 'This Mac today: ', h('strong', null, tokens(t.day)), ' tokens, ', h('strong', null, money(t.dayCost)), ' at API prices'),
      h('div', { class: 'stats' }, 'Last 7 days: ', h('strong', null, tokens(t.seven)), ' tokens, ', h('strong', null, money(t.sevenCost))),
    );
  }
  if (id === 'openai') {
    const acct = codexAccount(now - 6 * DAY);
    if (acct) foot.push(h('div', { class: 'stats', title: 'Reported by Codex for your whole account, per UTC day. It comes without a model or cache split, so it has no price.' }, 'Whole account, 7 days: ', h('strong', null, tokens(acct.account)), ' tokens'));
  }
  if (id === 'openai' && p.resetCredits) foot.push(h('div', null, `${p.resetCredits} free limit ${p.resetCredits === 1 ? 'reset' : 'resets'} available in Codex`));
  if (p.asOf) foot.push(h('div', null, `Limits checked ${ago(now - p.asOf)}`));
  if (id === 'grok' && p.signedIn && !p.signIn) foot.push(h('div', null, h('button', { class: 'link', type: 'button', onclick: () => window.tokenMeter.grokSignOut() }, 'Sign out of Grok')));

  return h(
    'section',
    { class: 'card prov', 'aria-label': p.name },
    h('div', { class: 'prov-head' }, h('span', { class: `dot ${id}` }), h('h2', null, p.name), planName(p.plan) && h('span', { class: 'chip' }, planName(p.plan))),
    body,
    foot.length ? h('div', { class: 'prov-foot' }, foot) : null,
  );
}

function renderCards() {
  const now = Date.now();
  document.getElementById('cards').replaceChildren(...PROVIDERS.map((id) => providerCard(id, now)));
  const status = document.getElementById('status');
  if (state.scanning) status.textContent = `Reading logs… ${state.scanning.done} of ${state.scanning.total} files`;
  else status.textContent = `Updated ${new Date(state.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}`;
}

// ---------------------------------------------------------------- chart data

/** The time slots for the chosen range, oldest first, with each provider's tokens. */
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
    for (const p of CHARTED) slot.tok[p] = slot.usd[p] = 0;
  }
  return out;
}

/** Rows inside the chosen range. */
function rowsInRange(list) {
  const from = list[0].start;
  const to = list[list.length - 1].end;
  return state.rows.filter((r) => r[2] >= from && r[2] < to);
}

function fill(list) {
  const rows = rowsInRange(list);
  let i = 0;
  for (const row of rows.sort((a, b) => a[2] - b[2])) {
    while (i < list.length - 1 && row[2] >= list[i].end) i++;
    if (!CHARTED.includes(row[0])) continue;
    list[i].tok[row[0]] += tok(row);
    list[i].usd[row[0]] += usd(row);
  }
  // What the chart draws: tokens or dollars, by the "what to chart" choice.
  for (const slot of list) for (const p of CHARTED) slot[p] = measure === 'cost' ? slot.usd[p] : slot.tok[p];
  return rows;
}

function niceTop(max) {
  if (max <= 0) return 1;
  const rough = max / 2;
  const mag = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((v) => v >= rough);
  return step * 2;
}

// ---------------------------------------------------------------- chart

const tip = document.getElementById('tip');

function showTip(slot, x, y) {
  tip.replaceChildren(
    h('div', { class: 'tip-head' }, slot.name),
    ...CHARTED.map((p) =>
      h(
        'div',
        { class: 'tip-row' },
        h('i', { class: p }),
        h('strong', null, measure === 'cost' ? money(slot.usd[p]) : full(slot.tok[p])),
        h('span', null, state.providers[p].name),
        h('em', null, measure === 'cost' ? `${tokens(slot.tok[p])} tokens` : money(slot.usd[p])),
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

function renderChart() {
  const list = slots();
  const rows = fill(list);
  const unit = range === '24h' ? 'hour' : 'day';
  const what = measure === 'cost' ? 'What this use would cost at API prices' : count === 'all' ? 'Tokens used' : 'Tokens used, not counting cache reads';
  const show = measure === 'cost' ? money : full;
  const tick = measure === 'cost' ? moneyTick : tokens;
  document.getElementById('chart-title').textContent = `${what}, per ${unit}`;
  renderModels(rows);

  const host = document.getElementById('chart');
  const tableHost = document.getElementById('chart-table');
  host.hidden = asTable;
  tableHost.hidden = !asTable;
  if (asTable) {
    tableHost.replaceChildren(
      h(
        'table',
        null,
        h('thead', null, h('tr', null, h('th', null, unit === 'hour' ? 'Hour' : 'Day'), CHARTED.map((p) => h('th', null, state.providers[p].name)))),
        h('tbody', null, list.map((slot) => h('tr', null, h('td', null, slot.name), CHARTED.map((p) => h('td', null, show(slot[p])))))),
      ),
    );
    return;
  }

  const width = Math.max(320, host.clientWidth);
  const left = 46;
  const right = 6;
  const panelH = 132;
  const headH = 26;
  const gap = 18;
  const axisH = 22;
  const height = CHARTED.length * (headH + panelH) + (CHARTED.length - 1) * gap + axisH;
  const band = (width - left - right) / list.length;
  const barW = Math.max(2, Math.min(24, band - 2));
  const svg = s('svg', { viewBox: `0 0 ${width} ${height}`, height, role: 'img', 'aria-label': `${what} per ${unit}, one chart each for Claude and Codex. Use "Show as table" for the numbers.` });

  CHARTED.forEach((p, n) => {
    const top = n * (headH + panelH + gap) + headH;
    const totalTok = list.reduce((sum, slot) => sum + slot.tok[p], 0);
    const totalUsd = list.reduce((sum, slot) => sum + slot.usd[p], 0);
    const max = niceTop(Math.max(...list.map((slot) => slot[p])));
    const y = (v) => top + panelH - (v / max) * panelH;

    svg.append(s('rect', { class: `swatch ${p}`, x: 0, y: top - headH + 3, width: 10, height: 10, rx: 3 }));
    const name = s('text', { class: 'panel-name', x: 16, y: top - headH + 12 }, state.providers[p].name);
    const sum = s('tspan', { class: 'panel-total', dx: 8 }, `${tokens(totalTok)} tokens · ${money(totalUsd)} at API prices`);
    name.append(sum);
    svg.append(name);

    for (const v of [max / 2, max]) {
      svg.append(s('line', { class: 'grid', x1: left, x2: width - right, y1: y(v), y2: y(v) }));
      svg.append(s('text', { x: left - 8, y: y(v) + 4, 'text-anchor': 'end' }, tick(v)));
    }
    svg.append(s('text', { x: left - 8, y: y(0) + 4, 'text-anchor': 'end' }, '0'));

    list.forEach((slot, i) => {
      const v = slot[p];
      if (v <= 0) return;
      const hgt = Math.max(1.5, top + panelH - y(v));
      const x = left + i * band + (band - barW) / 2;
      const r = Math.min(4, barW / 2, hgt);
      const yTop = top + panelH - hgt;
      // Rounded at the data end, square on the baseline.
      const d = `M${x},${top + panelH}V${yTop + r}Q${x},${yTop} ${x + r},${yTop}H${x + barW - r}Q${x + barW},${yTop} ${x + barW},${yTop + r}V${top + panelH}Z`;
      svg.append(s('path', { class: `bar ${p}`, d }));
    });
    svg.append(s('line', { class: 'base', x1: left, x2: width - right, y1: top + panelH, y2: top + panelH }));
  });

  // Time labels along the bottom, thinned so they never touch.
  const every = Math.max(1, Math.ceil(64 / band));
  list.forEach((slot, i) => {
    if ((list.length - 1 - i) % every) return;
    svg.append(s('text', { x: left + i * band + band / 2, y: height - 6, 'text-anchor': 'middle' }, slot.tick));
  });

  // One hover and keyboard target per time slot, covering both charts.
  list.forEach((slot, i) => {
    const hit = s('rect', {
      class: 'hit',
      x: left + i * band,
      y: headH,
      width: band,
      height: height - headH - axisH,
      tabindex: 0,
      'aria-label': `${slot.name}: ${CHARTED.map((p) => `${state.providers[p].name} ${full(slot.tok[p])} tokens, ${money(slot.usd[p])}`).join('; ')}`,
    });
    hit.addEventListener('pointermove', (e) => {
      hit.classList.add('hot');
      showTip(slot, e.clientX, e.clientY);
    });
    hit.addEventListener('pointerleave', () => {
      hit.classList.remove('hot');
      hideTip();
    });
    hit.addEventListener('focus', () => {
      const box = hit.getBoundingClientRect();
      showTip(slot, box.right, box.top + box.height / 2);
    });
    hit.addEventListener('blur', hideTip);
    svg.append(hit);
  });

  if (!rows.length) host.replaceChildren(h('p', { class: 'empty' }, state.scanning ? 'Reading the logs…' : 'No token use recorded in this period.'));
  else host.replaceChildren(svg);
}

// ---------------------------------------------------------------- by-model table

function renderModels(rows) {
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
  const rank = (m) => (measure === 'cost' ? m.cost : m.total);
  const list = [...by.values()].filter((m) => m.total > 0).sort((a, b) => rank(b) - rank(a) || b.total - a.total);
  const label = { '24h': 'the last 24 hours', '7d': 'the last 7 days', '30d': 'the last 30 days' }[range];
  document.getElementById('models-title').textContent = `By model, ${label}`;
  const host = document.getElementById('models');
  if (!list.length) return host.replaceChildren(h('p', { class: 'empty' }, 'Nothing to show for this period.'));
  const cell = (m, v) => h('td', null, tokens(v));
  const sum = list.reduce((t, m) => t + m.total, 0);
  const cost = list.reduce((t, m) => t + m.cost, 0);
  // A model the price list does not know is left unpriced rather than guessed at.
  const costCell = (m) => (m.unpriced > 0 && m.cost === 0 ? h('td', { class: 'na', title: 'No list price is known for this' }, 'no price') : h('td', { class: 'total' }, money(m.cost)));
  host.replaceChildren(
    h(
      'table',
      null,
      h('thead', null, h('tr', null, ['Model', 'Input', 'Cache write', 'Cache read', 'Output', 'Total tokens', 'API cost'].map((t) => h('th', null, t)))),
      h(
        'tbody',
        null,
        list.map((m) =>
          h(
            'tr',
            null,
            h('td', { class: 'model' }, h('span', { class: `dot ${m.provider}` }), m.model),
            cell(m, m.input),
            cell(m, m.cacheWrite),
            cell(m, m.cacheRead),
            cell(m, m.output),
            h('td', { title: `${full(m.total)} tokens` }, tokens(m.total)),
            costCell(m),
          ),
        ),
      ),
      h('tfoot', null, h('tr', null, h('td', null, 'All models'), h('td'), h('td'), h('td'), h('td'), h('td', { title: `${full(sum)} tokens` }, tokens(sum)), h('td', null, money(cost)))),
    ),
    codexNote(),
  );
}

/** Under the table: how much of the Codex account's use this Mac's logs cover, when Codex says. */
function codexNote() {
  const days = { '7d': 7, '30d': 30 }[range];
  const acct = days && codexAccount(Date.now() - (days - 1) * DAY);
  if (!acct) return null;
  const other = acct.account - acct.local;
  const text =
    other > acct.account * 0.01
      ? `Codex reports ${tokens(acct.account)} tokens across your whole account for these days. ${tokens(acct.local)} are in this Mac's logs and listed above; the other ${tokens(other)} were used elsewhere and come with no model or price.`
      : `Codex reports ${tokens(acct.account)} tokens across your whole account for these days, which matches this Mac's logs.`;
  return h('p', { class: 'table-note' }, text);
}

// ---------------------------------------------------------------- wiring

function renderPrices() {
  const p = state.prices;
  const when = p && p.fetchedAt ? new Date(p.fetchedAt).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) : null;
  document.getElementById('prices').textContent = when ? `Prices: ${p.source} list prices, last updated ${when}; refreshed daily.` : 'No price list yet, so costs show as unknown.';
}

function render() {
  if (!state) return;
  renderCards();
  renderChart();
  renderPrices();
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

bindSeg('range', () => range, (v) => savePref('range', (range = v)));
bindSeg('count', () => count, (v) => savePref('count', (count = v)));
bindSeg('measure', () => measure, (v) => savePref('measure', (measure = v)));

document.getElementById('as-table').addEventListener('click', (e) => {
  asTable = !asTable;
  e.currentTarget.setAttribute('aria-pressed', String(asTable));
  e.currentTarget.textContent = asTable ? 'Show as chart' : 'Show as table';
  renderChart();
});

const refreshButton = document.getElementById('refresh');
refreshButton.addEventListener('click', async () => {
  refreshButton.disabled = true;
  try {
    await window.tokenMeter.refresh();
  } finally {
    refreshButton.disabled = false;
  }
});

let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => state && renderChart(), 80);
});
window.addEventListener('scroll', hideTip, true);

window.tokenMeter.onState((next) => {
  state = next;
  // A redraw would drop keyboard focus from a chart slot, so wait until focus moves on.
  if (document.activeElement && document.activeElement.classList.contains('hit')) return renderCards();
  render();
});
window.tokenMeter.getState().then((first) => {
  state = first;
  render();
});
// Countdowns and "checked 3 min ago" move with the clock.
setInterval(() => state && renderCards(), 30 * 1000);
