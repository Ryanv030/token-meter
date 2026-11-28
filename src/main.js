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
// Tokens the Codex account used that this Mac's logs do not show (another computer, mostly).

const dataDir = app.getPath('userData');
const claudeLimitsFile = path.join(dataDir, 'claude-limits.json');
const alertsFile = path.join(dataDir, 'alerts.json');
const pricesFile = path.join(dataDir, 'prices.json');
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

let win;
let tray;
let quitting = false;
let pushTimer = null;
let scanning = null; // { done, total } during the first read of the logs
let claudeLimitsMtime = 0;
let seenAlerts = new Set();
let priceBook = new pricing.PriceBook(null);

const providers = {
  anthropic: { name: 'Claude', plan: null, windows: [], asOf: null, error: null },
  openai: { name: 'Codex', plan: null, windows: [], asOf: null, error: null, resetCredits: null, daily: [] },
  antigravity: { name: 'Antigravity', plan: null, windows: [], asOf: null, error: null },
  grok: { name: 'Grok', plan: null, windows: [], asOf: null, error: null, products: [], signedIn: false, signIn: null },
};

// ---------------------------------------------------------------- state

function snapshot() {
  const prices = { source: priceBook.table.source, fetchedAt: priceBook.table.fetchedAt };
  return { at: Date.now(), scanning, providers, rows: store.rows(), savings: store.savingsRows(), days: scanner.days, prices };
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
  push();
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
  push();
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
  push();
}

async function readGrok() {
  providers.grok.signedIn = grok.signedIn();
  if (!providers.grok.signedIn) return push();
  try {
    const usage = await grok.fetchUsage();
    Object.assign(providers.grok, { plan: usage.plan, windows: usage.windows, products: usage.products, asOf: Date.now(), error: null });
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
  push();
}

const refreshAll = () =>
  Promise.allSettled([
    scanLogs(),
    readClaudeAccount(),
    readCodexAccount(),
    readAntigravityAccount(),
    readGrok(),
    readClaudePlan(),
    refreshPrices(),
    Promise.resolve(readClaudeLimits()),
  ]);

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
  ipcMain.handle(channel, (event) => {
    if (!event.senderFrame || event.senderFrame.url !== pageUrl) throw new Error('Not allowed');
    return fn();
  });
}

handle('state:get', () => snapshot());
handle('refresh', () => refreshAll().then(() => true));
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
});

app.whenReady().then(async () => {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.chmodSync(dataDir, 0o700); // sign-in and usage files: this user only
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, allow) => allow(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  loadAlerts();
  loadPrices();
  scanner.loadCache();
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
  }, ACCOUNT_MS);
  await scanLogs(true);
  scanner.saveCache();
  setInterval(() => scanLogs().catch(() => {}), SCAN_MS);
  setInterval(() => scanner.saveCache(), SAVE_MS);
  // Countdowns and "has it reset" change with the clock even when no data does.
  setInterval(updateTray, 60 * 1000);

  // The testing aid is left out of built copies of the app.
  if (process.env.TOKEN_METER_SHOT && !app.isPackaged) require('./debug').shoot(win, process.env.TOKEN_METER_SHOT);
});
