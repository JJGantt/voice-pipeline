import './tmpProjects.js';   // first: keeps mirrorDown out of the real ~/.claude/projects
import test from 'node:test';
import assert from 'node:assert/strict';
import { unmarkMoveInterrupt } from '../src/mirror.js';

const rec = (o) => JSON.stringify(o);
const REJECT = "The user doesn't want to proceed with this tool use. The tool use was rejected. STOP what you are doing and wait for the user to tell you how to proceed.";

test('rewrites the interrupt the move left on the cut-off turn', () => {
  const text = [
    rec({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } }),   // the user's, earlier
    rec({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash' }] } }),
    rec({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: REJECT, is_error: true }] },
          toolUseResult: 'User rejected tool use' }),
    rec({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } }),
    rec({ type: 'file-history-snapshot' }),
    '',
  ].join('\n');
  const out = unmarkMoveInterrupt(text).split('\n');
  assert.equal(out[0], text.split('\n')[0]);
  const result = JSON.parse(out[2]);
  assert.match(result.message.content[0].content, /moved from the Pi to the Mac/);
  assert.doesNotMatch(out[2], /STOP|rejected tool use/);
  assert.equal(result.message.content[0].tool_use_id, 't1');
  assert.match(JSON.parse(out[3]).message.content[0].text, /move from the Pi, not by Jared/);
  assert.equal(out.at(-1), '');
});

test('finds the interrupt behind a turn a queued notification started after the C-c', () => {
  // Fly, 2026-12-03: C-c cut off transfer_session, three finished background tasks were queued, and the
  // process answered them with one more turn ("I've stopped and haven't moved") before it exited.
  const text = [
    rec({ type: 'user', message: { content: 'move yourself to the Mac' } }),
    rec({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'mcp__data__transfer_session' }] } }),
    rec({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: REJECT, is_error: true }] },
          toolUseResult: 'User rejected tool use' }),
    rec({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } }),
    rec({ type: 'user', message: { content: '<task-notification>\n<task-id>b1</task-id>\n</task-notification>' } }),
    rec({ type: 'assistant', message: { content: [{ type: 'text', text: "I've stopped and haven't moved." }] } }),
    rec({ type: 'system', subtype: 'turn_duration' }),
  ].join('\n');
  const out = unmarkMoveInterrupt(text, { from: 'fly', to: 'mac' }).split('\n');
  assert.match(JSON.parse(out[2]).message.content[0].content, /moved from Fly to the Mac/);
  assert.equal(JSON.parse(out[2]).toolUseResult, JSON.parse(out[2]).message.content[0].content);
  assert.match(JSON.parse(out[3]).message.content[0].text, /move from Fly, not by Jared/);
  assert.equal(out[0], text.split('\n')[0]);
});

test('leaves an interrupt the session answered without a notification, or one before a typed prompt', () => {
  const answered = [
    rec({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } }),
    rec({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok, stopping' }] } }),
  ].join('\n');
  assert.equal(unmarkMoveInterrupt(answered), answered);
  const typed = [
    rec({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } }),
    rec({ type: 'user', message: { content: 'actually do the other thing' } }),
  ].join('\n');
  assert.equal(unmarkMoveInterrupt(typed), typed);
});

test('leaves a transcript with no trailing interrupt untouched', () => {
  const text = [
    rec({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: REJECT }] } }),
    rec({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }),
  ].join('\n') + '\n';
  assert.equal(unmarkMoveInterrupt(text), text);
});

// ---- mirrorUp: whole lines only, one upload at a time per conversation ----
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mirrorUp, assemble, mirrorDown, mirrorCompact, cuts } from '../src/mirror.js';

function stubStorage() {
  const parts = new Map();   // offset -> bytes
  const puts = [];           // offsets uploaded, in order
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const m = /\/(\d{12})\.part$/.exec(String(url));
    if (init.method === 'POST' && m) {
      await new Promise((r) => setTimeout(r, 5));   // an upload is not instant
      parts.set(Number(m[1]), Buffer.from(init.body));
      puts.push(Number(m[1]));
      return new Response('{}', { status: 200 });
    }
    if (m) return new Response(parts.get(Number(m[1])), { status: 200 });   // a download
    if (init.method === 'DELETE') {
      for (const p of JSON.parse(init.body).prefixes) parts.delete(Number(/(\d{12})\.part$/.exec(p)[1]));
      return new Response('[]', { status: 200 });
    }
    if (/\/object\/list\//.test(String(url))) {
      const names = [...parts].map(([o, b]) => ({ name: `${String(o).padStart(12, '0')}.part`, metadata: { size: b.length } }));
      return new Response(JSON.stringify(names), { status: 200 });
    }
    return new Response('[]', { status: 200 });
  };
  return { parts, puts, real, restore: () => { globalThis.fetch = real; } };
}
const tmpFile = (text) => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-')), 't.jsonl');
  fs.writeFileSync(f, text);
  return f;
};

test('mirrorUp uploads only whole lines and returns the byte after the last newline', async () => {
  const s = stubStorage();
  try {
    const f = tmpFile('{"a":1}\n{"b":2}\n{"c":');
    assert.equal(await mirrorUp('conv-cut', f, 0), 16);
    assert.equal(s.parts.get(0).toString(), '{"a":1}\n{"b":2}\n');
    fs.appendFileSync(f, '3}\n');
    assert.equal(await mirrorUp('conv-cut', f, 16), 24);
    assert.equal(s.parts.get(16).toString(), '{"c":3}\n');
  } finally { s.restore(); }
});

test('a line still being written with no newline yet uploads nothing', async () => {
  const s = stubStorage();
  try {
    const f = tmpFile('{"half":');
    assert.equal(await mirrorUp('conv-half', f, 0), null);
    assert.equal(s.parts.size, 0);
  } finally { s.restore(); }
});

test('an upload the network cut says why on a second line, and the next one sends the same bytes', async () => {
  const s = stubStorage();
  try {
    const f = tmpFile('{"a":1}\n');
    const stub = globalThis.fetch;
    const cut = (cause) => { globalThis.fetch = async (url, init) => {
      if (/\.part$/.test(String(url))) throw Object.assign(new TypeError('fetch failed'), { cause });
      return stub(url, init);
    }; };
    cut(Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' }));
    await assert.rejects(mirrorUp('conv-cut', f, 0), (e) => {
      const [first, detail] = e.message.split('\n');
      assert.equal(first, 'fetch failed');   // what the responder's watch is keyed on
      assert.match(detail, /^mirror compact: cause ETIMEDOUT read ETIMEDOUT; 8 bytes, after \d+ ms; no connection made; try 3 of 3$/);
      return true;
    });
    cut(undefined);
    await assert.rejects(mirrorUp('conv-cut', f, 0), /\nmirror compact: cause none given; 8 bytes/);
    globalThis.fetch = stub;
    assert.equal(await mirrorUp('conv-cut', f, 0), 8);
    assert.equal(s.parts.get(0).toString(), '{"a":1}\n');
  } finally { s.restore(); }
});

test('an upload whose connection the far end closes is sent again at once, and the drop is counted', async () => {
  const stub = stubStorage();
  const stubbed = globalThis.fetch;
  let got = 0;
  const server = http.createServer((req, res) => {
    if (++got === 1) return req.socket.destroy();   // closed under the upload, with no answer
    req.resume().on('end', () => res.end('{}'));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const warned = [];
  const warn = console.warn;
  console.warn = (...a) => warned.push(a.join(' '));
  globalThis.fetch = (url, init) => (/\.part$/.test(String(url))
    ? stub.real(`http://127.0.0.1:${server.address().port}${new URL(url).pathname}`, init) : stubbed(url, init));
  try {
    assert.equal(await mirrorUp('conv-dropped', tmpFile('{"a":1}\n'), 0), 8);
    assert.equal(got, 2);
    assert.equal(warned.length, 1);
    const [first, detail] = warned[0].split('\n');
    assert.equal(first, '[mirror] a storage request got no answer, sending it again: fetch failed');
    assert.match(detail, /^mirror compact: cause \S.*; 8 bytes, after \d+ ms; request 1 on a connection opened 0 s ago$/);
  } finally { console.warn = warn; stub.restore(); server.closeAllConnections(); server.close(); }
});

test('two uploads from the same stale offset do not overlap: the second starts where the first ended', async () => {
  const s = stubStorage();
  try {
    const f = tmpFile('{"a":1}\n');
    const first = mirrorUp('conv-race', f, 0);
    fs.appendFileSync(f, '{"b":2}\n');
    const second = mirrorUp('conv-race', f, 0);   // the tick, reading a row the watcher had not updated
    const [a, b] = await Promise.all([first, second]);
    assert.ok(a > 0 && b === 16);
    const whole = assemble([...s.parts].sort((x, y) => x[0] - y[0]).map(([at, buf]) => ({ at, buf })));
    assert.equal(whole.toString(), '{"a":1}\n{"b":2}\n');
    // Nothing new: the reach is still reported to a caller whose row is behind it.
    assert.equal(await mirrorUp('conv-race', f, 8), 16);
  } finally { s.restore(); }
});

test('assemble keeps only what an overlapping part adds', () => {
  const p = (at, t) => ({ at, buf: Buffer.from(t) });
  assert.equal(assemble([p(0, 'aaaa'), p(2, 'aabbb'), p(7, 'c')]).toString(), 'aaaabbbc');
  assert.equal(assemble([p(0, 'aaaa'), p(1, 'aa')]).toString(), 'aaaa');
});

test('past 20 parts the mirror is folded into one part holding the whole transcript', async () => {
  const s = stubStorage();
  try {
    const lines = [];
    const f = tmpFile('');
    let at = 0;
    for (let i = 0; i < 25; i++) {
      const l = `{"turn":${i}}\n`;
      lines.push(l);
      fs.appendFileSync(f, l);
      at = await mirrorUp('conv-compact', f, at);
    }
    // Compacted at the 20th part; five more appended after it.
    assert.equal(s.parts.size, 6);
    assert.equal(s.parts.get(0).toString(), lines.slice(0, 20).join(''));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-down-'));
    const out = await mirrorDown('conv-compact', dir);
    try { assert.equal(fs.readFileSync(out, 'utf8'), lines.join('')); }
    finally { fs.rmSync(path.dirname(out), { recursive: true, force: true }); }
  } finally { s.restore(); }
});

test('mirrorCompact folds a stored mirror into one part without changing what it assembles to', async () => {
  const s = stubStorage();
  try {
    s.parts.set(0, Buffer.from('{"a":1}\n'));
    s.parts.set(8, Buffer.from('{"b":2}\n'));
    s.parts.set(16, Buffer.from('{"c":3}\n'));
    assert.equal(await mirrorCompact('conv-stored'), 3);
    assert.deepEqual([...s.parts.keys()], [0]);
    assert.equal(s.parts.get(0).toString(), '{"a":1}\n{"b":2}\n{"c":3}\n');
  } finally { s.restore(); }
});

// ---- no part is larger than the storage file size limit ----

test('cuts never exceeds the cap, ends each part after a newline when it can, and covers every byte', async () => {
  const of = (text) => { const b = Buffer.from(text); return cuts({ read: async (at, len) => b.subarray(at, at + len) }, 0, b.length, 6); };
  const c = await of('aaa\nbb\ncccccccc\nd\n');
  assert.deepEqual(c, [{ at: 0, len: 4 }, { at: 4, len: 3 }, { at: 7, len: 6 }, { at: 13, len: 5 }]);
  // Cuts depend only on the bytes before them: growing the transcript keeps the earlier full parts.
  assert.deepEqual((await of('aaa\nbb\ncccccccc\nd\neeee\n')).slice(0, 3), c.slice(0, 3));
});

test('compacting a long transcript re-reads only the part it sends, and never with a blocking read', async () => {
  const s = stubStorage();
  process.env.MIRROR_MAX_PART = String(1024 * 1024);
  const f = tmpFile('');
  const line = (i) => JSON.stringify({ i, text: 'x'.repeat(1000) }) + '\n';
  fs.writeFileSync(f, Array.from({ length: 8000 }, (_, i) => line(i)).join(''));   // ~8 MB, 8 parts
  const real = { readSync: fs.readSync, open: fs.promises.open };
  let read = 0;
  try {
    let at = await mirrorUp('conv-long', f, 0);
    fs.readSync = () => { throw new Error('a blocking read of the transcript'); };
    fs.promises.open = async (...a) => {
      const fh = await real.open(...a);
      return { close: () => fh.close(), read: async (...r) => { const got = await fh.read(...r); read += got.bytesRead; return got; } };
    };
    let compacted = false;
    for (let i = 0; i < 20 && !compacted; i++) {
      fs.appendFileSync(f, line(9000 + i));
      const before = s.parts.size;
      at = await mirrorUp('conv-long', f, at);
      compacted = s.parts.size < before;
    }
    assert.ok(compacted, 'the small parts were folded');
    // The last part, the 64 KB looked at around each cut, and the tails: not the 8 MB file.
    assert.ok(read < 4 * 1024 * 1024, `read ${read} bytes`);
    fs.readSync = real.readSync;
    const whole = assemble([...s.parts].sort((x, y) => x[0] - y[0]).map(([o, buf]) => ({ at: o, buf })));
    assert.equal(whole.toString(), fs.readFileSync(f, 'utf8'));
  } finally { fs.readSync = real.readSync; fs.promises.open = real.open; delete process.env.MIRROR_MAX_PART; s.restore(); }
});

test('a tail and a compaction past the cap are split into parts no larger than it, and still assemble', async () => {
  const s = stubStorage();
  process.env.MIRROR_MAX_PART = '40';
  try {
    const f = tmpFile('');
    const lines = [];
    let at = 0;
    // One big first upload (a fresh mirror of a long transcript) is split rather than sent whole.
    for (let i = 0; i < 10; i++) { const l = `{"turn":${String(i).padStart(2, '0')}}\n`; lines.push(l); fs.appendFileSync(f, l); }
    at = await mirrorUp('conv-big', f, 0);
    assert.ok([...s.parts.values()].every((b) => b.length <= 40));
    for (let i = 10; i < 40; i++) {
      const l = `{"turn":${String(i).padStart(2, '0')}}\n`;
      lines.push(l);
      fs.appendFileSync(f, l);
      at = await mirrorUp('conv-big', f, at);
    }
    assert.ok([...s.parts.values()].every((b) => b.length <= 40), 'no part over the cap');
    assert.ok(s.parts.size < 20, `compacted to ${s.parts.size} parts`);
    const whole = assemble([...s.parts].sort((x, y) => x[0] - y[0]).map(([o, buf]) => ({ at: o, buf })));
    assert.equal(whole.toString(), lines.join(''));
  } finally { delete process.env.MIRROR_MAX_PART; s.restore(); }
});

test('a compaction writes its parts last offset first and skips full parts already up', async () => {
  const s = stubStorage();
  process.env.MIRROR_MAX_PART = '16';
  try {
    // A stored mirror: two full 16-byte parts from an earlier compaction, then small tails.
    const text = '{"a":"aaaaaaa"}\n{"b":"bbbbbbb"}\n{"c":1}\n{"d":2}\n{"e":3}\n';
    s.parts.set(0, Buffer.from(text.slice(0, 16)));
    s.parts.set(16, Buffer.from(text.slice(16, 32)));
    s.parts.set(32, Buffer.from(text.slice(32, 40)));
    s.parts.set(40, Buffer.from(text.slice(40, 48)));
    s.parts.set(48, Buffer.from(text.slice(48)));
    // Grow it so two new parts are written: the higher offset must land first.
    s.parts.set(56, Buffer.from('{"f":"ffffffffff"}\n'));
    assert.equal(await mirrorCompact('conv-skip'), 6);
    assert.deepEqual(s.puts, [72, 56, 32], 'only parts that changed, highest offset first');
    assert.deepEqual([...s.parts.keys()].sort((a, b) => a - b), [0, 16, 32, 48, 56, 72]);
    const whole = assemble([...s.parts].sort((x, y) => x[0] - y[0]).map(([o, buf]) => ({ at: o, buf })));
    assert.equal(whole.toString(), text + '{"f":"ffffffffff"}\n');
  } finally { delete process.env.MIRROR_MAX_PART; s.restore(); }
});

test('a session resumed from a mirror written on a machine with another home path keeps every byte it adds', async () => {
  const s = stubStorage();
  const { mirrorOffsetAfterDown } = await import('../src/mirror.js');
  try {
    // A home that is not this machine's, and of a different length whichever machine runs the test.
    const foreign = ['/Users/jaredgantt', '/home/jaredgantt', '/data/home'].find((h) => h !== os.homedir() && h.length !== os.homedir().length);
    const there = `{"cwd":"${foreign}/repos/x"}\n{"file":"${foreign}/a","also":"${foreign}/b"}\n`;
    s.parts.set(0, Buffer.from(there.slice(0, 30)));
    s.parts.set(30, Buffer.from(there.slice(30)));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-moved-'));
    const file = await mirrorDown('conv-moved', dir);
    const here = there.split(foreign).join(os.homedir());
    assert.equal(fs.readFileSync(file, 'utf8'), here);
    assert.equal(mirrorOffsetAfterDown('conv-moved', file), 0);
    fs.appendFileSync(file, '{"text":"the follow-up"}\n');
    const at = await mirrorUp('conv-moved', file, mirrorOffsetAfterDown('conv-moved', file));
    assert.equal(at, fs.statSync(file).size);
    fs.appendFileSync(file, '{"text":"and its answer"}\n');
    assert.equal(await mirrorUp('conv-moved', file, at), fs.statSync(file).size);
    const again = await mirrorDown('conv-moved', fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-back-')));
    assert.equal(fs.readFileSync(again, 'utf8'), here + '{"text":"the follow-up"}\n{"text":"and its answer"}\n');
    // Now identical to the mirror: appended to, not replaced.
    assert.equal(mirrorOffsetAfterDown('conv-moved', again), fs.statSync(again).size);
  } finally { s.restore(); }
});

test('localize rewrites the Mac, Pi and Fly homes to this one, whole segments only', async () => {
  const { localize } = await import('../src/mirror.js');
  const here = os.homedir();
  const out = localize('{"a":"/Users/jaredgantt/x","b":"/home/jaredgantt/y","c":"/data/home/repos/z","d":"/data/home","e":"/data/homepage/q"}');
  assert.equal(out, `{"a":"${here}/x","b":"${here}/y","c":"${here}/repos/z","d":"${here}","e":"/data/homepage/q"}`);
});

// ---- the path rewrite, in pieces ----
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { localize, localizedPieces } from '../src/mirror.js';

const HERE = new URL('../src/mirror.js', import.meta.url).href;
const joined = (buf, ...a) => Buffer.concat([...localizedPieces(buf, ...a)].map((p) => p.out)).toString('utf8');

test('a transcript rewritten in pieces is the one rewritten whole, wherever the cuts fall', () => {
  const lines = Array.from({ length: 40 }, (_, i) => rec({ i, cwd: '/home/jaredgantt/repos/x', was: '/Users/jaredgantt/a', says: 'é—🐈'.repeat(i % 7) }));
  for (const text of [lines.join('\n') + '\n', lines.join('\n'), lines[3], '\n\n']) {
    for (const piece of [1, 7, 100, 1000, 1e6]) assert.equal(joined(Buffer.from(text), null, { piece }), localize(text));
  }
});

test('a mid-turn move\'s records at the end are rewritten when the transcript is longer than the tail read for them', () => {
  const old = rec({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
  const end = [
    rec({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash' }] } }),
    rec({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: REJECT, is_error: true }] } }),
  ].join('\n') + '\n';
  const text = `${old}\n`.repeat(50) + end;
  const out = joined(Buffer.from(text), { from: 'mac', to: 'pi' }, { piece: 300, tail: end.length + 20 });
  assert.equal(out, unmarkMoveInterrupt(text, { from: 'mac', to: 'pi' }));
  assert.match(out, /moved from the Mac to the Pi/);
});

test('a transcript over 100 MB is rewritten in a small heap', () => {
  const run = `import { localizedPieces } from ${JSON.stringify(HERE)};
    const line = JSON.stringify({ cwd: '/home/jaredgantt/x', other: '/Users/jaredgantt/x', text: '\u2014'.repeat(20000) }) + '\\n';
    const buf = Buffer.from(line.repeat(Math.ceil(110e6 / Buffer.byteLength(line))));
    let n = 0; for (const { out } of localizedPieces(buf)) n += out.length;
    console.log(buf.length > 100e6 && n > 100e6 ? 'whole' : n);`;
  const out = execFileSync(process.execPath, ['--max-old-space-size=100', '--input-type=module', '-e', run],
    { cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  assert.equal(out.trim(), 'whole');
});
