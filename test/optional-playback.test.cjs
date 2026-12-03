const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createMusicControl } = require("../src/optional-playback");

function fixture() {
  const guild = {
    id: "guild", shardId: 0, client: { isReady: () => true },
    members: { cache: new Map([["caller", { user: { bot: false } }]]) },
    voiceStates: { cache: new Map() }
  };
  const relay = {
    channelId: "waiting", guildId: guild.id, client: { isReady: () => true },
    connection: { state: { status: "ready" } }, voicePlayer: { state: {} }
  };
  const session = {
    guild, channels: [{ id: "waiting" }], relays: [relay], canCallout: () => true,
    audio: { streams: new Map(), mixer: target => ({ target }) }
  };
  const sessions = new Map([[guild.id, session]]);
  const config = {
    waitingRoom: { channelId: "waiting" },
    entrance: { callerIds: new Set(["caller"]), channelId: "waiting" }
  };
  const control = createMusicControl(sessions, new Map([[guild.id, config]]));
  return { guild, relay, session, sessions, control };
}

test("optional playback uses only the exact ready local player and cuts only its matching stream", async () => {
  const { session, relay, sessions, control } = fixture();
  await control.waiting("guild", false);
  const music = session.music;
  assert.equal(music.canPlay("waiting"), true);
  assert.equal(music.getMixer("waiting").target, relay);
  assert.equal(music.canPlay("other"), false);
  sessions.runtime = { bridge: { desired: true, belongs: () => true } };
  assert.equal(music.canPlay("waiting"), false);
  sessions.runtime.bridge.desired = false;
  relay.guildId = "other";
  assert.equal(music.canPlay("waiting"), false);
  relay.guildId = "guild";
  const stream = {};
  let stops = 0;
  relay.voicePlayer.state.resource = { playStream: stream };
  relay.voicePlayer.stop = () => stops++;
  music.cutOutput("waiting", {});
  music.cutOutput("waiting", stream);
  assert.equal(stops, 1);
});

test("an uncached departure still clears occupancy during restart and resume reconciles callers", async () => {
  const { guild, session, sessions, control } = fixture();
  await control.waiting("guild", false);
  const music = session.music;
  music.targetOccupants.add("caller");
  sessions.set(guild.id, { lifecycle: "restarting", session });
  guild.members.cache.clear();
  await control.onVoiceState({ channelId: "waiting" }, { guild, id: "caller", channelId: null });
  assert.equal(music.targetOccupants.has("caller"), false);
  sessions.set(guild.id, session);
  control.shardInterrupted(guild.shardId);
  assert.equal(music.canPlay("waiting"), false);
  guild.voiceStates.cache.set("caller", { channelId: "waiting" });
  control.shardReady(guild.shardId);
  assert.equal(music.targetOccupants.has("caller"), true);
  assert.equal(music.canPlay("waiting"), true);
});
