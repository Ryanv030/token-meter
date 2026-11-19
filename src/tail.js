'use strict';

const fs = require('fs');

const CHUNK = 4 * 1024 * 1024;
const MAX_LINE = 256 * 1024 * 1024;
const NEWLINE = 0x0a;

/**
 * Reads the whole lines added to a file since `offset` and hands each one to
 * onLine(lineBuffer, lineOffset). The buffer is only valid during the call.
 * Returns the offset just past the last complete line, so a line that is
 * still being written is picked up on the next call.
 */
async function readNewLines(file, offset, onLine) {
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    let pos = offset;
    let carry = null;
    let carryStart = offset;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, CHUNK, pos);
      if (!bytesRead) break;
      const view = buf.subarray(0, bytesRead);
      let start = 0;
      for (;;) {
        const nl = view.indexOf(NEWLINE, start);
        if (nl === -1) break;
        const piece = view.subarray(start, nl);
        if (carry) {
          onLine(Buffer.concat([carry, piece]), carryStart);
          carry = null;
        } else if (piece.length) {
          onLine(piece, pos + start);
        }
        start = nl + 1;
      }
      if (start < bytesRead) {
        const rest = view.subarray(start);
        if (carry) {
          carry = carry.length + rest.length > MAX_LINE ? carry : Buffer.concat([carry, rest]);
        } else {
          carry = Buffer.from(rest);
          carryStart = pos + start;
        }
      }
      pos += bytesRead;
    }
    return carry ? carryStart : pos;
  } finally {
    await fh.close();
  }
}

/** Every file under `dir` (recursively) whose name passes `keep` and that changed after `sinceMs`. */
async function listFiles(dir, keep, sinceMs) {
  const out = [];
  async function walk(d) {
    let entries;
    try {
      entries = await fs.promises.readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = `${d}/${e.name}`;
      if (e.isDirectory()) await walk(full);
      else if (e.isFile() && keep(e.name)) {
        try {
          const st = await fs.promises.stat(full);
          if (st.mtimeMs >= sinceMs) out.push({ file: full, size: st.size, mtimeMs: st.mtimeMs });
        } catch {
          /* removed while we were looking */
        }
      }
    }
  }
  await walk(dir);
  return out;
}

module.exports = { readNewLines, listFiles };
