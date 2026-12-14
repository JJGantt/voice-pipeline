import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LAUNCH = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'launch.sh');

// launch.sh with a stand-in `claude` that prints its arguments, one per line.
function launchArgs(extra = [], env = {}) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-test-'));
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nfor a in "$@"; do echo "$a"; done\n', { mode: 0o755 });
  try {
    const out = execFileSync('bash', [LAUNCH, os.tmpdir(), 'name', '', '', 'hub-x', '', '', '', ...extra], {
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: os.tmpdir(), DESK_MACHINE: 'fly', ...env }, encoding: 'utf8',
    });
    return out.split('\n');
  } finally { fs.rmSync(bin, { recursive: true, force: true }); }
}
const modelOf = (args) => args[args.indexOf('--model') + 1];

test('a session runs on Opus unless it was started on another model', () => {
  assert.equal(modelOf(launchArgs()), 'opus');
  assert.equal(modelOf(launchArgs([''])), 'opus');
  assert.equal(modelOf(launchArgs(['fable'])), 'fable');
  assert.equal(modelOf(launchArgs([], { PI_DESK_MODEL: 'sonnet' })), 'sonnet', 'the host default is still settable');
  assert.equal(modelOf(launchArgs(['haiku'], { PI_DESK_MODEL: 'sonnet' })), 'haiku', 'the session model wins');
});
