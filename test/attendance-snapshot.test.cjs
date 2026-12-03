'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ChannelType } = require('discord.js');
const { EventEmitter } = require('node:events');
const { createAttendanceSnapshots, parseChannels } = require('../src/attendance-snapshot');

const primary = '111111111111111111';
const extra = '222222222222222222';
const newParty = '333333333333333333';
const user = '444444444444444444';

function fixtures() {
  let now = 1000;
  let epoch = 0;
  const snapshots = createAttendanceSnapshots({ now: () => now, newEpoch: () => 'epoch-' + ++epoch });
  const guild = {
    id: '999999999999999999',
    client: { isReady: () => true },
    voiceStates: { cache: new Map() },
    channels: { cache: new Map() },
    members: { cache: new Map(), fetch() { assert.fail('membership lookup on the capture path'); } }
  };
  const channel = id => ({ id, guild, viewable: true, type: ChannelType.GuildVoice, name: id });
  for (const id of [primary, extra, newParty]) guild.channels.cache.set(id, channel(id));
  const session = { sessionId: 'binding', logicalSessionId: 'logical', channels: [guild.channels.cache.get(primary)] };
  return { guild, session, snapshots, setClock: value => { now = value; } };
}

test('capture uses Gateway occupancy, distinguishes unknown identity and preserves verified partial sightings', () => {
  const { guild, session, snapshots } = fixtures();
  guild.voiceStates.cache.set(user, { id: user, channelId: primary, mute: true, member: { user: { bot: false } } });
  guild.voiceStates.cache.set('unknown', { id: 'unknown', channelId: primary });
  const { observation } = snapshots.read(guild, session, [primary, extra]);
  assert.deepEqual(observation.channels[0].connectedStates, [{ id: user, mute: true, deaf: false }]);
  assert.equal(observation.channels[0].reason, 'identity-unresolved');
  assert.equal(observation.channels[0].complete, false);
  assert.deepEqual(observation.channels[1].connectedStates, []);
  assert.equal(observation.channels[1].complete, true);
  guild.channels.cache.get(extra).viewable = false;
  assert.equal(snapshots.read(guild, session, [extra]).observation.channels[0].reason, 'inaccessible');
});

test('wall-clock rollback, restart, Gateway loss and cold recovery use explicit bindings', () => {
  const { guild, session, snapshots, setClock } = fixtures();
  const first = snapshots.read(guild, session, [primary]).observation;
  session.lifecycle = 'restarting';
  assert.equal(snapshots.read(guild, session, [primary]).status, 503);
  delete session.lifecycle;
  setClock(500);
  const next = snapshots.read(guild, session, [primary]).observation;
  assert.equal(next.sourceEpoch, first.sourceEpoch);
  assert.equal(next.sessionId, first.sessionId);
  assert.equal(next.revision, first.revision + 1);
  assert.ok(next.sampledAt < first.sampledAt);
  snapshots.invalidate(guild);
  session.sessionId = 'replacement';
  const recovered = snapshots.read(guild, session, [primary]).observation;
  assert.notEqual(recovered.sourceEpoch, first.sourceEpoch);
  assert.notEqual(recovered.sessionId, first.sessionId);
  assert.equal(recovered.logicalSessionId, first.logicalSessionId);
});

test('the bounded response identifies dynamic party coverage without relying on a second read', () => {
  const { guild, session, snapshots } = fixtures();
  assert.deepEqual(parseChannels(`${primary},${primary},${extra}`), [primary, extra]);
  assert.throws(() => parseChannels(`${primary},`), { status: 400 });
  session.channels.push(guild.channels.cache.get(newParty));
  const { observation } = snapshots.read(guild, session, [primary, extra]);
  assert.deepEqual(observation.sessionChannelIds, [primary, newParty]);
  assert.deepEqual(observation.requestedChannelIds, [primary, extra]);
  // Changed for audit ATT-1 (contract v1 recommendation): occupancy only for requested channels; the 25-channel
  // bound applies to the request. Previously the union with session parties was returned and bounded.
  assert.deepEqual(observation.channels.map(channel => channel.channelId), [primary, extra]);
  const overCapacity = Array.from({ length: 25 }, (_, index) => String(700000000000000n + BigInt(index)));
  assert.equal(snapshots.read(guild, session, overCapacity).status, 200);
  assert.equal(snapshots.read(guild, session, [...overCapacity, primary]).status, 409);
});

test('a Gateway interruption between reads retires only affected guild epochs', () => {
  const { guild, session, snapshots } = fixtures();
  const second = fixtures().guild;
  const client = new EventEmitter();
  client.guilds = { cache: new Map([['one', guild], ['two', second]]) };
  client.isReady = () => true;
  Object.assign(guild, { client, shardId: 0 });
  Object.assign(second, { client, shardId: 1 });
  const unbind = snapshots.bindGateway(client);
  const first = snapshots.read(guild, session, [primary]).observation;
  const secondFirst = snapshots.read(second, null, [primary]).observation;
  client.emit('shardDisconnect', {}, 0);
  assert.equal(snapshots.read(guild, session, [primary]).status, 503);
  assert.equal(snapshots.read(second, null, [primary]).observation.sourceEpoch, secondFirst.sourceEpoch);
  client.emit('shardResume', 0);
  assert.notEqual(snapshots.read(guild, session, [primary]).observation.sourceEpoch, first.sourceEpoch);
  assert.equal(snapshots.read(second, null, [primary]).observation.sourceEpoch, secondFirst.sourceEpoch);
  unbind();
});
