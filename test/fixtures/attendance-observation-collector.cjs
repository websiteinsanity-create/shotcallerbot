'use strict';
// TEST FIXTURE ONLY (audit ATT-4). Not loaded by the bot. The bounded per-user member hydration below
// contradicts Decision 20 (no per-user Discord lookups in the snapshot path); the shipped producer is
// src/attendance-snapshot.js. Kept to preserve the VA-01 reproduction tests.

function memberFor(guild, state) {
  return guild.members.cache.get(state.id) || state.member;
}

function withDeadline(work, timeoutMs) {
  let timer;
  return Promise.race([
    Promise.resolve().then(work),
    new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); })
  ]).catch(() => undefined).finally(() => clearTimeout(timer));
}

// A local collector for VA-01. The wire schema and run identity are owned by the
// joint contract. The caller must supply the configured channel type.
async function collectAttendance(guild, ids, {
  voiceType,
  hydrationLimit = 8,
  timeoutMs = 1000
}) {
  const requested = new Set(ids);
  const states = guild.voiceStates?.cache;
  const ready = () => !!states && guild.available !== false && guild.client?.isReady?.() !== false;
  const unavailable = () => Array.from(requested, channelId => ({
    channelId, complete: false, reason: "gateway-unavailable", connectedStates: []
  }));
  if (!ready()) return unavailable();

  const hydrated = new Map();
  const pending = [];
  if (typeof guild.members.fetch === "function") {
    for (const state of states.values()) {
      if (pending.length >= hydrationLimit) break;
      if (!requested.has(state.channelId) || memberFor(guild, state)) continue;
      pending.push(withDeadline(() => guild.members.fetch({ user: state.id, cache: false }), timeoutMs)
        .then(member => { if (member?.id === state.id) hydrated.set(state.id, member); }));
    }
  }
  await Promise.all(pending);
  if (!ready()) return unavailable();

  const channels = new Map(Array.from(requested, channelId => {
    const channel = guild.channels.cache.get(channelId);
    const valid = channel?.id === channelId && channel.guild?.id === guild.id &&
      channel.type === voiceType && channel.viewable !== false;
    const result = { channelId, complete: valid, connectedStates: [] };
    if (valid) result.name = channel.name;
    else result.reason = "channel-unavailable";
    return [channelId, result];
  }));

  // Use the current Gateway cache after hydration. A REST response only
  // resolves identity, never a user's channel or mute/deaf state.
  for (const state of guild.voiceStates.cache.values()) {
    const target = channels.get(state.channelId);
    if (!target || target.reason === "channel-unavailable") continue;
    const member = memberFor(guild, state) || hydrated.get(state.id);
    if (typeof member?.user?.bot !== "boolean") {
      target.complete = false;
      target.reason = "identity-unresolved";
    } else if (!member.user.bot) {
      target.connectedStates.push({ id: state.id, mute: !!state.mute, deaf: !!state.deaf });
    }
  }
  return [...channels.values()];
}

module.exports = { collectAttendance };
