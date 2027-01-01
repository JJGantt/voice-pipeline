import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { keyboardPromptAt, idleSince, hasCommand, parentIsTmux, wokeSince } from '../src/idle.js';

test('a resumed row is idle from its own start, not from the inherited last turn', () => {
  const row = { started: '2026-12-09T23:32:55Z', active_at: '2026-12-09T01:57:26Z' };
  assert.equal(idleSince(row), Date.parse('2026-12-09T23:32:55Z'));
});

test('a row with a turn after its start is idle from that turn', () => {
  const row = { started: '2026-12-09T10:00:00Z', active_at: '2026-12-09T11:00:00Z' };
  assert.equal(idleSince(row), Date.parse('2026-12-09T11:00:00Z'));
});

test('a row with no turn yet is idle from its start', () => {
  assert.equal(idleSince({ started: '2026-12-09T10:00:00Z', active_at: null }), Date.parse('2026-12-09T10:00:00Z'));
});

test('a row with neither time is never judged idle', () => {
  assert.equal(Date.now() - idleSince({}) >= 1, false);
});

test('a Bash-tool shell under the session counts as a running command', () => {
  const ps = [
    '  200   100 /bin/zsh -c source /Users/j/.claude/shell-snapshots/snapshot-zsh-1-abc.sh 2>/dev/null || true && eval \'sleep 60\'',
    '  300   999 /bin/zsh -c source /Users/j/.claude/shell-snapshots/snapshot-zsh-1-abc.sh && eval \'ls\'',
  ].join('\n');
  assert.equal(hasCommand(ps, 100), true);
  assert.equal(hasCommand(ps, 101), false);
});

test("Claude Code's own git fsmonitor wrapper and tool servers are not a running command", () => {
  const ps = [
    '  201   100 /bin/sh -c exec 3<&0; "$@" & watcher=$!; (read -r _ <&3; kill 0) & stopper=$!; wait $watcher; kill $stopper sh /usr/bin/git -c x=y fsmonitor--daemon run',
    '  202   100 node /Users/j/repos/data-layer/dist/mcp.js',
    '  203   201 /bin/sh -c source /Users/j/.claude/shell-snapshots/snapshot-zsh-1-abc.sh',
  ].join('\n');
  assert.equal(hasCommand(ps, 100), false);
});

test('a session whose parent is the tmux server runs in the background', () => {
  const ps = [
    '   50     1 tmux -u -L desk -f /Users/j/repos/voice-pipeline/orchestrator/tmux.conf',
    '  100    50 /Users/j/.local/bin/claude --model opus',
    '   60     1 /System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal',
    '   61    60 login -pf j',
    '   62    61 -zsh',
    '  200    62 /Users/j/.local/bin/claude --resume abc',
  ].join('\n');
  assert.equal(parentIsTmux(ps, 100), true);
  assert.equal(parentIsTmux(ps, 200), false, 'a session in a Terminal window is on screen');
  assert.equal(parentIsTmux(ps, 999), false, 'an unknown process is never judged in the background');
});

test('a session that started a turn after it was judged idle is not parked', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'idle-')), 't.jsonl');
  fs.writeFileSync(file, '{}\n');
  const idle = { busy: false };
  assert.equal(wokeSince(idle, file, 3), false);
  assert.equal(wokeSince({ busy: true }, file, 3), true);
  assert.equal(wokeSince({ busy: false, waiting: 'permission prompt' }, file, 3), true);
  fs.appendFileSync(file, '{"type":"user"}\n');
  assert.equal(wokeSince(idle, file, 3), true);
});

test('words typed at the keyboard are found in a transcript read in pieces, and each look takes up where the last ended', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'idle-')), 't.jsonl');
  const said = (content, timestamp) => JSON.stringify({ type: 'user', promptSource: 'typed', timestamp, message: { content } }) + '\n';
  const row = { id: 'mac-pieces', transcript_path: file, started: '2026-12-09T10:00:00Z', remote_inputs: ['sent'] };
  fs.writeFileSync(file, said('from before', '2026-12-08T10:00:00Z') + said('sent', '2026-12-09T10:01:00Z').repeat(5));
  assert.equal(await keyboardPromptAt(row, { chunk: 64 }), null);
  const typed = said('typed hére', '2026-12-09T10:05:00Z');
  fs.appendFileSync(file, typed.slice(0, 30));
  assert.equal(await keyboardPromptAt(row, { chunk: 64 }), null, 'half a record is not read yet');
  fs.appendFileSync(file, typed.slice(30));
  assert.equal(await keyboardPromptAt(row, { chunk: 64 }), '2026-12-09T10:05:00Z');
});
