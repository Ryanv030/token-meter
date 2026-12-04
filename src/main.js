'use strict';

const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, nativeImage, nativeTheme, session, shell } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { UsageStore } = require('./usage-store');
const { Scanner, DAY } = require('./scanner');
const claude = require('./sources/claude');
const codex = require('./sources/codex');
const antigravity = require('./sources/antigravity');
const { createGrok } = require('./sources/grok');
const { mergeWindows, hasReset, dueAlerts } = require('./limits');
const { CapacityLog } = require('./capacity');
const remote = require('./remote');
const pricing = require('./pricing');

// A separate data folder (used for testing) also gives a separate instance.
if (process.env.TOKEN_METER_DATA_DIR) app.setPath('userData', path.resolve(process.env.TOKEN_METER_DATA_DIR));

if (!app.requestSingleInstanceLock()) {
  app.quit(); // already running: the running copy shows its window instead
  return;
}

const SCAN_MS = 10 * 1000;
const CLAUDE_LIMITS_MS = 3 * 1000;
const ACCOUNT_MS = 5 * 60 * 1000;
const PLAN_MS = 60 * 60 * 1000;
const PRICE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PRICE_CHECK_MS = 60 * 60 * 1000;
const SAVE_MS = 60 * 1000;
const CAPACITY_MS = 60 * 1000;
// Tokens the Codex account used that this Mac's logs do not show (another computer, mostly).

const dataDir = app.getPath('userData');
const claudeLimitsFile = path.join(dataDir, 'claude-limits.json');
const alertsFile = path.join(dataDir, 'alerts.json');
const pricesFile = path.join(dataDir, 'prices.json');
const machinesFile = path.join(dataDir, 'machines.json');
const pageFile = path.join(__dirname, '..', 'renderer', 'index.html');
const pageUrl = pathToFileURL(pageFile).href;
// The folders Claude Code and Codex keep their logs in; both honour these variables.
const claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const grokHome = process.env.GROK_HOME || path.join(os.homedir(), '.grok');
const antigravityDirs = process.env.TOKEN_METER_ANTIGRAVITY_DIR
  ? process.env.TOKEN_METER_ANTIGRAVITY_DIR.split(path.delimiter).filter(Boolean)
  : antigravity.defaultDirs();
const antigravityDaemonDirs = process.env.TOKEN_METER_ANTIGRAVITY_DAEMON_DIR
  ? process.env.TOKEN_METER_ANTIGRAVITY_DAEMON_DIR.split(path.delimiter).filter(Boolean)
  : undefined;

const store = new UsageStore();
const scanner = new Scanner({
  store,
  claudeDir: process.env.TOKEN_METER_CLAUDE_DIR || path.join(claudeHome, 'projects'),
  codexDir: process.env.TOKEN_METER_CODEX_DIR || path.join(codexHome, 'sessions'),
  grokDir: process.env.TOKEN_METER_GROK_DIR || path.join(grokHome, 'sessions'),
  antigravityDirs,
  cacheFile: path.join(dataDir, 'scan-cache.json'),
});
const grok = createGrok({ dir: dataDir });
// Tokens per full limit window, week after week: kept so a quiet cut to a limit shows up.
const capacity = new CapacityLog({ file: path.join(dataDir, 'capacity-history.json') });

let win;
let tray;
let quitting = false;
let pushTimer = null;
let scanning = null; // { done, total } during the first read of the logs
let scanned = false; // capacity needs the logs read once, or it counts too few tokens
let claudeLimitsMtime = 0;
let seenAlerts = new Set();
let priceBook = new pricing.PriceBook(null);
// Other machines whose token counts are fetched over SSH: { host, node, users, lastT: { user: ms }, at, error, count, pulling }.
// `users` are read with sudo -u on that machine; none means the SSH login user.
let machines = [];
let pullingMachines = null;

const providers = {
  anthropic: { name: 'Claude', plan: null, windows: [], asOf: null, error: null },
  openai: { name: 'Codex', plan: null, windows: [], asOf: null, error: null, resetCredits: null, daily: [] },
  antigravity: { name: 'Antigravity', plan: null, windows: [], asOf: null, error: null },
  grok: { name: 'Grok', plan: null, windows: [], asOf: null, error: null, products: [], signedIn: false, signIn: null },
};

// ---------------------------------------------------------------- state

function snapshot() {
  const prices = { source: priceBook.table.source, fetchedAt: priceBook.table.fetchedAt };
  return {
    at: Date.now(),
    scanning,
    providers,
    rows: store.rows(),
    savings: store.savingsRows(),
    days: scanner.days,
    prices,
    capacity: capacity.series(),
    machines: machines.map(({ host, node, users, at, error, count, pulling }) => ({ host, node, users, at, error, count, pulling: !!pulling })),
  };
}

function push() {
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    updateTray();
    checkAlerts();
    if (win && !win.isDestroyed()) win.webContents.send('state', snapshot());
  }, 150);
}

// ---------------------------------------------------------------- prices

/** The newest usable price list: the one saved by the last refresh, or the one that ships with the app. */
function loadPrices() {
  const candidates = [];
  try {
    candidates.push(JSON.parse(fs.readFileSync(pricesFile, 'utf8')));
  } catch {
    /* none saved yet */
  }
  try {
    candidates.push(require('./prices-snapshot.json'));
  } catch {
    /* built without a snapshot: costs show as unknown until the first refresh */
  }
  const usable = candidates.filter(pricing.isTable).sort((a, b) => b.fetchedAt - a.fetchedAt);
  usePrices(usable[0] || null);
}

function usePrices(table) {
  priceBook = new pricing.PriceBook(table);
  store.setPricer(
    (rec) => priceBook.cost(rec),
    (rec) => priceBook.savings(rec),
  );
}

/** Fetches the public price list when ours is over a day old. A failure keeps the prices we have. */
async function refreshPrices(force = false) {
  if (process.env.TOKEN_METER_NO_PRICE_UPDATES) return;
  if (!force && Date.now() - priceBook.table.fetchedAt < PRICE_MAX_AGE_MS) return;
  try {
    const table = await pricing.fetchPrices();
    usePrices(table);
    await fs.promises.writeFile(pricesFile, JSON.stringify(table), { mode: 0o600 });
    push();
  } catch {
    /* offline, or the list changed shape: try again at the next check */
  }
}

// ---------------------------------------------------------------- sources

async function scanLogs(first = false) {
  try {
    const changed = await scanner.scan(
      first
        ? (done, total) => {
            scanning = { done, total };
            if (done % 25 === 0) push();
          }
        : null,
    );
    const lim = scanner.codexLimits;
    if (lim && lim.windows.length && (!providers.openai.asOf || lim.at > providers.openai.asOf)) {
      Object.assign(providers.openai, { plan: lim.plan || providers.openai.plan, windows: lim.windows, asOf: lim.at, error: null });
      push();
    }
    if (changed || first) push();
  } finally {
    if (first) {
      scanning = null;
      push();
    }
  }
}

function readClaudeLimits() {
  let st;
  try {
    st = fs.statSync(claudeLimitsFile);
  } catch {
    return;
  }
  if (st.mtimeMs === claudeLimitsMtime) return;
  claudeLimitsMtime = st.mtimeMs;
  let snap;
  try {
    snap = JSON.parse(fs.readFileSync(claudeLimitsFile, 'utf8'));
  } catch {
    return; // caught mid-write; the next look gets it
  }
  const windows = claude.parseLimits(snap);
  if (!windows.length) return;
  const asOf = Number.isFinite(snap.saved_at) ? snap.saved_at * 1000 : st.mtimeMs;
  if (providers.anthropic.asOf && asOf <= providers.anthropic.asOf) return;
  providers.anthropic.windows = mergeWindows(providers.anthropic.windows, windows, { keepMissing: true });
  providers.anthropic.asOf = asOf;
  recordCapacity();
}

async function readClaudeAccount() {
  const bin = codex.findProgram('claude');
  if (!bin) {
    if (!providers.anthropic.windows.length) providers.anthropic.error = 'Claude Code is not installed';
    return push();
  }
  try {
    const acct = await claude.readAccount({ bin });
    Object.assign(providers.anthropic, { windows: acct.windows, asOf: Date.now(), error: null });
  } catch (err) {
    providers.anthropic.error = err.message;
  }
  recordCapacity();
}

async function readClaudePlan() {
  const plan = await claude.readPlan({ bin: codex.findProgram('claude') });
  if (plan && plan !== providers.anthropic.plan) {
    providers.anthropic.plan = plan;
    push();
  }
}

async function readCodexAccount() {
  try {
    const acct = await codex.readAccount();
    Object.assign(providers.openai, { plan: acct.plan, windows: acct.windows, resetCredits: acct.resetCredits, asOf: Date.now(), error: null });
    if (acct.daily.length) providers.openai.daily = acct.daily;
  } catch (err) {
    providers.openai.error = err.message;
  }
  recordCapacity();
}

async function readGrok() {
  providers.grok.signedIn = grok.signedIn();
  if (!providers.grok.signedIn) return push();
  try {
    const usage = await grok.fetchUsage();
    Object.assign(providers.grok, { plan: usage.plan, windows: usage.windows, products: usage.products, asOf: Date.now(), error: null });
    recordCapacity();
  } catch (err) {
    providers.grok.error = err.message;
    if (err.needsLogin) {
      grok.logout();
      providers.grok.signedIn = false;
    }
  }
  push();
}

async function grokSignIn() {
  if (providers.grok.signIn) return;
  providers.grok.error = null;
  providers.grok.signIn = { url: null, code: null };
  push();
  try {
    await grok.login(({ url, code }) => {
      providers.grok.signIn = { url, code };
      push();
      if (/^https:\/\//.test(url)) shell.openExternal(url);
    });
    providers.grok.signIn = null;
    await readGrok();
  } catch (err) {
    providers.grok.signIn = null;
    if (!/cancelled/.test(err.message)) providers.grok.error = err.message;
    push();
  }
}

async function readAntigravityAccount() {
  try {
    const acct = await antigravity.readAccount({ daemonDirs: antigravityDaemonDirs });
    if (!acct) {
      if (!providers.antigravity.windows.length) providers.antigravity.error = null;
    } else {
      Object.assign(providers.antigravity, {
        plan: acct.plan || providers.antigravity.plan,
        windows: acct.windows.length ? acct.windows : providers.antigravity.windows,
        asOf: Date.now(),
        error: null,
      });
    }
  } catch (err) {
    providers.antigravity.error = err.message;
  }
  recordCapacity();
}

// ---------------------------------------------------------------- other machines

function loadMachines() {
  try {
    const list = JSON.parse(fs.readFileSync(machinesFile, 'utf8'));
    machines = (Array.isArray(list) ? list : [])
      .filter((m) => m && remote.validHost(m.host) && remote.validNode(m.node ?? null))
      .map((m) => ({
        host: m.host,
        node: m.node || null,
        users: (Array.isArray(m.users) ? m.users : []).filter((u) => u && remote.validUser(u)),
        lastT: m.lastT && typeof m.lastT === 'object' ? m.lastT : {},
        at: Number(m.at) || null,
        error: null,
        count: Number(m.count) || 0,
      }));
  } catch {
    machines = [];
  }
}

function saveMachines() {
  const list = machines.map(({ host, node, users, lastT, at, count }) => ({ host, node, users, lastT, at, count }));
  fs.promises.writeFile(machinesFile, JSON.stringify(list, null, 2), { mode: 0o600 }).catch(() => {});
}

/** Records from another machine are kept under its name (and user), so removing it removes them. */
const machinePrefix = (host, user = null) => `@${host}/${user ? `${user}/` : ''}`;

async function pullMachine(m) {
  if (m.pulling) return;
  m.pulling = true;
  push();
  const errors = [];
  for (const user of m.users.length ? m.users : [null]) {
    const prefix = machinePrefix(m.host, user);
    const key = user || '';
    try {
      let have = false;
      for (const id of store.records.keys()) {
        if (id.startsWith(prefix)) {
          have = true;
          break;
        }
      }
      // Replies already fetched can still grow (they are logged as they stream), so look back a few hours.
      // With nothing kept from this user (the scan cache was cleared), fetch everything again.
      const last = m.lastT[key] || 0;
      const since = have && last ? last - 6 * 3600 * 1000 : Date.now() - scanner.days * DAY;
      const data = await remote.pull({ host: m.host, user, node: m.node, since });
      for (const row of data.records) {
        const hit = remote.toRecord(row);
        if (!hit) continue;
        store.put(prefix + hit.id, hit.rec);
        if (hit.rec.t > (m.lastT[key] || 0)) m.lastT[key] = hit.rec.t;
      }
    } catch (err) {
      errors.push(user ? `${user}: ${err.message}` : err.message);
    }
  }
  let count = 0;
  const all = machinePrefix(m.host);
  for (const id of store.records.keys()) if (id.startsWith(all)) count++;
  Object.assign(m, { at: Date.now(), error: errors.length ? errors.join(' · ') : null, count, pulling: false });
  saveMachines();
}

/** Fetches every machine's new token counts, one at a time. Passes never overlap. */
function pullMachines() {
  if (!scanned) return Promise.resolve(); // the scan cache must be loaded first, or it would be overwritten
  pullingMachines ??= (async () => {
    for (const m of [...machines]) if (machines.includes(m)) await pullMachine(m);
  })().finally(() => {
    pullingMachines = null;
    recordCapacity();
  });
  return pullingMachines;
}

function addMachine(host, node, users) {
  host = String(host || '').trim();
  node = node ? String(node).trim() : null;
  users = [...new Set(String(users || '').split(/[\s,]+/).filter(Boolean))];
  if (!remote.validHost(host)) throw new Error('Use the name you type after "ssh", such as vps or me@vps');
  if (!remote.validNode(node)) throw new Error('Not a valid path to node');
  const badUser = users.find((u) => !remote.validUser(u));
  if (badUser) throw new Error(`Not a valid user name: ${badUser}`);
  if (machines.some((m) => m.host === host)) throw new Error('Already added');
  const m = { host, node, users, lastT: {}, at: null, error: null, count: 0 };
  machines.push(m);
  saveMachines();
  push();
  pullMachine(m).then(recordCapacity);
}

function removeMachine(host) {
  const i = machines.findIndex((m) => m.host === host);
  if (i < 0) return;
  machines.splice(i, 1);
  store.dropPrefix(machinePrefix(host));
  saveMachines();
  recordCapacity();
}

const refreshAll = () =>
  Promise.allSettled([
    scanLogs(),
    pullMachines(),
    readClaudeAccount(),
    readCodexAccount(),
    readAntigravityAccount(),
    readGrok(),
    readClaudePlan(),
    refreshPrices(),
    Promise.resolve(readClaudeLimits()),
  ]);

// ---------------------------------------------------------------- limit size over time

/** Measures each provider's long limits against the tokens in the logs, after a new limit reading or a minute. */
function recordCapacity() {
  if (!scanned) return push();
  const records = [...store.records.values()];
  for (const [id, p] of Object.entries(providers)) {
    if (p.asOf && p.windows.length) capacity.record(id, p.windows, records, p.asOf, { resetCredits: p.resetCredits ?? null });
  }
  push();
}

// ---------------------------------------------------------------- alerts and menu bar

function loadAlerts() {
  try {
    seenAlerts = new Set(JSON.parse(fs.readFileSync(alertsFile, 'utf8')).slice(-200));
  } catch {
    seenAlerts = new Set();
  }
}

function checkAlerts() {
  const now = Date.now();
  let fresh = false;
  for (const p of Object.values(providers)) {
    for (const alert of dueAlerts(p.name, p.windows, seenAlerts, now)) {
      fresh = true;
      if (!Notification.isSupported()) continue;
      const left = alert.window.resetsAt ? `Resets ${new Date(alert.window.resetsAt).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}.` : '';
      const note = new Notification({ title: alert.title, body: left });
      note.on('click', showWindow);
      note.show();
    }
  }
  if (fresh) fs.promises.writeFile(alertsFile, JSON.stringify([...seenAlerts]), { mode: 0o600 }).catch(() => {});
}

/** The fullest limit a provider has right now, or null if nothing is known. */
function headline(p) {
  const now = Date.now();
  const live = p.windows.filter((w) => !hasReset(w, now));
  if (!live.length) return p.windows.length ? 0 : null;
  return Math.max(...live.map((w) => w.usedPercent));
}

function updateTray() {
  if (!tray) return;
  const part = (letter, p) => {
    const h = headline(p);
    return `${letter} ${h == null ? '–' : `${Math.floor(h)}%`}`;
  };
  tray.setTitle(`${part('C', providers.anthropic)}  ${part('O', providers.openai)}  ${part('A', providers.antigravity)}  ${part('G', providers.grok)}`);
  const lines = [];
  for (const p of Object.values(providers)) {
    if (!p.windows.length) lines.push({ label: `${p.name}: no limit numbers yet`, enabled: false });
    for (const w of p.windows) {
      const used = hasReset(w, Date.now()) ? 0 : Math.floor(w.usedPercent);
      lines.push({ label: `${p.name} ${w.label.toLowerCase()}: ${used}% used`, enabled: false });
    }
  }
  tray.setContextMenu(
    Menu.buildFromTemplate([
      ...lines,
      { type: 'separator' },
      { label: 'Open Token Meter', click: showWindow },
      { label: 'Refresh now', click: () => refreshAll() },
      { type: 'separator' },
      { label: 'Quit Token Meter', click: () => app.quit() },
    ]),
  );
}

// ---------------------------------------------------------------- window

function showWindow() {
  if (!win || win.isDestroyed()) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1120,
    height: 860,
    minWidth: 720,
    minHeight: 520,
    title: 'Token Meter',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#111110' : '#faf9f7',
    show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.loadFile(pageFile);
  win.once('ready-to-show', () => {
    if (!process.env.TOKEN_METER_SHOT || app.isPackaged) win.show();
  });
  // Closing the window leaves the app running in the menu bar.
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
  });
}

// The window only ever shows the app's own page: no other pages, pop-ups, embedded views or device permissions.
app.on('web-contents-created', (_e, contents) => {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (e) => e.preventDefault());
  contents.on('will-attach-webview', (e) => e.preventDefault());
});

/** Answers a request from the page, and only from the app's own page. */
function handle(channel, fn) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!event.senderFrame || event.senderFrame.url !== pageUrl) throw new Error('Not allowed');
    return fn(...args);
  });
}

handle('state:get', () => snapshot());
handle('refresh', () => refreshAll().then(() => true));
handle('machines:add', (host, node, users) => {
  try {
    addMachine(host, node, users);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});
handle('machines:remove', (host) => removeMachine(String(host)));
handle('grok:sign-in', () => {
  grokSignIn();
});
handle('grok:cancel', () => {
  grok.cancelLogin();
  providers.grok.signIn = null;
  push();
});
handle('grok:sign-out', () => {
  grok.logout();
  Object.assign(providers.grok, { signedIn: false, plan: null, windows: [], products: [], asOf: null, error: null });
  push();
});
handle('grok:open-page', () => {
  const url = providers.grok.signIn && providers.grok.signIn.url;
  if (url && /^https:\/\//.test(url)) shell.openExternal(url);
});

app.on('second-instance', showWindow);
app.on('activate', showWindow);
app.on('window-all-closed', () => {});
app.on('before-quit', () => {
  quitting = true;
  scanner.saveCache();
  capacity.save();
});

app.whenReady().then(async () => {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.chmodSync(dataDir, 0o700); // sign-in and usage files: this user only
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, allow) => allow(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  loadAlerts();
  loadPrices();
  scanner.loadCache();
  capacity.load();
  loadMachines();
  createWindow();
  tray = new Tray(nativeImage.createEmpty());
  tray.setToolTip('Token Meter: share of each limit used (Claude, Codex, Antigravity, Grok)');
  updateTray();

  readClaudeLimits();
  setInterval(readClaudeLimits, CLAUDE_LIMITS_MS);
  readClaudeAccount();
  readCodexAccount();
  readAntigravityAccount();
  readGrok();
  readClaudePlan();
  setInterval(readClaudePlan, PLAN_MS);
  refreshPrices();
  setInterval(refreshPrices, PRICE_CHECK_MS);
  setInterval(() => {
    readClaudeAccount();
    readCodexAccount();
    readAntigravityAccount();
    readGrok();
    pullMachines();
  }, ACCOUNT_MS);
  await scanLogs(true);
  scanner.saveCache();
  scanned = true;
  recordCapacity();
  pullMachines();
  setInterval(() => scanLogs().catch(() => {}), SCAN_MS);
  setInterval(recordCapacity, CAPACITY_MS);
  setInterval(() => {
    scanner.saveCache();
    capacity.save();
  }, SAVE_MS);
  // Countdowns and "has it reset" change with the clock even when no data does.
  setInterval(updateTray, 60 * 1000);

  // The testing aid is left out of built copies of the app.
  if (process.env.TOKEN_METER_SHOT && !app.isPackaged) require('./debug').shoot(win, process.env.TOKEN_METER_SHOT);
});
