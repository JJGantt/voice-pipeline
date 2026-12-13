// What a session still has running in the background: discover.js backgroundAgents / backgroundOf.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backgroundAgents, backgroundOf, shellCommand, backgroundHolds, BACKGROUND_HUNG_MS } from '../src/discover.js';

function conversation(agents) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-'));
  const transcript = path.join(root, 'conv.jsonl');
  fs.writeFileSync(transcript, '');
  const dir = path.join(root, 'conv', 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  for (const [i, a] of agents.entries()) {
    const file = path.join(dir, `agent-${i}.meta.json`);
    fs.writeFileSync(file, JSON.stringify(a.meta));
    if (a.mtime) fs.utimesSync(file, a.mtime / 1000, a.mtime / 1000);
  }
  return transcript;
}

test('a background agent with no end recorded is running; a finished, stopped or foreground one is not', () => {
  const t = conversation([
    { meta: { description: 'Build the tool', requestShape: 'background' } },
    { meta: { description: 'Done', requestShape: 'background', finished: true } },
    { meta: { description: 'Stopped', requestShape: 'background', stoppedByUser: true } },
    { meta: { description: 'Inline', requestShape: 'foreground' } },
  ]);
  assert.deepEqual(backgroundAgents(t, Date.now() - 60000), ['Build the tool']);
});

test('an agent record older than the process was left by a process that died with it in flight', () => {
  const start = Date.now() - 60000;
  const t = conversation([{ meta: { description: 'Orphan', requestShape: 'background' }, mtime: start - 3600000 }]);
  assert.deepEqual(backgroundAgents(t, start), []);
});

test('no subagents directory, no transcript or no process start is nothing running', () => {
  assert.deepEqual(backgroundAgents(path.join(os.tmpdir(), 'nope.jsonl'), Date.now()), []);
  assert.deepEqual(backgroundAgents(null, Date.now()), []);
  assert.deepEqual(backgroundAgents(conversation([{ meta: { requestShape: 'background' } }]), null), []);
});

test('backgroundOf: a shell is the process record saying so; no record (or Codex) is nothing', async () => {
  const t = conversation([{ meta: { description: 'A', requestShape: 'background' } }]);
  const since = Date.now() - 60000;
  // A pid with no shells under it: the record still says one is running, with nothing to name it by.
  assert.deepEqual(await backgroundOf({ shell: true, recordStartedAt: since, recordPid: 999999 }, t), { bg_agents: ['A'], bg_shell: true, bg_shells: null });
  assert.deepEqual(await backgroundOf({ shell: false, recordStartedAt: since }, conversation([])), { bg_agents: null, bg_shell: false, bg_shells: null });
  assert.deepEqual(await backgroundOf(null, t), { bg_agents: null, bg_shell: false, bg_shells: null });
  assert.deepEqual(await backgroundOf({ busy: false }, t), { bg_agents: null, bg_shell: false, bg_shells: null });
});

test('shellCommand reads the command out of the wrapper Claude Code runs it in', () => {
  const wrap = (c) => `/bin/zsh -c source /x.sh 2>/dev/null || true && eval '${c}' < /dev/null && pwd -P >| /tmp/claude-ab-cwd`;
  assert.equal(shellCommand(wrap('fly deploy -a hub')), 'fly deploy -a hub');
  assert.equal(shellCommand(wrap(`grep -q '"'"'a b'"'"' f`)), "grep -q 'a b' f");
  // A command reading its own stdin is wrapped without `< /dev/null`, and ps prints its newlines as \\012.
  const heredoc = `/bin/zsh -c source /x.sh && eval 'python3 - <<'"'"'EOF'"'"'\\012print(1)\\012EOF' && pwd -P >| /tmp/claude-ab-cwd`;
  assert.equal(shellCommand(heredoc), "python3 - <<'EOF'\nprint(1)\nEOF");
  assert.equal(shellCommand('node /x/mcp.js'), null);
});

test('background work keeps an idle session resident only until it has been quiet long enough to be hung', () => {
  assert.equal(backgroundHolds(0), true);
  assert.equal(backgroundHolds(60 * 60 * 1000), true, 'an hour-long job is still real work');
  assert.equal(backgroundHolds(BACKGROUND_HUNG_MS - 1), true);
  assert.equal(backgroundHolds(BACKGROUND_HUNG_MS), false);
  assert.equal(backgroundHolds(36 * 3600 * 1000), false, 'a loop polling for a file nothing will write');
  assert.equal(backgroundHolds(NaN), true, 'an unknown idle time never parks');
});

test('the hung limit sits well past the idle reapers own limits', () => {
  assert.ok(BACKGROUND_HUNG_MS >= 4 * 3600 * 1000);
});
