import { PROJECTS } from './tmpProjects.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { scanRegistry, metaOf } from '../src/sessions.js';
import { projectDir, linesFrom } from '../src/transcripts.js';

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

const jsonl = (...recs) => recs.map((r) => JSON.stringify(r) + '\n').join('');
const fresh = (name, text) => { const f = path.join(PROJECTS, name); fs.writeFileSync(f, text); return f; };

test('a transcript is read in pieces: whole lines, in order, whatever the piece size cuts through', async () => {
  const text = jsonl({ a: 'é'.repeat(40) }, { b: 1 }, { c: '日本'.repeat(30) }, { d: 2 });
  const f = fresh('pieces.jsonl', text + '{"half":');
  for (const chunk of [1, 7, 64, 1 << 20]) {
    let got = '', end = 0;
    for await (const p of linesFrom(f, 0, { chunk })) {
      assert.equal(p.buf.at(-1), 0x0a);
      got += p.buf.toString('utf8');
      assert.ok(p.end > end);
      end = p.end;
    }
    assert.equal(got, text);
    assert.equal(end, Buffer.byteLength(text), 'a line still being written is left for the next look');
  }
});

test('the newest title and cwd win, wherever in the file they are, and his own name outranks the made one', async () => {
  const f = fresh('meta.jsonl', jsonl({ type: 'ai-title', aiTitle: 'first' }, { cwd: '/old' }, { type: 'ai-title', aiTitle: 'second' },
    ...Array(20).fill({ type: 'user', cwd: '/new' }), { message: 'says "customTitle" and "aiTitle" in words' }));
  assert.deepEqual(await metaOf(f, { chunk: 50 }), { title: 'second', cwd: '/new' });
  fs.appendFileSync(f, jsonl({ type: 'custom-title', customTitle: 'his' }, { type: 'ai-title', aiTitle: 'third' }));
  assert.deepEqual(await metaOf(f, { chunk: 50 }), { title: 'his', cwd: '/new' });
});

test('a second look reads only what was added', async () => {
  const f = fresh('added.jsonl', jsonl({ cwd: '/a' }, { type: 'ai-title', aiTitle: 'one' }));
  await metaOf(f);
  // Changed in place, same size: a look that started over would see it.
  const fd = fs.openSync(f, 'r+'); fs.writeSync(fd, '{"cwd":"/z"}', 0); fs.closeSync(fd);
  fs.appendFileSync(f, jsonl({ type: 'ai-title', aiTitle: 'two' }));
  assert.deepEqual(await metaOf(f), { title: 'two', cwd: '/a' });
});

test('a file replaced or cut short is read again from the start', async () => {
  const f = fresh('swap.jsonl', jsonl({ cwd: '/a' }, { type: 'custom-title', customTitle: 'old' }));
  await metaOf(f);
  fs.renameSync(fresh('swap.part', jsonl({ cwd: '/b' }, { type: 'ai-title', aiTitle: 'a much longer new title' }, { cwd: '/b' })), f);
  assert.deepEqual(await metaOf(f), { title: 'a much longer new title', cwd: '/b' });
  fs.writeFileSync(f, jsonl({ cwd: '/c' }));
  assert.deepEqual(await metaOf(f), { title: null, cwd: '/c' });
});
