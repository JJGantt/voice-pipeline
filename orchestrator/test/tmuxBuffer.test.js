// Text typed into a headless session goes through a tmux paste buffer: tmux.js loadTmuxBuffer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { loadTmuxBuffer } from '../src/tmux.js';

const hasTmux = (() => { try { execFileSync('tmux', ['-V']); return true; } catch { return false; } })();
const sock = ['-L', `buftest-${process.pid}`, '-f', '/dev/null'];

test('a message far over tmux\'s 16 KB command limit lands in the buffer whole', { skip: !hasTmux && 'no tmux' }, async (t) => {
  execFileSync('tmux', [...sock, 'new-session', '-d', '-s', 't']);
  t.after(() => { try { execFileSync('tmux', [...sock, 'kill-server']); } catch { /* gone */ } });
  const text = 'Also, start a new session ✨ '.repeat(2500) + '\nsecond line';
  await loadTmuxBuffer(sock, 'b', text);
  const got = execFileSync('tmux', [...sock, 'show-buffer', '-b', 'b'], { encoding: 'utf8', maxBuffer: 1 << 24 });
  assert.equal(got, text);
});

test('a tmux that cannot take the buffer rejects with its own error', { skip: !hasTmux && 'no tmux' }, async () => {
  await assert.rejects(loadTmuxBuffer(['-S', '/nonexistent/socket'], 'b', 'hi'), /load-buffer exited/);
});
