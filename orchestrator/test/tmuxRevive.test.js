// A tmux server whose socket file was deleted is found and made to recreate it: tmux.js reviveLostSocket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SOCKET, serverPidsIn, reviveLostSocket, _resetRevive } from '../src/tmux.js';

const PS = `
  38719 tmux -u -L desk -f /x/tmux.conf new-session -d -s mac-52457760 -x 200 -y 50 -- /bin/zsh -lic cd x
  40001 tmux new-session -d -s hub-abc -x 200 -y 50 -- bash -lc claude
  40002 /opt/homebrew/bin/tmux -L desk attach -t mac-1
  40003 tmux -L desk new-session -s handrun
  40004 tmux -S /tmp/other new-session -d -s s
  40005 /usr/bin/tmux -L buftest-9 -f /dev/null new-session -d -s t
  40006 node tmux-new-session-d.js
  40007 tmux -u -S /Users/j/.local/state/voice-orchestrator/desk.sock -f /x/tmux.conf new-session -d -s mac-2 -- /bin/zsh
`;

test('servers are told apart by socket, and nothing attached or hand-run matches', () => {
  assert.deepEqual(serverPidsIn(PS, 'desk'), [38719]);
  assert.deepEqual(serverPidsIn(PS, null), [40001]);
  assert.deepEqual(serverPidsIn(PS, 'buftest-9'), [40005]);
  assert.deepEqual(serverPidsIn(PS, '/Users/j/.local/state/voice-orchestrator/desk.sock'), [40007]);
  assert.deepEqual(serverPidsIn(PS, '/tmp/other'), [40004]);
  assert.deepEqual(serverPidsIn('', 'desk'), []);
});

// A socket that never answers, without the real waits.
const deaf = { answers: async () => false, wait: async () => {} };

test('a live server is signalled once, reported as an error, and not again within a minute', async () => {
  _resetRevive();
  const killed = []; const reports = []; let t = 1e6;
  const opts = { ...deaf, ps: async () => PS, kill: (p) => killed.push(p), now: () => t, report: (m) => reports.push(m) };
  assert.deepEqual(await reviveLostSocket('desk', opts), [38719]);
  assert.deepEqual(killed, [38719]);
  assert.match(reports[0], /socket desk \(pid 38719\).*SIGUSR1/);
  t += 30000;
  assert.deepEqual(await reviveLostSocket('desk', opts), []);
  t += 31000;
  assert.deepEqual(await reviveLostSocket('desk', opts), [38719]);
});

test('a server still starting is not signalled or reported, and the caller runs its command again', async () => {
  _resetRevive();
  let asked = 0;
  const opts = { ...deaf, ps: async () => PS, answers: async () => ++asked === 2, kill: () => assert.fail('killed'), report: () => assert.fail('reported') };
  assert.deepEqual(await reviveLostSocket('desk', opts), [38719]);
  assert.equal(asked, 2);
});

test('the client that started a server is not signalled once it has exited', async () => {
  _resetRevive();
  const line = (pid) => `${pid} tmux new-session -d -s hub-a\n`;
  const lists = [line(10) + line(12), line(12)]; const killed = [];
  const opts = { ...deaf, ps: async () => lists.shift(), kill: (p) => killed.push(p), report: () => {} };
  assert.deepEqual(await reviveLostSocket(null, opts), [12]);
  assert.deepEqual(killed, [12]);
});

test('no server running is the normal case: nothing signalled, nothing reported', async () => {
  _resetRevive();
  const reports = [];
  assert.deepEqual(await reviveLostSocket('desk', { ps: async () => 'x', kill: () => assert.fail('killed'), report: (m) => reports.push(m) }), []);
  assert.equal(reports.length, 0);
});

test('the desk socket is in the home folder, out of reach of what clears tmp directories', () => {
  assert.ok(SOCKET.startsWith(os.homedir() + path.sep));
  assert.ok(Buffer.byteLength(SOCKET) < 104, 'macOS caps a socket path at 104 bytes');
});

const hasTmux = (() => { try { execFileSync('tmux', ['-V']); return true; } catch { return false; } })();
for (const kind of ['name', 'path']) {
  test(`a real server (socket by ${kind}) with its socket deleted is reachable again after the revive`, { skip: !hasTmux && 'no tmux' }, async (t) => {
    _resetRevive();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'revive-'));
    const label = kind === 'path' ? path.join(dir, 's') : `revive-${process.pid}`;
    const sock = [kind === 'path' ? '-S' : '-L', label, '-f', '/dev/null'];
    execFileSync('tmux', [...sock, 'new-session', '-d', '-s', 'r']);
    t.after(() => {
      try { execFileSync('tmux', [...sock, 'kill-server']); } catch { /* gone */ }
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const file = execFileSync('tmux', [...sock, 'display-message', '-p', '#{socket_path}'], { encoding: 'utf8' }).trim();
    fs.unlinkSync(file);
    assert.throws(() => execFileSync('tmux', [...sock, 'has-session', '-t', 'r'], { stdio: 'pipe' }));
    const pids = await reviveLostSocket(label, { report: () => {} });
    assert.equal(pids.length, 1);
    execFileSync('tmux', [...sock, 'has-session', '-t', 'r']);
  });
}
