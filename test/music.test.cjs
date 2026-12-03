'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { SessionMusic, parseMusicConfig } = require('../src/music');
const { loadMusicAsset } = require('../src/music-assets');
const { VoiceMixer } = require('../src/mixer');

const channelId = '100000000000000001';
const otherChannel = '100000000000000002';
const caller = '100000000000000003';
const otherCaller = '100000000000000004';
const waitingRoom = { enabled: true, channelId, file: 'waiting.wav', volume: 0.5, maxSeconds: 1 };
const entrance = { ...waitingRoom, file: 'entrance.wav', callerIds: [caller, otherCaller], cooldownMs: 5000 };

function wave(size = 3840, sample = 1000) {
  const wav = Buffer.alloc(44 + size);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(48000, 24);
  wav.writeUInt32LE(192000, 28);
  wav.writeUInt16LE(4, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(size, 40);
  wav.writeInt16LE(sample, 44);
  return wav;
}

function setup(config, overrides = {}) {
  let tick;
  let allowed = true;
  let now = 0;
  const outputs = [];
  const encoded = [];
  const cuts = [];
  const failures = [];
  const mixer = new VoiceMixer({
    encoder: { encode: buffer => { encoded.push(buffer); return Buffer.from([1]); } },
    play: output => outputs.push(output),
    setIntervalFn: callback => { tick = callback; return 1; },
    clearIntervalFn: () => { tick = null; },
  });
  const music = new SessionMusic({
    config: parseMusicConfig(config),
    getMixer: id => id === channelId ? mixer : null,
    canPlay: () => allowed,
    cutOutput: (id, output) => cuts.push({ id, output }),
    onFailure: reason => failures.push(reason),
    now: () => now,
    loadAsset: async () => wave().subarray(44),
    ...overrides,
  });
  return {
    music, mixer, outputs, encoded, cuts, failures,
    tick: () => tick?.(),
    disallow: () => { allowed = false; },
    advance: ms => { now += ms; },
  };
}

function entering(overrides = {}) {
  return {
    userId: caller, fromChannelId: null, toChannelId: channelId, authorized: true,
    fresh: true, isCurrent: () => true, ...overrides,
  };
}

test('music is separately opt-in with exact configured channels and a bounded policy', async () => {
  const disabled = setup({}, { loadAsset: () => assert.fail('disabled music touched an asset') });
  assert.equal(await disabled.music.startWaiting(channelId), false);
  assert.equal(await disabled.music.onEntrance(entering()), false);
  assert.throws(() => parseMusicConfig({ assetRoot: os.tmpdir(), waitingRoom: { ...waitingRoom, file: '../secret.wav' } }), /configuration/);
  assert.throws(() => parseMusicConfig({ assetRoot: os.tmpdir(), entrance: { ...entrance, file: 'http://example.test/x.wav' } }), /configuration/);
  assert.throws(() => parseMusicConfig({ assetRoot: os.tmpdir(), entrance: { ...entrance, cooldownMs: undefined } }), /cooldown/);
  assert.throws(() => parseMusicConfig({ assetRoot: os.tmpdir(), entrance: { ...entrance, maxSeconds: 16 } }), /configuration/);
  const enabled = setup({ assetRoot: os.tmpdir(), waitingRoom });
  assert.equal(await enabled.music.startWaiting(otherChannel), false);
  assert.equal(await enabled.music.onEntrance(entering()), false);
  assert.equal(await enabled.music.startWaiting(channelId), true);
  assert.equal(await enabled.music.startWaiting(channelId), false);
  enabled.tick();
  assert.equal(enabled.encoded[0].readInt16LE(0), 500);
  assert.ok(enabled.outputs[0].read());
  enabled.tick();
  assert.equal(enabled.mixer.optional, null);
});

test('voice replaces optional output before its first packet and music stays cut', async () => {
  const { music, mixer, outputs, cuts, encoded, tick } = setup({ assetRoot: os.tmpdir(), waitingRoom });
  assert.equal(await music.startWaiting(channelId), true);
  tick();
  mixer.add('priority');
  assert.equal(outputs.length, 2);
  assert.equal(outputs[0].destroyed, true);
  assert.deepEqual(cuts.map(({ id, output }) => [id, output === outputs[0]]), [[channelId, true]]);
  assert.equal(await music.startWaiting(channelId), false);
  const speech = Buffer.alloc(3840);
  speech.writeInt16LE(2222);
  mixer.push('priority', speech);
  tick();
  assert.deepEqual(encoded.map(buffer => buffer.readInt16LE(0)), [500, 2222]);
  mixer.remove('priority');
  tick();
  assert.equal(mixer.optional, null);
  assert.equal(outputs.length, 2);
});

test('entrance requires a fresh authorized transition and suppresses duplicates and competing joins', async () => {
  const { music, mixer, advance } = setup({ assetRoot: os.tmpdir(), entrance });
  assert.equal(await music.onEntrance(entering({ fresh: false })), false);
  assert.equal(await music.onEntrance(entering()), false);
  await music.onEntrance(entering({ fromChannelId: channelId, toChannelId: null }));
  assert.equal(await music.onEntrance(entering({ authorized: false })), false);
  await music.onEntrance(entering({ fromChannelId: channelId, toChannelId: null }));
  assert.equal(await music.onEntrance(entering()), true);
  assert.equal(await music.onEntrance(entering({ userId: otherCaller })), false);
  await music.onEntrance(entering({ fromChannelId: channelId, toChannelId: null }));
  assert.equal(mixer.optional, null);
  assert.equal(await music.onEntrance(entering()), false);
  advance(5100);
  assert.equal(await music.onEntrance(entering()), false);
  await music.onEntrance(entering({ fromChannelId: channelId, toChannelId: null }));
  assert.equal(await music.onEntrance(entering()), true);
  music.stop('end');
});

test('pause cancels an in-flight read and a disconnected target is cut before another frame', async () => {
  let resolve;
  let signal;
  const pending = setup({ assetRoot: os.tmpdir(), waitingRoom }, {
    loadAsset: (_root, _feature, received) => {
      signal = received;
      return new Promise(done => { resolve = done; });
    },
  });
  const starting = pending.music.startWaiting(channelId);
  pending.music.stop('pause');
  assert.equal(signal.aborted, true);
  resolve(wave().subarray(44));
  assert.equal(await starting, false);
  assert.equal(pending.outputs.length, 0);
  const active = setup({ assetRoot: os.tmpdir(), waitingRoom });
  assert.equal(await active.music.startWaiting(channelId), true);
  active.disallow();
  active.tick();
  assert.equal(active.encoded.length, 0);
  assert.equal(active.outputs[0].destroyed, true);
  assert.equal(active.cuts.length, 1);
});

test('changing caller context while a clip loads invalidates that entrance', async () => {
  let resolve;
  let current = true;
  const state = setup({ assetRoot: os.tmpdir(), entrance }, {
    loadAsset: () => new Promise(done => { resolve = done; }),
  });
  const starting = state.music.onEntrance(entering({ isCurrent: () => current }));
  current = false;
  resolve(wave().subarray(44));
  assert.equal(await starting, false);
  assert.equal(state.outputs.length, 0);
});

test('asset or output failure is contained and leaves normal speech available', async () => {
  const unavailable = setup({ assetRoot: os.tmpdir(), waitingRoom }, {
    loadAsset: async () => { throw Error('private path'); },
  });
  assert.equal(await unavailable.music.startWaiting(channelId), false);
  assert.deepEqual(unavailable.failures, ['music-unavailable']);
  unavailable.mixer.play = () => { throw Error('player unavailable'); };
  unavailable.music.loadAsset = async () => wave().subarray(44);
  assert.equal(await unavailable.music.startWaiting(channelId), false);
  assert.equal(unavailable.mixer.optional, null);
  unavailable.mixer.play = () => {};
  unavailable.mixer.add('main');
  assert.equal(unavailable.mixer.sources.has('main'), true);
  unavailable.mixer.stop();
});

test('local assets are size-bounded, structurally validated and read only from the configured directory', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'shotcaller-music-'));
  t.after(async () => {
    for (const file of ['ok.wav', 'invalid.wav', 'long.wav', 'link.wav']) {
      await fs.rm(path.join(directory, file), { force: true });
    }
    await fs.rmdir(directory);
  });
  const signal = new AbortController().signal;
  const load = file => loadMusicAsset(directory, { file, maxSeconds: 1 }, signal);
  await fs.writeFile(path.join(directory, 'ok.wav'), wave());
  await fs.writeFile(path.join(directory, 'invalid.wav'), Buffer.alloc(48));
  await fs.writeFile(path.join(directory, 'long.wav'), wave(192004));
  assert.equal((await load('ok.wav')).readInt16LE(), 1000);
  await assert.rejects(load('invalid.wav'), /Invalid WAV/);
  await assert.rejects(load('long.wav'), /duration/);
  await assert.rejects(load('missing.wav'), /ENOENT/);
  await assert.rejects(load('../ok.wav'), /local WAV/);
  if (process.platform !== 'win32') {
    await fs.symlink(path.join(directory, 'ok.wav'), path.join(directory, 'link.wav'));
    await assert.rejects(load('link.wav'), /regular file/);
  }
});
