'use strict';
// Session controls 2026-12-03, item 3: explicit distribution of staged players into their assigned party channels.
// Real src/session.js (vm harness) and real src/lifecycle.js; Discord is simulated (voice states whose setChannel
// really changes the user's channel). Fictional IDs only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { harness } = require('./helpers/session-harness.cjs');
const lifecycle = require('../src/lifecycle');

const httpError = (message, status = 409) => Object.assign(Error(message), { status });
// Results created inside the vm context have that context's prototypes; compare their plain JSON values.
const plain = (x) => JSON.parse(JSON.stringify(x));

function world() {
  const h = harness(['relay-0', 'relay-1', 'relay-2', 'relay-3']);
  const { session: s, guild, channels } = h;
  const staging = h.channel('staging', 'Staging');
  const p2 = h.channel('p2', 'Party 2');
  const p3 = h.channel('p3', 'Party 3');
  const elsewhere = h.channel('elsewhere', 'Lounge');
  s.channels = [channels.get('anchor'), p2, p3];
  s.createdChannels = [p2, p3];
  s.count = 3;
  const moves = [], disconnects = [], failing = new Set(), denied = new Set();
  // Real janitor semantics: a channel of this guild, otherwise unavailable; 403 when the bot lacks permission.
  h.janitor.validateCleanupSource = async (_, id) => { if (denied.has(id)) throw httpError('The bot lacks permission to move or disconnect users from the managed channel.', 403); return channels.get(id) || null; };
  h.janitor.validateDestination = async (_, id, owned) => {
    if (!id || owned.includes(id)) throw httpError('Choose a separate destination voice channel.', 400);
    if (denied.has(id)) throw httpError('The bot lacks permission to move users into the destination channel.', 403);
    const c = channels.get(id); if (!c) throw httpError('The destination voice channel is unavailable.'); return c;
  };
  const person = (id, channelId, { bot = false } = {}) => {
    const member = { id, user: { id, bot }, voice: {
      setChannel: async (dest) => { if (failing.has(id)) throw Object.assign(Error('simulated Discord move failure'), { status: 400 }); guild.voiceStates.cache.get(id).channelId = dest.id; moves.push([id, dest.id]); },
      disconnect: async () => { disconnects.push(id); },
    } };
    guild.members.cache.set(id, member);
    guild.voiceStates.cache.set(id, { id, channelId, member });
    return member;
  };
  const where = (id) => guild.voiceStates.cache.get(id)?.channelId ?? null;
  return { h, s, guild, channels, staging, p2, p3, elsewhere, moves, disconnects, failing, denied, person, where };
}

test('moves only assigned humans from the staging channel into their party channels; everyone else stays', async () => {
  const w = world();
  w.person('u-a', 'staging'); w.person('u-b', 'staging'); w.person('u-c', 'staging');   // u-c: not assigned
  w.person('u-bot', 'staging', { bot: true });                                              // assigned bot
  w.person('u-far', 'elsewhere');                                                           // assigned, not staged
  const r = await w.s.distributePlayers({ sourceChannelId: 'staging', assignments: [
    { userId: 'u-a', channelId: 'p2' }, { userId: 'u-b', channelId: 'p3' }, { userId: 'u-bot', channelId: 'p2' }, { userId: 'u-far', channelId: 'p3' }] });
  assert.deepEqual(plain(r.moved), [{ userId: 'u-a', channelId: 'p2' }, { userId: 'u-b', channelId: 'p3' }]);
  assert.deepEqual(plain(r.skipped), [{ userId: 'u-bot', reason: 'bot' }, { userId: 'u-far', reason: 'not-in-staging' }]);
  assert.equal(r.unassigned, 1, 'the unassigned human in staging is counted, not moved');
  assert.equal(w.where('u-a'), 'p2'); assert.equal(w.where('u-b'), 'p3');
  assert.equal(w.where('u-c'), 'staging'); assert.equal(w.where('u-bot'), 'staging'); assert.equal(w.where('u-far'), 'elsewhere');
  assert.deepEqual(w.disconnects, [], 'distribution never disconnects anyone');
});

test('never moves into a channel outside this session, never guesses on conflicting entries, reports failures', async () => {
  const w = world();
  for (const id of ['u-1', 'u-2', 'u-3', 'u-4', 'u-5']) w.person(id, 'staging');
  w.failing.add('u-4');
  const r = await w.s.distributePlayers({ sourceChannelId: 'staging', assignments: [
    { userId: 'u-1', channelId: 'elsewhere' },                                   // a real channel, but not a session channel
    { userId: 'u-2', channelId: 'p2' }, { userId: 'u-2', channelId: 'p3' },     // conflicting
    { userId: 'u-3', channelId: 'staging' },                                    // already there
    { userId: 'u-4', channelId: 'p2' },                                         // Discord rejects the move
    { userId: 'u-5', channelId: '999999999999999999' }] });                     // unknown channel
  assert.deepEqual(plain(r.moved), []);
  assert.deepEqual(plain(r.skipped).map((x) => [x.userId, x.reason]), [['u-1', 'not-in-session'], ['u-2', 'conflicting-assignment'], ['u-3', 'already-in-party'], ['u-4', 'move-failed'], ['u-5', 'not-in-session']]);
  for (const id of ['u-1', 'u-2', 'u-3', 'u-4', 'u-5']) assert.equal(w.where(id), 'staging');
  assert.deepEqual(w.disconnects, [], 'a failed move is never replaced by a disconnect');
});

test('a staging channel outside this server or without permission is refused before anyone moves', async () => {
  const w = world();
  w.person('u-a', 'staging');
  await assert.rejects(w.s.distributePlayers({ sourceChannelId: 'partner-guild-channel', assignments: [{ userId: 'u-a', channelId: 'p2' }] }), { status: 409, message: /not available in this server/ });
  w.denied.add('staging');
  await assert.rejects(w.s.distributePlayers({ sourceChannelId: 'staging', assignments: [{ userId: 'u-a', channelId: 'p2' }] }), { status: 403 });
  w.denied.clear(); w.denied.add('p2');
  const r = await w.s.distributePlayers({ sourceChannelId: 'staging', assignments: [{ userId: 'u-a', channelId: 'p2' }] });
  assert.deepEqual(plain(r.skipped), [{ userId: 'u-a', reason: 'missing-permission' }]);
  assert.equal(w.where('u-a'), 'staging');
});

test('lifecycle: bound to the current session, exclusive with other party operations, refused with pending channel work', async () => {
  const w = world();
  w.person('u-a', 'staging');
  const plan = { sourceChannelId: 'staging', assignments: [{ userId: 'u-a', channelId: 'p2' }] };
  await assert.rejects(lifecycle.distributePlayers(w.h.sessions, 'guild', 'stale-session', plan), { status: 409, message: /changed/ });
  w.s.partyOperation = { kind: 'adding-party', done: Promise.resolve() };
  await assert.rejects(lifecycle.distributePlayers(w.h.sessions, 'guild', 'session', plan), { status: 409 });
  w.s.partyOperation = null;
  w.s.pendingPartyAdd = { index: 3, slot: 3, name: 'Party 4', channelId: null };
  await assert.rejects(lifecycle.distributePlayers(w.h.sessions, 'guild', 'session', plan), { status: 409, message: /pending party operation/ });
  w.s.pendingPartyAdd = null;
  assert.equal(w.where('u-a'), 'staging', 'nothing moved by a refused request');
  const ok = await lifecycle.distributePlayers(w.h.sessions, 'guild', 'session', plan);
  assert.equal(ok.sessionId, 'session');
  assert.deepEqual(plain(ok.party.moved), [{ userId: 'u-a', channelId: 'p2' }]);
  assert.equal(w.s.partyOperation, null, 'the operation slot is released');
});

test('pause and resume never move anyone (no automatic distribution)', async () => {
  const w = world();
  w.person('u-a', 'staging'); w.person('u-b', 'p2');
  w.s.setPaused(true); w.s.setPaused(false);
  assert.deepEqual(w.moves, []); assert.deepEqual(w.disconnects, []);
  assert.equal(w.where('u-a'), 'staging'); assert.equal(w.where('u-b'), 'p2');
});

// ---- HTTP: real src/api.js with a recording lifecycle (validation and binding)
function api() {
  const guildId = '111111111111111111';
  const session = { guild: { id: guildId }, sessionId: 'binding', logicalSessionId: 'durable', channels: [], relays: [], dedicated: new Set(), additionalCallers: new Set() };
  const sessions = new Map([[guildId, session]]);
  const calls = [];
  const exported = { exports: {} };
  const deps = {
    'discord.js': {}, './config': { controlApiKey: 'fictional-key', relayTokens: [], partyCloseDestinations: new Map() },
    './session': {}, './lastchannel': { get: () => null }, './operations': { recentOperations: () => [] }, './preflight': {},
    './diagnostics': { diagnosticsFor: () => ({}) },
    './lifecycle': { idOf: (s) => s?.sessionId, distributePlayers: async (...args) => { calls.push(args.slice(1)); return { ok: true, party: { moved: [], skipped: [], unassigned: 0 } }; } },
  };
  const apiPath = path.resolve(__dirname, '../src/api.js');
  const req2 = createRequire(apiPath);
  vm.runInNewContext(fs.readFileSync(apiPath, 'utf8'), { module: exported, URL, Buffer, console, require: (n) => deps[n] || req2(n) });
  const request = async (body, key = 'fictional-key') => {
    const req = new EventEmitter(); req.headers = { authorization: 'Bearer ' + key }; req.method = 'POST'; req.url = `/api/guilds/${guildId}/session/distribute`;
    const reply = {};
    const done = exported.exports.handleApi(req, { writeHead: (s) => { reply.status = s; }, end: (j) => { reply.body = JSON.parse(j); } }, sessions, {});
    req.emit('data', JSON.stringify(body)); req.emit('end'); await done; return reply;
  };
  return { request, calls };
}

test('HTTP /distribute: authenticated, bound to the session id, strictly validated', async () => {
  const { request, calls } = api();
  const good = { sessionId: 'binding', sourceChannelId: '600000000000000001', assignments: [{ userId: '700000000000000001', channelId: '600000000000000002' }] };
  assert.equal((await request(good, 'wrong')).status, 401);
  assert.equal((await request({ ...good, sessionId: 'stale' })).status, 409);
  assert.equal((await request({ ...good, sourceChannelId: 'x' })).status, 400);
  assert.equal((await request({ ...good, assignments: [{ userId: 'nope', channelId: '600000000000000002' }] })).status, 400);
  assert.equal((await request({ ...good, assignments: Array.from({ length: 301 }, (_, i) => ({ userId: String(700000000000000000n + BigInt(i)), channelId: '600000000000000002' })) })).status, 400);
  assert.deepEqual(calls, [], 'nothing reaches the session on a refused request');
  const r = await request(good);
  assert.equal(r.status, 200);
  assert.deepEqual(plain(r.body.distribution), { moved: [], skipped: [], unassigned: 0 });
  assert.deepEqual(plain(calls), [['111111111111111111', 'binding', { sourceChannelId: '600000000000000001', assignments: [{ userId: '700000000000000001', channelId: '600000000000000002' }] }]]);
});
