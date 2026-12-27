import { PROJECTS } from './tmpProjects.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { scanRegistry } from '../src/sessions.js';
import { projectDir } from '../src/transcripts.js';

const put = (project, id, cwd, at) => {
  const f = path.join(PROJECTS, project, `${id}.jsonl`);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ cwd }) + '\n');
  fs.utimesSync(f, at, at);
};

test('an id under two project directories is one row, from the newest file, and does not use up a slot', async () => {
  put('a', 'moved', '/a', 100);
  put('b', 'moved', '/b', 300);
  put('a', 'other', '/a', 200);
  put('a', 'oldest', '/a', 50);
  const rows = await scanRegistry(2);
  assert.deepEqual(rows.map((r) => [r.id, r.cwd]), [['moved', '/b'], ['other', '/a']]);
});

test('transcripts a test writes go to the throwaway directory', () => {
  assert.ok(projectDir('/x').startsWith(PROJECTS + path.sep));
});
