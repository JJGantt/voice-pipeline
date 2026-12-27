import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describedIn } from '../src/discover.js';

const call = (command, description) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command, description } }] } });
const quote = (command) => JSON.stringify({ type: 'user', message: { content: 'x' }, note: { command } });
const filler = (n) => JSON.stringify({ type: 'user', message: { content: 'é🐈'.repeat(n) } });

test('a background command is named by its newest Bash call, wherever the chunk edges fall', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'described-'));
  const f = path.join(dir, 't.jsonl');
  const cmd = 'cat <<\'E\'\n"é"\nE';
  fs.writeFileSync(f, [filler(3), call(cmd, 'Old name'), filler(40), call(cmd, 'New name'), filler(9), quote(cmd), call('ls', 'List'), filler(25), ''].join('\n'));
  const readSync = fs.readSync, readFileSync = fs.readFileSync;
  fs.readSync = fs.readFileSync = () => { throw new Error('a blocking read of the transcript'); };
  try {
    for (const chunk of [1, 7, 64, 301, 1e6]) {
      assert.equal(await describedIn(f, cmd, { chunk }), 'New name', `chunk ${chunk}`);
      assert.equal(await describedIn(f, 'ls', { chunk }), 'List');
      assert.equal(await describedIn(f, 'never run', { chunk }), null);
    }
  } finally { Object.assign(fs, { readSync, readFileSync }); fs.rmSync(dir, { recursive: true }); }
});
