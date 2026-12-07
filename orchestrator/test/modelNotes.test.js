import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { resolvePrompt } from '../src/transcripts.js';

const NOTE = fs.readFileSync(new URL('../dispatched-session.txt', import.meta.url), 'utf8').trim();

test('a dispatched session\'s note is cut from the prompt every surface shows', () => {
  assert.equal(resolvePrompt(`fix the guest system\n\n${NOTE}`).prompt, 'fix the guest system');
});

test('the speak-mode note is cut too, and the words around either are kept', () => {
  assert.equal(resolvePrompt('how is it going <speak-mode>read aloud</speak-mode>').prompt, 'how is it going');
  assert.equal(resolvePrompt('a <dispatch-note>x</dispatch-note> b').prompt, 'a b');
});

test('the note file is one dispatch-note tag', () => {
  assert.match(NOTE, /^<dispatch-note>[\s\S]*<\/dispatch-note>$/);
});
