const { test } = require("node:test");
const assert = require("node:assert/strict");
const { collectAttendance } = require("./fixtures/attendance-observation-collector.cjs");

function fixture() {
  const guild = {
    id: "guild",
    available: true,
    client: { isReady: () => true },
    channels: { cache: new Map() },
    members: { cache: new Map() },
    voiceStates: { cache: new Map() }
  };
  for (const id of ["one", "two"]) guild.channels.cache.set(id, { id, guild, type: 2, name: id });
  return guild;
}

test("presence comes from Gateway states, excludes bots, and deduplicates requested channels", async () => {
  const guild = fixture();
  guild.voiceStates.cache.set("human", { id: "human", channelId: "one", mute: true });
  guild.voiceStates.cache.set("bot", { id: "bot", channelId: "one" });
  guild.members.cache.set("bot", { user: { bot: true } });
  guild.members.fetch = async ({ user }) => ({ id: user, user: { bot: false } });
  const results = await collectAttendance(guild, ["one", "two", "one"], { voiceType: 2 });
  assert.deepEqual(results, [
    { channelId: "one", name: "one", complete: true, connectedStates: [{ id: "human", mute: true, deaf: false }] },
    { channelId: "two", name: "two", complete: true, connectedStates: [] }
  ]);
});

test("unknown identity, missing channel and unavailable Gateway are incomplete, not empty", async () => {
  const guild = fixture();
  guild.voiceStates.cache.set("human", { id: "human", channelId: "one" });
  const results = await collectAttendance(guild, ["one", "missing"], { voiceType: 2 });
  assert.deepEqual(results.map(result => [result.complete, result.reason]), [
    [false, "identity-unresolved"], [false, "channel-unavailable"]
  ]);
  guild.client.isReady = () => false;
  assert.equal((await collectAttendance(guild, ["two"], { voiceType: 2 }))[0].reason, "gateway-unavailable");
});

test("hydration uses the current Gateway placement, and is bounded by count and time", async () => {
  const guild = fixture();
  guild.voiceStates.cache.set("moving", { id: "moving", channelId: "one" });
  guild.voiceStates.cache.set("unknown", { id: "unknown", channelId: "one" });
  let requests = 0;
  guild.members.fetch = async ({ user }) => {
    requests++;
    guild.voiceStates.cache.set(user, { id: user, channelId: "two", deaf: true });
    return { id: user, user: { bot: false } };
  };
  const [one, two] = await collectAttendance(guild, ["one", "two"], { voiceType: 2, hydrationLimit: 1 });
  assert.equal(requests, 1);
  assert.equal(one.complete, false);
  assert.deepEqual(one.connectedStates, []);
  assert.deepEqual(two.connectedStates, [{ id: "moving", mute: false, deaf: true }]);
  guild.members.fetch = () => new Promise(() => {});
  const [timedOut] = await collectAttendance(guild, ["one"], { voiceType: 2, timeoutMs: 10 });
  assert.equal(timedOut.reason, "identity-unresolved");
});
