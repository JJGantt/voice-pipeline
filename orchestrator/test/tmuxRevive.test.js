// A tmux server whose socket file was deleted is found and made to recreate it: tmux.js reviveLostSocket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { serverPidsIn, reviveLostSocket, _resetRevive } from '../src/tmux.js';

const PS = `
  38719 tmux -u -L desk -f /x/tmux.conf new-session -d -s mac-52457760 -x 200 -y 50 -- /bin/zsh -lic cd x
  40001 tmux new-session -d -s hub-abc -x 200 -y 50 -- bash -lc claude
  40002 /opt/homebrew/bin/tmux -L desk attach -t mac-1
  40003 tmux -L desk new-session -s handrun
  40004 tmux -S /tmp/other new-session -d -s s
  40005 /usr/bin/tmux -L buftest-9 -f /dev/null new-session -d -s t
  40006 node tmux-new-session-d.js
`;

test('servers are told apart by socket, and nothing attached or hand-run matches', () => {
  assert.deepEqual(serverPidsIn(PS, 'desk'), [38719]);
  assert.deepEqual(serverPidsIn(PS, null), [40001]);
  assert.deepEqual(serverPidsIn(PS, 'buftest-9'), [40005]);
  assert.deepEqual(serverPidsIn('', 'desk'), []);
});

test('a live server is signalled once, reported as an error, and not again within a minute', async () => {
  _resetRevive();
  const killed = []; const reports = []; let t = 1e6;
  const opts = { ps: async () => PS, kill: (p) => killed.push(p), now: () => t, report: (m) => reports.push(m) };
  assert.deepEqual(await reviveLostSocket('desk', opts), [38719]);
  assert.deepEqual(killed, [38719]);
  assert.match(reports[0], /socket desk \(pid 38719\).*SIGUSR1/);
  t += 30000;
  assert.deepEqual(await reviveLostSocket('desk', opts), []);
  t += 31000;
  assert.deepEqual(await reviveLostSocket('desk', opts), [38719]);
});

test('no server running is the normal case: nothing signalled, nothing reported', async () => {
  _resetRevive();
  const reports = [];
  assert.deepEqual(await reviveLostSocket('desk', { ps: async () => 'x', kill: () => assert.fail('killed'), report: (m) => reports.push(m) }), []);
  assert.equal(reports.length, 0);
});

const hasTmux = (() => { try { execFileSync('tmux', ['-V']); return true; } catch { return false; } })();
test('a real server with its socket deleted is reachable again after the revive', { skip: !hasTmux && 'no tmux' }, async (t) => {
  _resetRevive();
  const label = `revive-${process.pid}`;
  const sock = ['-L', label, '-f', '/dev/null'];
  execFileSync('tmux', [...sock, 'new-session', '-d', '-s', 'r']);
  t.after(() => { try { execFileSync('tmux', [...sock, 'kill-server']); } catch { /* gone */ } });
  const path = execFileSync('tmux', [...sock, 'display-message', '-p', '#{socket_path}'], { encoding: 'utf8' }).trim();
  fs.unlinkSync(path);
  assert.throws(() => execFileSync('tmux', [...sock, 'has-session', '-t', 'r'], { stdio: 'pipe' }));
  const pids = await reviveLostSocket(label, { report: () => {} });
  assert.equal(pids.length, 1);
  execFileSync('tmux', [...sock, 'has-session', '-t', 'r']);
});
