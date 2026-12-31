'use strict';

// Runs on another machine, sent there over SSH by src/remote.js (nothing is
// installed). Reads that machine's Claude Code, Codex, Antigravity and Grok
// logs and prints token counts only: no prompts, replies or file contents.
// It keeps its place in ~/.cache/token-meter so each run reads only what is new.
// Run it by hand with `node src/remote-export.js --since 0` to see what is sent.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { UsageStore } = require('./usage-store');
const { Scanner } = require('./scanner');
const antigravity = require('./sources/antigravity');

async function main(argv) {
  const at = argv.indexOf('--since');
  const since = at >= 0 ? Number(argv[at + 1]) || 0 : 0;
  const home = os.homedir();
  const cacheDir = path.join(process.env.XDG_CACHE_HOME || path.join(home, '.cache'), 'token-meter');
  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const store = new UsageStore();
  const scanner = new Scanner({
    store,
    claudeDir: path.join(process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'projects'),
    codexDir: path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'sessions'),
    grokDir: path.join(process.env.GROK_HOME || path.join(home, '.grok'), 'sessions'),
    antigravityDirs: antigravity.defaultDirs(home),
    cacheFile: path.join(cacheDir, 'scan-cache.json'),
  });
  scanner.loadCache();
  await scanner.scan();
  scanner.saveCache();
  const records = [];
  for (const [id, r] of store.records) if (r.t >= since) records.push([id, r.p, r.m, r.t, r.i, r.cw, r.cr, r.o, r.w1 || 0]);
  process.stdout.write(JSON.stringify({ v: 1, host: os.hostname(), at: Date.now(), records }));
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  });
}

module.exports = { main };
