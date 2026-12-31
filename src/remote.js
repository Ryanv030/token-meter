'use strict';

// Token counts from other machines (a VPS, a Linux box), fetched over SSH.
// The Mac pipes one self-contained script to `node -` on the other machine,
// so nothing has to be installed there but Node. Only token counts come back.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// What the other machine runs: the log readers, unchanged, and the exporter.
const MODULES = ['tail', 'usage-store', 'scanner', 'sources/claude', 'sources/codex', 'sources/antigravity', 'sources/grok', 'remote-export'];
const PULL_TIMEOUT_MS = 3 * 60 * 1000;
const MAX_OUTPUT = 256 * 1024 * 1024;

// An SSH destination as you would type it: `vps`, `me@vps.tailnet.ts.net`. No
// leading dash, spaces or shell characters, so it can never be read as an option.
const HOST_RE = /^[A-Za-z0-9_][A-Za-z0-9._@-]{0,252}$/;
const NODE_RE = /^[A-Za-z0-9_./~-]{1,200}$/;
// A Linux user name, read on the other machine with `sudo -u`.
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

const validHost = (h) => typeof h === 'string' && HOST_RE.test(h);
const validNode = (n) => n == null || (typeof n === 'string' && NODE_RE.test(n));
const validUser = (u) => u == null || (typeof u === 'string' && USER_RE.test(u));

/** The script sent to the other machine: every module wrapped, with a small require that finds them. */
function bundle(srcDir = __dirname) {
  const parts = MODULES.map((name) => {
    const code = fs.readFileSync(path.join(srcDir, `${name}.js`), 'utf8');
    return `${JSON.stringify(name)}: function (module, exports, require) {\n${code}\n}`;
  });
  return `'use strict';
const __mods = {
${parts.join(',\n')}
};
const __done = {};
const __path = require('path').posix;
function __require(from) {
  return (spec) => {
    if (!spec.startsWith('.')) return require(spec);
    const name = __path.normalize(__path.join(from, spec)).replace(/\\.js$/, '');
    if (__done[name]) return __done[name].exports;
    if (!__mods[name]) throw new Error('Token Meter exporter is missing ' + name);
    const module = { exports: {} };
    __done[name] = module;
    __mods[name](module, module.exports, __require(__path.dirname(name)));
    return module.exports;
  };
}
__require('.')('./remote-export').main(process.argv.slice(2)).catch((err) => {
  process.stderr.write(err.message + '\\n');
  process.exit(1);
});
`;
}

/**
 * The command the other machine's shell runs. Non-interactive SSH sessions
 * often lack the PATH a terminal has (nvm, ~/.local/bin), so common places
 * are added before looking for node.
 */
function remoteCommand(since, node = null, user = null) {
  const bin = node || 'node';
  const setup = [
    // Another user may not be allowed into the login user's home, where the session starts.
    'cd "$HOME" 2>/dev/null || cd /',
    'export PATH="$HOME/.local/bin:$HOME/bin:/usr/local/bin:$PATH"',
    '[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1',
    `command -v ${bin} >/dev/null 2>&1 || { echo "Node is not installed on this machine, or not on PATH" >&2; exit 127; }`,
    `exec ${bin} - --since ${Math.max(0, Math.floor(since))}`,
  ].join('; ');
  // Run as another user on that machine (whose logs these are), through sudo with no password prompt.
  return user ? `sudo -n -H -u ${user} sh -c '${setup}'` : `sh -c '${setup}'`;
}

/** Turns ssh's last words into something a person can act on. */
function explain(stderr, code) {
  const text = String(stderr || '').trim();
  const last = text.split('\n').filter(Boolean).pop() || '';
  if (/a password is required|may not run sudo|not in the sudoers|unknown user|user .* not found/i.test(text)) return `sudo could not switch user without a password: ${last}`;
  if (/Node is not installed/.test(text)) return 'Node is not installed there, or not on PATH. Install Node 18 or newer there, or remove this machine and add it again with the path to node.';
  if (/Could not resolve hostname|Name or service not known|nodename nor servname/i.test(text)) return 'Host not found. Is Tailscale connected?';
  if (/Permission denied|publickey|Host key verification failed/i.test(text)) return `SSH would not log in without a prompt (${last}). Run "ssh <host>" once in Terminal.`;
  if (/timed out|Connection refused|No route to host/i.test(text)) return `Could not reach it: ${last}`;
  return last || `ssh exited with code ${code}`;
}

/**
 * Fetches the token records another machine has from `since` on.
 * Resolves to { host, at, records: [[id, p, m, t, i, cw, cr, o, w1], …] }.
 */
function pull({ host, user = null, node = null, since = 0, script = bundle(), ssh = '/usr/bin/ssh' }) {
  if (!validHost(host)) return Promise.reject(new Error('Not a valid SSH host'));
  if (!validNode(node)) return Promise.reject(new Error('Not a valid path to node'));
  if (!validUser(user)) return Promise.reject(new Error('Not a valid user name'));
  return new Promise((resolve, reject) => {
    const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '--', host, remoteCommand(since, node, user)];
    const child = spawn(ssh, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let size = 0;
    let err = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), PULL_TIMEOUT_MS);
    child.stdout.on('data', (b) => {
      size += b.length;
      if (size > MAX_OUTPUT) child.kill('SIGTERM');
      else out.push(b);
    });
    child.stderr.on('data', (b) => {
      if (err.length < 8000) err += b.toString('utf8');
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (signal) return reject(new Error(size > MAX_OUTPUT ? 'Too much data came back' : 'Timed out'));
      if (code !== 0) return reject(new Error(explain(err, code)));
      let data;
      try {
        data = JSON.parse(Buffer.concat(out).toString('utf8'));
      } catch {
        return reject(new Error('The other machine sent something unreadable'));
      }
      if (!data || !Array.isArray(data.records)) return reject(new Error('The other machine sent something unreadable'));
      resolve(data);
    });
    child.stdin.on('error', () => {}); // ssh can exit before the script is fully written
    child.stdin.end(script);
  });
}

/** One record from another machine, checked field by field before it joins the store. */
function toRecord(row) {
  if (!Array.isArray(row) || row.length < 8) return null;
  const [id, p, m, t, i, cw, cr, o, w1] = row;
  const n = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);
  if (typeof id !== 'string' || typeof p !== 'string' || typeof m !== 'string' || !Number.isFinite(t)) return null;
  if (!['anthropic', 'openai', 'antigravity', 'grok'].includes(p) || id.length > 500 || m.length > 200) return null;
  return { id, rec: { p, m, t, i: n(i), cw: n(cw), cr: n(cr), o: n(o), w1: n(w1) } };
}

module.exports = { pull, bundle, remoteCommand, toRecord, validHost, validNode, validUser, explain };
