import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonical, payloadDigest, signCommand, signedRow, checkCommand, signingKey, MAX_AGE_MS } from '../src/desksign.js';

const SEED = Buffer.alloc(32, 7).toString('base64url');
const pubOf = (seed) => crypto.createPublicKey(crypto.createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed, 'base64url')]),
  format: 'der', type: 'pkcs8' })).export({ format: 'der', type: 'spki' }).subarray(12).toString('base64url');
const SIGNERS = { other: pubOf(Buffer.alloc(32, 9).toString('base64url')), mac: pubOf(SEED) };
const row = () => ({ id: crypto.randomUUID(), kind: 'open_session', payload: { name: 'x', prompt: 'hi', target: 'mac' } });

test('a signed row is accepted and names its signer', () => {
  const r = signedRow(row(), { key: SEED });
  assert.deepEqual(checkCommand(r, { signers: SIGNERS }), { signer: 'mac' });
});

test('the payload survives Postgres reordering its keys', () => {
  const r = signedRow({ id: 'a1', kind: 'follow_up', payload: { b: 1, a: { d: [1, { z: 2, y: null }], c: 'é' } } }, { key: SEED });
  const back = { ...r, payload: JSON.parse('{"a":{"c":"é","d":[1,{"y":null,"z":2}]},"b":1}') };
  assert.deepEqual(checkCommand(back, { signers: SIGNERS }), { signer: 'mac' });
});

test('an undefined field is the same as an absent one, as it is once stored', () => {
  const r = signedRow({ id: 'a2', kind: 'open_session', payload: { name: 'x', report: undefined } }, { key: SEED });
  assert.deepEqual(checkCommand({ ...r, payload: { name: 'x' } }, { signers: SIGNERS }), { signer: 'mac' });
});

test('an unsigned row, a forged one and an edited one are refused', () => {
  assert.deepEqual(checkCommand(row(), { signers: SIGNERS }), { refused: 'unsigned' });
  const forged = signedRow(row(), { key: Buffer.alloc(32, 1).toString('base64url') });
  assert.deepEqual(checkCommand(forged, { signers: SIGNERS }), { refused: 'bad signature' });
  const r = signedRow(row(), { key: SEED });
  assert.deepEqual(checkCommand({ ...r, payload: { ...r.payload, prompt: 'rm -rf' } }, { signers: SIGNERS }),
    { refused: 'payload changed after signing' });
  assert.deepEqual(checkCommand({ ...r, payload: { ...r.payload, label: 'Incident: x' } }, { signers: SIGNERS }),
    { refused: 'payload changed after signing' });
  assert.deepEqual(checkCommand({ ...r, kind: 'end_session' }, { signers: SIGNERS }), { refused: 'token is for another command' });
  assert.deepEqual(checkCommand({ ...r, id: 'other' }, { signers: SIGNERS }), { refused: 'token is for another command' });
  assert.deepEqual(checkCommand({ ...r, token: r.token.replace('desk_commands', 'door_commands') }, { signers: SIGNERS }),
    { refused: 'token is for another table' });
});

test('a token older than MAX_AGE_MS is refused, one just inside it is not', () => {
  const now = Date.now();
  const r = signedRow(row(), { key: SEED, now });
  assert.deepEqual(checkCommand(r, { signers: SIGNERS, now: now + MAX_AGE_MS - 1 }), { signer: 'mac' });
  assert.deepEqual(checkCommand(r, { signers: SIGNERS, now: now + MAX_AGE_MS + 1 }), { refused: 'token is stale' });
});

test('signing without a key throws rather than writing an unsigned row', () => {
  assert.throws(() => signCommand(row(), { key: '' }), /no desk signing key/);
  assert.throws(() => signCommand({ id: 'a.b', kind: 'x', payload: {} }, { key: SEED }), /unsignable/);
});

test('the key comes from the environment, else the file', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'desksign-'));
  assert.equal(signingKey({}, home), null);
  fs.mkdirSync(path.join(home, '.config/desk'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config/desk/signing-key'), `${SEED}\n`);
  assert.equal(signingKey({}, home), SEED);
  assert.equal(signingKey({ DESK_SIGNING_KEY: 'env' }, home), 'env');
});

test('the digest is the canonical form, not insertion order', () => {
  assert.equal(canonical({ b: 1, a: [true, null] }), '{"a":[true,null],"b":1}');
  assert.equal(payloadDigest({ a: 1, b: 2 }), payloadDigest({ b: 2, a: 1 }));
  assert.notEqual(payloadDigest({ a: 1 }), payloadDigest({ a: '1' }));
});

test('refuseUnsigned: enforcing, a forged row is claimed, marked and reported, and a signed one passes', async () => {
  const calls = [];
  const deps = { claim: async (id) => { calls.push(['claim', id]); return true; },
    finish: async (id, status, detail) => calls.push(['finish', id, status, detail]),
    log: { log: () => {}, error: (m) => calls.push(['error', m]) }, enforce: true, signers: SIGNERS };
  const forged = row();
  assert.equal(await (await import('../src/desksign.js')).refuseUnsigned(forged, deps), true);
  assert.deepEqual(calls.slice(0, 2), [['claim', forged.id], ['finish', forged.id, 'error', 'refused: unsigned']]);
  assert.match(calls[2][1], /refused .* unsigned/);
  calls.length = 0;
  assert.equal(await (await import('../src/desksign.js')).refuseUnsigned(signedRow(row(), { key: SEED }), deps), false);
  assert.deepEqual(calls, []);
});

test('refuseUnsigned: a row another host already claimed is not marked twice', async () => {
  const calls = [];
  const { refuseUnsigned } = await import('../src/desksign.js');
  assert.equal(await refuseUnsigned(row(), { claim: async () => false, finish: async () => calls.push('finish'),
    log: { log: () => {}, error: () => calls.push('error') }, enforce: true, signers: SIGNERS }), true);
  assert.deepEqual(calls, []);
});

test('refuseUnsigned: not enforcing, it logs once per row and lets it through', async () => {
  const { refuseUnsigned } = await import('../src/desksign.js');
  const lines = [];
  const r = row();
  const deps = { claim: async () => assert.fail('claimed'), finish: async () => assert.fail('finished'),
    log: { log: (m) => lines.push(m), error: () => assert.fail('reported') }, enforce: false, signers: SIGNERS };
  assert.equal(await refuseUnsigned(r, deps), false);
  assert.equal(await refuseUnsigned(r, deps), false);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /would be refused: unsigned/);
});

test('refuseUnsigned: a genuine row that outlived its signature keeps its words; an edited old one does not', async () => {
  const { refuseUnsigned } = await import('../src/desksign.js');
  const kept = [], errors = [];
  const now = Date.now();
  const deps = { claim: async () => true, finish: async () => {}, keep: async (c, why) => kept.push([c.id, why]),
    log: { log: () => {}, error: (m) => errors.push(m) }, enforce: true, signers: SIGNERS, now: now + MAX_AGE_MS + 1000 };
  const old = signedRow(row(), { key: SEED, now });
  assert.equal(await refuseUnsigned(old, deps), true);
  assert.deepEqual(kept, [[old.id, 'not run: token is stale']]);
  assert.match(errors[0], /was not run/);
  const badSig = { ...old, token: old.token.slice(0, -4) + 'AAAA' };
  assert.equal(await refuseUnsigned(badSig, deps), true);
  assert.equal(kept.length, 1);
  assert.match(errors[1], /^\[desk\] refused/);
});
