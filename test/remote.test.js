'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const remote = require('../src/remote');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'token-meter-remote-'));

/** A stand-in for ssh: checks the options come first, then runs the remote command here with a fake home. */
function fakeSsh(home) {
  const file = path.join(tmp(), 'ssh');
  fs.writeFileSync(
    file,
    `#!/bin/sh
while [ "$1" != "--" ]; do shift; done
shift
host="$1"; shift
[ "$host" = "vps" ] || { echo "ssh: Could not resolve hostname $host" >&2; exit 255; }
export HOME="${home}" XDG_CACHE_HOME="${home}/.cache" PATH="${path.dirname(process.execPath)}:$PATH"
unset CLAUDE_CONFIG_DIR CODEX_HOME GROK_HOME
eval "$1"
`,
    { mode: 0o755 },
  );
  return file;
}

function fakeHome() {
  const home = tmp();
  const dir = path.join(home, '.claude', 'projects', 'proj');
  fs.mkdirSync(dir, { recursive: true });
  const t = new Date(Date.now() - 3600 * 1000).toISOString();
  const line = (id, out) =>
    JSON.stringify({
      type: 'assistant',
      timestamp: t,
      message: { id, model: 'claude-fable-5-2', content: [{ type: 'text', text: 'SECRET PROMPT TEXT' }], usage: { input_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: out } },
    });
  fs.writeFileSync(path.join(dir, 's.jsonl'), `${line('msg_1', 10)}\n${line('msg_1', 40)}\n${line('msg_2', 7)}\n`);
  return home;
}

test('pulls token counts from another machine with the bundled script, and nothing else', async () => {
  const home = fakeHome();
  const data = await remote.pull({ host: 'vps', since: 0, ssh: fakeSsh(home) });
  assert.equal(data.v, 1);
  const byId = Object.fromEntries(data.records.map((r) => [r[0], r]));
  assert.deepEqual(Object.keys(byId).sort(), ['a:msg_1', 'a:msg_2']);
  assert.equal(byId['a:msg_1'][7], 40); // the fullest copy of a streamed reply
  assert.doesNotMatch(JSON.stringify(data), /SECRET/);
  // It keeps its place there, so the next run reads only what is new.
  assert.ok(fs.existsSync(path.join(home, '.cache', 'token-meter', 'scan-cache.json')));
  const later = await remote.pull({ host: 'vps', since: Date.now(), ssh: fakeSsh(home) });
  assert.equal(later.records.length, 0);
});

test('a machine that cannot be reached says why', async () => {
  await assert.rejects(remote.pull({ host: 'nope', ssh: fakeSsh(tmp()) }), /Host not found/);
});

test('hosts and node paths that could be read as options or shell are refused', async () => {
  for (const bad of ['-oProxyCommand=sh', 'vps;rm -rf ~', 'a b', '', '$(id)', "vps'"]) assert.equal(remote.validHost(bad), false, bad);
  for (const good of ['vps', 'me@vps', 'vps.tail1234.ts.net', 'my_box-2']) assert.equal(remote.validHost(good), true, good);
  assert.equal(remote.validNode('/home/me/.nvm/versions/node/v22.1.0/bin/node'), true);
  assert.equal(remote.validNode('node; id'), false);
  await assert.rejects(remote.pull({ host: '-oProxyCommand=id' }), /Not a valid SSH host/);
});

test('records from another machine are checked before use', () => {
  assert.deepEqual(remote.toRecord(['a:1', 'anthropic', 'claude-fable-5-2', 5, 1, 2, 3, 4, 0]), {
    id: 'a:1',
    rec: { p: 'anthropic', m: 'claude-fable-5-2', t: 5, i: 1, cw: 2, cr: 3, o: 4, w1: 0 },
  });
  assert.equal(remote.toRecord(['a:1', 'evil', 'm', 5, 1, 2, 3, 4]), null);
  assert.equal(remote.toRecord(['a:1', 'anthropic', 'm', 'soon', 1, 2, 3, 4]), null);
  assert.equal(remote.toRecord(['a:1', 'anthropic', 'm', 5, -9, 'x', 3, 4]).rec.i, 0);
});

test('reading another user goes through sudo with no prompt, and user names are checked', () => {
  assert.match(remote.remoteCommand(0, null, 'ci'), /^sudo -n -H -u ci sh -c '/);
  assert.match(remote.remoteCommand(0), /^sh -c 'cd "\$HOME"/);
  for (const bad of ['root;id', '-u', 'Tpd', 'a b', '$(id)']) assert.equal(remote.validUser(bad), false, bad);
  for (const good of ['ci', 'agent', 'build_bot-2']) assert.equal(remote.validUser(good), true, good);
  assert.match(remote.explain('sudo: a password is required\n', 1), /without a password/);
});
