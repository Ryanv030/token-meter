'use strict';

const fs = require('fs');
const path = require('path');
const { readNewLines, listFiles } = require('./tail');
const claude = require('./sources/claude');
const codex = require('./sources/codex');
const antigravity = require('./sources/antigravity');
const grok = require('./sources/grok');

const DAY = 24 * 3600 * 1000;
const CACHE_VERSION = 4;

/**
 * Keeps the usage store up to date from the Claude Code, Codex, Antigravity
 * and Grok logs. Each pass only reads what changed since the last one, and
 * the result is cached on disk so a restart does not re-read everything.
 */
class Scanner {
  constructor({ store, claudeDir, codexDir, grokDir = null, antigravityDir = null, antigravityDirs = [], cacheFile = null, days = 30, now = () => Date.now() }) {
    this.store = store;
    this.claudeDir = claudeDir;
    this.codexDir = codexDir;
    this.grokDir = grokDir;
    this.antigravityDirs = [...(antigravityDir ? [antigravityDir] : []), ...(antigravityDirs || [])].filter(Boolean);
    this.cacheFile = cacheFile;
    this.days = days;
    this.now = now;
    this.files = new Map(); // path -> { offset, size, mtimeMs, model, lastTotal }
    this.codexLimits = null; // { at, plan, windows } from the newest session log line
    this.savedVersion = -1;
    this.running = null;
  }

  loadCache() {
    if (!this.cacheFile) return;
    let data;
    try {
      data = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
    } catch {
      return;
    }
    if (!data || data.v !== CACHE_VERSION) return;
    this.store.load(data.records);
    this.store.prune(this.now() - this.days * DAY);
    for (const [file, st] of Object.entries(data.files || {})) this.files.set(file, st);
    this.codexLimits = data.codexLimits || null;
    this.savedVersion = this.store.version;
  }

  saveCache() {
    if (!this.cacheFile || this.savedVersion === this.store.version) return;
    const data = { v: CACHE_VERSION, files: Object.fromEntries(this.files), codexLimits: this.codexLimits, records: this.store.toJSON() };
    const tmp = `${this.cacheFile}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(tmp, this.cacheFile);
      this.savedVersion = this.store.version;
    } catch {
      /* the cache only saves time; the next pass will try again */
    }
  }

  /** One pass over both log folders. Resolves to true if anything changed. Passes never overlap. */
  scan(onProgress) {
    this.running ??= this._scan(onProgress).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  async _scan(onProgress) {
    const cutoff = this.now() - this.days * DAY;
    const before = this.store.version;
    const limitsBefore = this.codexLimits && this.codexLimits.at;
    const [claudeFiles, codexFiles, grokFiles, ...agLists] = await Promise.all([
      listFiles(this.claudeDir, (n) => n.endsWith('.jsonl'), cutoff),
      listFiles(this.codexDir, (n) => n.startsWith('rollout-') && n.endsWith('.jsonl'), cutoff),
      this.grokDir ? listFiles(this.grokDir, (n) => n === 'usage.json', cutoff) : Promise.resolve([]),
      ...this.antigravityDirs.map((dir) => listFiles(dir, (n) => n === 'transcript.jsonl', cutoff)),
    ]);
    const agFiles = [];
    const seenAg = new Set();
    for (const list of agLists) {
      for (const f of list) {
        if (seenAg.has(f.file)) continue;
        seenAg.add(f.file);
        agFiles.push(f);
      }
    }
    const todo = [];
    const alive = new Set();
    for (const [kind, list] of [['claude', claudeFiles], ['codex', codexFiles], ['antigravity', agFiles], ['grok', grokFiles]]) {
      for (const f of list) {
        alive.add(f.file);
        const st = this.files.get(f.file);
        if (!st || st.size !== f.size || st.mtimeMs !== f.mtimeMs) todo.push({ kind, ...f });
      }
    }
    for (const file of this.files.keys()) if (!alive.has(file)) this.files.delete(file);

    let done = 0;
    for (const f of todo) {
      let st = this.files.get(f.file);
      const name = path.basename(f.file);
      const convId = f.kind === 'antigravity' ? antigravity.conversationId(f.file) : null;
      if (!st || f.size < st.offset) {
        // New, or rewritten from the start: read it again from the top.
        if (st && f.kind === 'codex') this.store.dropPrefix(`o:${name}:`);
        if (st && f.kind === 'antigravity') this.store.dropPrefix(`g:${convId}:`);
        st = { offset: 0 };
        this.files.set(f.file, st);
      }
      try {
        if (f.kind === 'claude') {
          st.offset = await readNewLines(f.file, st.offset, (buf) => {
            const hit = claude.parseLine(buf);
            if (hit && hit.rec.t >= cutoff) this.store.put(hit.id, hit.rec);
          });
        } else if (f.kind === 'codex') {
          st.offset = await readNewLines(f.file, st.offset, (buf, at) => {
            const hit = codex.parseLine(buf, st, `o:${name}:${at}`);
            if (!hit) return;
            if (hit.record && hit.record.rec.t >= cutoff) this.store.put(hit.record.id, hit.record.rec);
            if (hit.limits && (!this.codexLimits || hit.at > this.codexLimits.at)) this.codexLimits = { at: hit.at, ...hit.limits };
          });
        } else if (f.kind === 'grok') {
          const text = await fs.promises.readFile(f.file, 'utf8');
          const parsed = grok.parseUsageFile(text, path.basename(path.dirname(f.file)));
          if (parsed) {
            this.store.dropPrefix(`x:${parsed.sessionId}:`);
            for (const hit of parsed.records) if (hit.rec.t >= cutoff) this.store.put(hit.id, hit.rec);
          }
          st.offset = f.size;
        } else {
          st.offset = await readNewLines(f.file, st.offset, (buf, at) => {
            const hit = antigravity.parseLine(buf, convId, at);
            if (hit && hit.rec.t >= cutoff) this.store.put(hit.id, hit.rec);
          });
        }
        st.size = f.size;
        st.mtimeMs = f.mtimeMs;
      } catch {
        /* unreadable right now; the next pass tries again */
      }
      done++;
      if (onProgress) onProgress(done, todo.length);
    }
    this.store.prune(cutoff);
    return this.store.version !== before || (this.codexLimits && this.codexLimits.at) !== limitsBefore;
  }
}

module.exports = { Scanner, DAY };
