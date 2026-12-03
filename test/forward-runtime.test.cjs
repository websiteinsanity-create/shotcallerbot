'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { migrateForward, forwardRuntimeFile } = require('../src/forward-runtime');
const { Runtime } = require('../src/runtime');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shotcaller-forward-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const legacy = path.join(directory, 'runtime.json');
  const session = { channelId: '123456789012345678', count: 1, paused: true, logicalSessionId: 'logical' };
  const bytes = JSON.stringify({ version: 1, sessions: { '111111111111111111': session }, bridge: {} });
  fs.writeFileSync(legacy, bytes);
  return { directory, legacy, bytes, session };
}

for (const stage of ['prepared', 'before-fence', 'fenced']) {
  test(`migration resumes safely after interruption at ${stage}`, t => {
    const { directory, legacy, bytes } = fixture(t);
    assert.throws(() => migrateForward(directory, { onStep(step) {
      if (step === stage) throw Error('simulated interruption');
    } }), /simulated interruption/);
    assert.throws(() => forwardRuntimeFile(directory), /incomplete/);
    assert.equal(migrateForward(directory), 'migrated');
    assert.equal(migrateForward(directory), 'already-complete');
    assert.ok(fs.lstatSync(forwardRuntimeFile(directory)).isFile());
    assert.ok(fs.lstatSync(legacy).isDirectory());
    assert.equal(fs.readFileSync(path.join(directory, 'runtime-forward', 'before-migration.json'), 'utf8'), bytes);
    assert.throws(() => new Runtime(new Map(), {}, { dataDir: directory }), /Cannot read runtime state/);
  });
}

test('a backup restores current forward state without repeating legacy migration', t => {
  const { directory, session } = fixture(t);
  migrateForward(directory);
  const runtime = new Runtime(new Map(), {}, { dataDir: directory, forwardRuntime: true });
  runtime.setRecord('111111111111111111', { ...session, paused: false });
  const copied = path.join(directory, 'offline-backup');
  fs.mkdirSync(copied);
  for (const name of ['runtime-forward', 'runtime.json']) {
    fs.cpSync(path.join(directory, name), path.join(copied, name), { recursive: true });
  }
  assert.equal(migrateForward(copied), 'already-complete');
  const recovered = new Runtime(new Map(), {}, { dataDir: copied, forwardRuntime: true });
  assert.equal(recovered.saved.sessions['111111111111111111'].paused, false);
  fs.writeFileSync(forwardRuntimeFile(copied), '{"version":1}');
  assert.throws(() => forwardRuntimeFile(copied), /failed validation/);
});

test('ambiguous backup data stays intact and cannot mark the permanent anchor as owned', t => {
  const { directory, legacy, bytes, session } = fixture(t);
  const modified = JSON.parse(bytes);
  modified.sessions['111111111111111111'].channels = [{ id: session.channelId, created: true }];
  fs.writeFileSync(legacy, JSON.stringify(modified));
  assert.throws(() => migrateForward(directory), /Legacy runtime is invalid/);
  assert.equal(fs.readFileSync(legacy, 'utf8'), JSON.stringify(modified));
  const upgraded = path.join(directory, 'incomplete-backup');
  const staged = path.join(upgraded, 'runtime-forward', 'runtime.json');
  fs.mkdirSync(path.dirname(staged), { recursive: true });
  fs.writeFileSync(staged, bytes);
  assert.throws(() => migrateForward(upgraded), /without a migration journal or legacy source/);
  assert.equal(fs.readFileSync(staged, 'utf8'), bytes);
});

test('malformed or changed source data fails closed', t => {
  const { directory, legacy, bytes } = fixture(t);
  fs.writeFileSync(legacy, '{broken');
  assert.throws(() => migrateForward(directory), /not valid JSON/);
  assert.equal(fs.readFileSync(legacy, 'utf8'), '{broken');
  fs.writeFileSync(legacy, bytes);
  assert.throws(() => migrateForward(directory, { onStep() { throw Error('interrupt'); } }), /interrupt/);
  fs.writeFileSync(legacy, bytes + ' ');
  assert.throws(() => migrateForward(directory), /changed after migration/);
  assert.equal(fs.readFileSync(legacy, 'utf8'), bytes + ' ');
});
