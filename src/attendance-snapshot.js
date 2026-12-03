"use strict";

const { randomUUID } = require("node:crypto");
const { ChannelType } = require("discord.js");

const snowflake = /^\d{15,25}$/;
const stableLifecycle = new Set(["active", "paused"]);

function parseChannels(value) {
  const tokens = typeof value === "string" ? value.split(",").map(id => id.trim()) : [];
  const ids = [...new Set(tokens)];
  if (!ids.length || ids.length > 25 || ids.some(id => !snowflake.test(id))) {
    throw Object.assign(Error("Provide 1–25 unique voice channel IDs."), { status: 400 });
  }
  return ids;
}

function createAttendanceSnapshots({ now = Date.now, newEpoch = randomUUID } = {}) {
  const sources = new WeakMap();
  const interruptedShards = new Set();
  function invalidate(guild) {
    sources.delete(guild);
  }

  function bindGateway(client) {
    const invalidateShard = shardId => {
      for (const guild of client.guilds.cache.values()) {
        if (guild.shardId === shardId) invalidate(guild);
      }
    };
    const interrupt = shardId => {
      interruptedShards.add(shardId);
      invalidateShard(shardId);
    };
    const ready = shardId => {
      invalidateShard(shardId);
      interruptedShards.delete(shardId);
    };
    const listeners = {
      shardDisconnect: (_event, shardId) => interrupt(shardId),
      shardReconnecting: interrupt,
      shardReady: ready,
      shardResume: ready,
      guildUnavailable: invalidate,
      guildDelete: invalidate
    };
    for (const [event, listener] of Object.entries(listeners)) client.on(event, listener);
    return () => {
      for (const [event, listener] of Object.entries(listeners)) client.off(event, listener);
    };
  }

  function read(guild, session, channels) {
    const states = guild.voiceStates?.cache;
    const lifecycle = session?.lifecycle || (session?.degraded ? "degraded" : session?.paused ? "paused" : "active");
    if (!states || interruptedShards.has(guild.shardId) || guild.available === false ||
        guild.client?.isReady?.() !== true) {
      invalidate(guild);
      return { status: 503, retryAfter: 2 };
    }
    if (session && (!stableLifecycle.has(lifecycle) || session.partyOperation)) {
      return { status: 503, retryAfter: 2 };
    }
    // ATT-2: while a party creation is unconfirmed or not yet attached, the session topology is not final.
    // A check taken now could count as complete although a party is missing, so it is retryable instead.
    if (session && (session.pendingPartyAdd || session.pendingCreate != null)) {
      return { status: 503, retryAfter: 2 };
    }

    let source = sources.get(guild);
    if (!source) {
      source = { epoch: newEpoch(), revision: 0 };
      sources.set(guild, source);
    }
    // ATT-1: occupancy is returned only for explicitly requested channels; the session's party set is
    // reported as IDs (sessionChannelIds) so a consumer can detect missing coverage without a second read.
    const ids = new Set(channels);
    if (ids.size > 25) return { status: 409 };
    const results = new Map([...ids].map(channelId => {
      const channel = guild.channels.cache.get(channelId);
      let reason;
      if (!channel || channel.guild?.id !== guild.id || channel.type !== ChannelType.GuildVoice) reason = "not-found";
      else if (channel.viewable !== true) reason = "inaccessible";
      const result = reason
        ? { channelId, complete: false, reason, connectedStates: [] }
        : { channelId, complete: true, name: channel.name, connectedStates: [] };
      return [channelId, result];
    }));
    // Read the binding and Gateway cache without yielding the event loop. Member
    // data resolves bot identity only. Eligibility and erasure belong to GuildHub.
    for (const state of states.values()) {
      const channel = results.get(state.channelId);
      if (!channel || channel.reason === "not-found" || channel.reason === "inaccessible") continue;
      const member = guild.members.cache.get(state.id) || state.member;
      if (typeof member?.user?.bot !== "boolean") {
        channel.complete = false;
        channel.reason = "identity-unresolved";
      } else if (!member.user.bot) {
        channel.connectedStates.push({ id: state.id, mute: !!state.mute, deaf: !!state.deaf });
      }
    }
    return { status: 200, observation: {
      observationVersion: 1,
      guildId: guild.id,
      sessionId: session?.sessionId || null,
      logicalSessionId: session?.logicalSessionId || null,
      sourceEpoch: source.epoch,
      revision: ++source.revision,
      sampledAt: new Date(now()).toISOString(),
      requestedChannelIds: [...channels],
      sessionChannelIds: (session?.channels || []).map(channel => channel.id),
      channels: [...results.values()]
    } };
  }

  return { bindGateway, invalidate, read };
}

module.exports = { createAttendanceSnapshots, parseChannels };
