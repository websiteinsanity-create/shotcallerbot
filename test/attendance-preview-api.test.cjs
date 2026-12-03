'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { ChannelType } = require('discord.js');
const { createAttendanceSnapshots } = require('../src/attendance-snapshot');

const guildId = '100000000000000000';
const otherGuildId = '100000000000000001';
const primary = '200000000000000000';
const laterParty = '200000000000000001';
const extra = '200000000000000002';
const absent = '200000000000000003';
const person = '300000000000000000';
const unknown = '300000000000000001';
const bot = '300000000000000002';
const key = 'fixture-only';

function setup({ enabled = false } = {}) {
  let ready = true;
  let clock = Date.parse('2026-11-25T10:00:00Z');
  let generations = 0;
  const client = { isReady: () => ready, guilds: { cache: new Map() } };
  const guild = {
    id: guildId, available: true, client,
    voiceStates: { cache: new Map() },
    members: { cache: new Map(), fetch() { assert.fail('capture must not fetch membership'); } },
    channels: { cache: new Map(), fetch: async () => null }
  };
  for (const id of [primary, laterParty, extra]) guild.channels.cache.set(id, {
    id, guild, name: id, type: ChannelType.GuildVoice, viewable: true, members: new Map()
  });
  client.guilds.cache.set(guildId, guild);
  const session = {
    guild, sessionId: 'consumer-binding', logicalSessionId: 'persisted-binding',
    channels: [guild.channels.cache.get(primary)], relays: [], dedicated: new Set(), additionalCallers: new Set()
  };
  const sessions = new Map([[guildId, session]]);
  const producer = createAttendanceSnapshots({ now: () => clock, newEpoch: () => 'epoch-' + ++generations });
  if (enabled) sessions.attendancePreview = producer;
  const apiPath = path.resolve(__dirname, '../src/api.js');
  const originalRequire = createRequire(apiPath);
  const module = { exports: {} };
  const stubs = {
    './config': { controlApiKey: key, relayTokens: [] },
    './session': {}, './lastchannel': { get: () => null }, './preflight': {}
  };
  runInNewContext(fs.readFileSync(apiPath, 'utf8'), {
    module, URL, Buffer, console, require: name => stubs[name] ?? originalRequire(name)
  }, { filename: apiPath });
  async function request(suffix, { authorization = 'Bearer ' + key, method = 'GET', target = guildId } = {}) {
    const reply = { headers: {} };
    const handled = await module.exports.handleApi({
      method, headers: { authorization }, url: `/api/guilds/${target}${suffix}`
    }, {
      setHeader(name, value) { reply.headers[name.toLowerCase()] = value; },
      writeHead(status, headers) { reply.status = status; Object.assign(reply.headers, headers); },
      end(json) { reply.body = JSON.parse(json); }
    }, sessions, client);
    assert.equal(handled, true);
    return reply;
  }
  return {
    guild, session, sessions, producer, request,
    setReady(value) { ready = value; },
    setClock(value) { clock = value; }
  };
}

const preview = ids => '/attendance-snapshot?channels=' + ids.join(',');

test('startup-style configuration keeps preview disabled without changing either legacy API', async () => {
  const { guild, request } = setup();
  assert.equal((await request(preview([primary]))).status, 404);
  assert.equal((await request(preview([primary]), { authorization: 'Bearer wrong' })).status, 401);
  const legacyStatus = await request('/session');
  assert.equal(legacyStatus.status, 200);
  assert.equal(legacyStatus.body.capabilities?.attendanceSnapshot, undefined);
  assert.equal(legacyStatus.body.sessionId, 'consumer-binding');
  assert.equal(legacyStatus.body.parties[0].channelId, primary);
  guild.channels.cache.get(extra).members.set(person, { id: person, user: { bot: false }, voice: { mute: true } });
  const old = await request(`/voice-presence?channels=${extra}`);
  assert.equal(old.status, 200);
  assert.deepEqual(old.body, { channels: [{
    channelId: extra, found: true, connected: 1, connectedUserIds: [person],
    connectedStates: [{ id: person, mute: true, deaf: false }]
  }] });
});

test('fixture-only preview enforces bearer authorization, guild, method and requested-ID bounds', async () => {
  const { request } = setup({ enabled: true });
  assert.equal((await request(preview([primary]), { authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await request(preview([primary]), { target: otherGuildId })).status, 404);
  assert.equal((await request(preview([primary]), { method: 'POST' })).status, 404);
  assert.equal((await request(preview([]))).status, 400);
  assert.equal((await request(preview(['not-a-channel']))).status, 400);
  const overRequest = Array.from({ length: 26 }, (_, i) => String(201000000000000000n + BigInt(i)));
  assert.equal((await request(preview(overRequest))).status, 400);
  // Changed for audit ATT-1: 25 requested IDs are within the bound even when the session has its own parties.
  assert.equal((await request(preview(overRequest.slice(0, 25)))).status, 200);
  const deduplicated = await request(preview([primary, primary, extra]));
  assert.equal(deduplicated.status, 200);
  assert.deepEqual(deduplicated.body.requestedChannelIds, [primary, extra]);
});

test('fixture-only preview exposes dynamic coverage, verified partial sightings and complete empty rows distinctly', async () => {
  const { request, guild, session } = setup({ enabled: true });
  session.channels.push(guild.channels.cache.get(laterParty));
  guild.voiceStates.cache.set(person, { id: person, channelId: laterParty, deaf: true });
  guild.voiceStates.cache.set(unknown, { id: unknown, channelId: laterParty });
  guild.voiceStates.cache.set(bot, { id: bot, channelId: primary });
  guild.members.cache.set(person, { user: { bot: false } });
  guild.members.cache.set(bot, { user: { bot: true } });
  // Changed for audit ATT-1: the later party is reported in sessionChannelIds and must be requested to get
  // its occupancy (previously it was added to the response implicitly).
  const reply = await request(preview([primary, extra, absent, laterParty]));
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body.requestedChannelIds, [primary, extra, absent, laterParty]);
  assert.deepEqual(reply.body.sessionChannelIds, [primary, laterParty]);
  const rows = new Map(reply.body.channels.map(row => [row.channelId, row]));
  assert.equal(rows.size, 4);
  assert.deepEqual(rows.get(laterParty).connectedStates, [{ id: person, mute: false, deaf: true }]);
  assert.equal(rows.get(laterParty).complete, false);
  assert.equal(rows.get(laterParty).reason, 'identity-unresolved');
  assert.deepEqual(rows.get(primary).connectedStates, []);
  assert.equal(rows.get(primary).complete, true);
  assert.equal(rows.get(absent).complete, false);
  assert.equal(rows.get(absent).reason, 'not-found');
});

test('preview sequence ignores wall clock and distinguishes same-session waits from explicit epoch invalidation', async () => {
  const { request, guild, session, sessions, producer, setReady, setClock } = setup({ enabled: true });
  const first = (await request(preview([primary]))).body;
  assert.deepEqual([first.observationVersion, first.guildId, first.sessionId, first.logicalSessionId, first.revision],
    [1, guildId, 'consumer-binding', 'persisted-binding', 1]);
  session.lifecycle = 'restarting';
  const wait = await request(preview([primary]));
  assert.equal(wait.status, 503);
  assert.equal(wait.headers['retry-after'], '2');
  delete session.lifecycle;
  setClock(Date.parse('2026-11-25T09:59:00Z'));
  const restarted = (await request(preview([primary]))).body;
  assert.ok(restarted.sampledAt < first.sampledAt);
  assert.deepEqual([restarted.sourceEpoch, restarted.sessionId, restarted.revision],
    [first.sourceEpoch, first.sessionId, 2]);

  setReady(false);
  const unavailable = await request(preview([primary]));
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers['retry-after'], '2');
  setReady(true);
  const reconnect = (await request(preview([primary]))).body;
  assert.notEqual(reconnect.sourceEpoch, restarted.sourceEpoch);
  assert.equal(reconnect.revision, 1);
  assert.equal(reconnect.sessionId, first.sessionId);

  sessions.delete(guildId);
  sessions.runtime = { pendingStatus: () => ({ sessionState: 'recovering' }) };
  const cold = await request(preview([primary]));
  assert.equal(cold.status, 503);
  assert.equal(cold.headers['retry-after'], '2');
  session.sessionId = 'rotated-consumer-binding';
  sessions.set(guildId, session);
  producer.invalidate(guild);
  const recovered = (await request(preview([primary]))).body;
  assert.notEqual(recovered.sourceEpoch, reconnect.sourceEpoch);
  assert.notEqual(recovered.sessionId, first.sessionId);
  assert.equal(recovered.logicalSessionId, first.logicalSessionId);
  assert.equal(recovered.revision, 1);
});

// This documents a preview limitation. A passing result reproduces the gap.
test('preview continuity gap: outage entirely between reads does not retire the epoch on its own', async () => {
  const { request, setReady } = setup({ enabled: true });
  const original = (await request(preview([primary]))).body;
  setReady(false);
  setReady(true);
  const later = (await request(preview([primary]))).body;
  assert.equal(later.sourceEpoch, original.sourceEpoch);
  assert.equal(later.revision, original.revision + 1);
});
