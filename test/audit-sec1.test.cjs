'use strict';
// SEC-1 (audit 2026-11-26): /additional-callers must validate before it persists, every runtime
// write is validated, and one invalid persisted session is quarantined instead of refusing startup.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
process.env.CONTROL_API_KEY = 'audit-key';
const { migrateForward, forwardRuntimeFile } = require('../src/forward-runtime');
const { Runtime } = require('../src/runtime');
const { reserveStart } = require('../src/lifecycle');
const { handleApi } = require('../src/api');
const { makeCaller } = require('./helpers/api-call.cjs');
const call = makeCaller(handleApi, 'audit-key');
const G = '111111111111111111', H = '999999999999999999', C = '123456789012345678';
const ids = n => Array.from({ length: n }, (_, i) => String(200000000000000000n + BigInt(i)));

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-sec1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  migrateForward(dir);
  const sessions = new Map();
  const runtime = new Runtime(sessions, {}, { dataDir: dir, forwardRuntime: true });
  const s = { guild: { id: G }, sessionId: 'binding', commandVoice: { id: C }, count: 1, channels: [{ id: C, name: 'x' }],
    createdChannels: [], mainCaller: { id: null }, additionalCallers: new Set(), relays: [], dedicated: new Set() };
  sessions.set(G, s); runtime.remember(s);
  const file = forwardRuntimeFile(dir);
  return { dir, sessions, runtime, s, file };
}
const url = `/api/guilds/${G}/session/additional-callers`;

for (const [label, body, status] of [
  ['empty string', { sessionId: 'binding', userIds: [''] }, 400],
  ['65 characters', { sessionId: 'binding', userIds: ['x'.repeat(65)] }, 400],
  ['object entry', { sessionId: 'binding', userIds: [{}, 'a'.repeat(100)] }, 400],
  ['numeric entry', { sessionId: 'binding', userIds: [123456789012345678] }, 400],
  ['17 callers', { sessionId: 'binding', userIds: ids(17) }, 400],
  ['missing sessionId', { userIds: ids(1) }, 400],
  ['stale sessionId', { sessionId: 'other', userIds: ids(1) }, 409]
]) test(`additional-callers rejects ${label} without touching the runtime file`, async t => {
  const { dir, sessions, s, file } = fixture(t);
  const before = fs.readFileSync(file);
  const reply = await call(sessions, {}, url, body);
  assert.equal(reply.status, status);
  assert.deepEqual([...s.additionalCallers], []);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.doesNotThrow(() => new Runtime(new Map(), {}, { dataDir: dir, forwardRuntime: true }));
});

test('additional-callers accepts up to 16 unique snowflakes, deduplicates and stays restartable', async t => {
  const { dir, sessions, s } = fixture(t);
  const reply = await call(sessions, {}, url, { sessionId: 'binding', userIds: [...ids(16), ids(1)[0]] });
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body.additionalCallers, ids(16));
  assert.equal(s.additionalCallers.size, 16);
  const restarted = new Runtime(new Map(), {}, { dataDir: dir, forwardRuntime: true });
  assert.deepEqual(restarted.saved.sessions[G].additionalCallers, ids(16));
});

test('every runtime write is validated; an invalid record is refused and memory is rolled back', async t => {
  const { sessions, runtime, s, file } = fixture(t);
  const before = fs.readFileSync(file);
  s.additionalCallers = new Set(['']);
  assert.throws(() => runtime.remember(s), /validation/);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.throws(() => runtime.write({ ...runtime.saved, bridge: { bufferMs: 7 } }), /validation/);
  assert.deepEqual(fs.readFileSync(file), before);
  // The API restores the previous caller set when persistence is refused.
  s.additionalCallers = new Set([ids(1)[0]]); runtime.remember(s);
  const real = runtime.write; runtime.write = () => { throw Error('simulated ENOSPC'); };
  const reply = await call(sessions, {}, url, { sessionId: 'binding', userIds: ids(2) });
  runtime.write = real;
  assert.equal(reply.status, 500);
  assert.deepEqual([...s.additionalCallers], [ids(1)[0]]);
});

test('one invalid persisted session is quarantined; other guilds boot and the broken guild stays locked', async t => {
  const { dir, file } = fixture(t);
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  const broken = { ...state.sessions[G], additionalCallers: [''] };
  state.sessions = { [G]: broken, [H]: { channelId: C, count: 1, phase: 'active' } };
  fs.writeFileSync(file, JSON.stringify(state));
  const sessions = new Map();
  const runtime = new Runtime(sessions, {}, { dataDir: dir, forwardRuntime: true });
  assert.ok(runtime.saved.sessions[H], 'valid guild keeps its record');
  assert.equal(runtime.saved.sessions[G], undefined);
  assert.deepEqual(runtime.saved.quarantine[G].record, broken);
  assert.equal(runtime.loadResult.kind, 'repaired');
  assert.ok(fs.readdirSync(path.dirname(file)).some(name => name.startsWith('runtime.json.before-repair-')), 'original bytes preserved');
  assert.throws(() => reserveStart(sessions, G), e => e.status === 409);
  assert.equal(runtime.pendingStatus(G).quarantined, true);
  // The quarantine survives later writes and the next start.
  runtime.write();
  const again = new Runtime(new Map(), {}, { dataDir: dir, forwardRuntime: true });
  assert.deepEqual(again.saved.quarantine[G].record, broken);
  assert.equal(again.loadResult.kind, 'current');
});

test('structural damage and invalid Bridge data still refuse forward startup', async t => {
  const { dir, file } = fixture(t);
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...state, bridge: { bufferMs: 7 } }));
  assert.throws(() => new Runtime(new Map(), {}, { dataDir: dir, forwardRuntime: true }), /failed validation/);
  fs.writeFileSync(file, JSON.stringify({ ...state, sessions: [] }));
  assert.throws(() => new Runtime(new Map(), {}, { dataDir: dir, forwardRuntime: true }), /failed validation/);
  fs.writeFileSync(file, JSON.stringify({ ...state, quarantine: { [G]: 'not-an-entry' } }));
  assert.throws(() => new Runtime(new Map(), {}, { dataDir: dir, forwardRuntime: true }), /failed validation/);
});
