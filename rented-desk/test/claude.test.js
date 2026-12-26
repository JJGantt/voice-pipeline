// How claude is started there and what is read back from it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import { claudeArgs, claudeEnv, readEvent, starter } from '../claude.js';

const sandbox = fs.readFileSync(new URL('../sandbox.sb', import.meta.url), 'utf8');
const settings = JSON.parse(fs.readFileSync(new URL('../settings.json', import.meta.url), 'utf8'));

test('no MCP server reaches it, and permissions are a list rather than skipped', () => {
  const a = claudeArgs({ session: 's', model: 'opus', note: 'n' });
  assert.ok(a.includes('--strict-mcp-config'));
  assert.ok(!a.some((x) => /dangerous|bypass|mcp-config=|--mcp-config$/.test(x)));
  assert.equal(claudeEnv({ home: '/Users/jared', session: 's', gitBin: '/g/bin/git' }).ENABLE_CLAUDEAI_MCP_SERVERS, 'false');
  const tools = a[a.indexOf('--tools') + 1].split(',');
  for (const t of ['RemoteTrigger', 'SendMessage', 'PushNotification', 'CronCreate', 'SavePlugin']) assert.ok(!tools.includes(t), t);
  assert.ok(!settings.permissions.allow.some((x) => x.startsWith('mcp__')));
});
test('a resumed session resumes and a new one takes the id it is given', () => {
  assert.equal(claudeArgs({ session: 's', model: 'opus', note: '' })[claudeArgs({ session: 's', model: 'opus', note: '' }).indexOf('s') - 1], '--session-id');
  const r = claudeArgs({ session: 's', model: 'opus', resume: true, note: '' });
  assert.equal(r[r.indexOf('s') - 1], '--resume');
});
test('nothing in the host\'s own environment reaches a session', () => {
  process.env.OPS_TOKEN = 'secret'; process.env.SUPABASE_SVC_PASSWORD = 'secret';
  assert.ok(!Object.values(claudeEnv({ home: '/Users/jared', session: 's', gitBin: '/g/bin/git' })).includes('secret'));
  delete process.env.OPS_TOKEN; delete process.env.SUPABASE_SVC_PASSWORD;
});
test('the git it finds first is the installed one, not Apple\'s stand-in', () => {
  assert.equal(claudeEnv({ home: '/Users/jared', session: 's', gitBin: '/g/bin/git' }).PATH.split(':')[0], '/g/bin');
});
test('the sandbox closes his messages, contacts and the host\'s own credentials', () => {
  for (const p of ['/Library/Messages', '/Library/Application Support/AddressBook', '/.config', '/.codex']) assert.ok(sandbox.includes(`"${p}"`), p);
});
test('events: words it took, a finished turn, an error, and noise', () => {
  const got = [];
  const on = { took: (id) => got.push(['took', id]), result: (t) => got.push(['result', t]), odd: (l) => got.push(['odd', l]) };
  for (const l of ['{"type":"system","subtype":"init"}', '{"type":"user","isReplay":true,"uuid":"u1"}', '{"type":"user","uuid":"tool"}',
    '{"type":"result","is_error":false,"result":"done"}', '{"type":"result","is_error":true,"subtype":"error_during_execution"}', 'oops']) readEvent(l, on);
  assert.deepEqual(got, [['took', 'u1'], ['result', 'done'], ['result', 'error_during_execution'], ['odd', 'oops']]);
});
test('it runs under the sandbox, takes words as JSON lines, and its death is told once with what it said', async () => {
  let cmd;
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
  const ends = [];
  const p = starter({ home: '/Users/jared', bin: '/c', gitBin: '/g/git', note: 'n', log: { error() {}, warn() {} }, spawnFn: (c, a) => { cmd = [c, ...a]; return child; } })(
    { session: 's', dir: '/d', model: 'opus' }, { took() {}, result() {}, exit: (w) => ends.push(w) });
  assert.equal(cmd[0], '/usr/bin/sandbox-exec');
  p.send('u1', 'line one\n"two"');
  const m = JSON.parse(String(child.stdin.read()));
  assert.deepEqual([m.type, m.uuid, m.message.content[0].text], ['user', 'u1', 'line one\n"two"']);
  child.stderr.write('Not logged in');
  await new Promise(setImmediate);
  child.emit('close', 1); child.emit('close', 1);
  assert.deepEqual(ends, ['exit 1: Not logged in']);
});
