"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { SessionMusic, parseMusicConfig } = require("./music");
const { activeSession } = require("./lifecycle");
const { MusicLibrary, fault } = require("./music-library");
const { MusicQueue } = require("./music-queue");
const { SharedMusic } = require("./shared-music");

const ID = /^\d{15,25}$/;
const ACTIVE_MUSIC_LIMIT = 2;

function asPercentage(value) {
  if (!Number.isInteger(value) || value < 0 || value > 100) throw fault(400, "Choose a percentage from 0 to 100.");
  return value;
}

function settingsUpdate(current, patch, tracks) {
  const next = { ...current };
  for (const key of ["volume", "ducking"]) if (patch[key] !== undefined) next[key] = asPercentage(patch[key]);
  if (patch.channelId !== undefined) {
    if (typeof patch.channelId !== "string" || !ID.test(patch.channelId)) throw fault(400, "Choose a voice channel.");
    next.channelId = patch.channelId;
  }
  if (patch.pauseAutoplay !== undefined) {
    if (typeof patch.pauseAutoplay !== "boolean") throw fault(400, "Pause autoplay must be explicitly enabled.");
    next.pauseAutoplay = patch.pauseAutoplay;
  }
  if (patch.entrance !== undefined) {
    const rule = patch.entrance;
    if (!rule || typeof rule.enabled !== "boolean") throw fault(400, "Choose whether entrance sounds are enabled.");
    if (!rule.enabled) { next.entrance = { enabled: false }; return next; }
    if (typeof rule.channelId !== "string" || !ID.test(rule.channelId)) throw fault(400, "Choose an entrance voice channel.");
    const volume = asPercentage(rule.volume ?? 50), maxSeconds = rule.maxSeconds ?? 10, cooldownSeconds = rule.cooldownSeconds ?? 60;
    if (!Number.isInteger(maxSeconds) || maxSeconds < 1 || maxSeconds > 15 ||
        !Number.isInteger(cooldownSeconds) || cooldownSeconds < 0 || cooldownSeconds > 600 ||
        (rule.onResume !== undefined && typeof rule.onResume !== "boolean")) throw fault(400, "Invalid entrance duration, cooldown or Resume setting.");
    const clips = Object.entries(rule.clips || {});
    if (!clips.length || clips.length > 100 || clips.some(([id, track]) => !ID.test(id) ||
        !tracks.some(item => item.id === track && item.durationMs <= maxSeconds * 1000))) {
      throw fault(400, "Assign available guild clips within the entrance duration limit.");
    }
    next.entrance = { enabled: true, channelId: rule.channelId, volume, maxSeconds, cooldownSeconds,
      onResume: rule.onResume ?? true, clips: Object.fromEntries(clips) };
  }
  return next;
}

function readMusicConfig(dataDir, warn = console.warn) {
  const configs = new Map();
  let fd;
  try {
    const file = path.join(dataDir, "music.json");
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 65536) throw Error("Invalid optional music settings file.");
    const bytes = Buffer.alloc(stat.size + 1);
    const length = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (length !== stat.size) throw Error("Optional music settings changed during load.");
    const settings = JSON.parse(bytes.toString("utf8", 0, length));
    for (const [guildId, raw] of Object.entries(settings)) {
      if (!/^\d{15,25}$/.test(guildId)) continue;
      try {
        const config = parseMusicConfig(raw);
        if (config.waitingRoom || config.entrance) configs.set(guildId, config);
      } catch { warn("[music] Invalid guild settings. Optional playback remains disabled."); }
    }
  } catch (error) {
    if (error.code !== "ENOENT") warn("[music] Optional settings could not be loaded.");
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return configs;
}

function createMusicControl(sessions, configs, warn = console.warn, options) {
  const recoveringShards = new Set();
  const library = options?.enabled === true && options.dataDir ? new MusicLibrary(options) : null;
  const enabled = options === undefined || !!library;
  const inScope = id => !options?.guildScope || id === options.guildScope;
  const settings = new Map();
  const settingsLoads = new Map();
  const queues = new WeakMap();
  let shared;
  async function guildSettings(guildId) {
    if (settings.has(guildId)) return settings.get(guildId);
    if (!settingsLoads.has(guildId)) {
      settingsLoads.set(guildId, library.index(guildId).then(index => {
        if (!settings.has(guildId)) settings.set(guildId, index.settings);
        return settings.get(guildId);
      }).finally(() => settingsLoads.delete(guildId)));
    }
    return settingsLoads.get(guildId);
  }
  function configuredEntrance(guildId) {
    const entrance = settings.get(guildId)?.entrance;
    if (options?.manualOnly || !entrance?.enabled) return null;
    const clips = new Map(Object.entries(entrance.clips));
    return { ...entrance, clips, callerIds: new Set(clips.keys()), volume: entrance.volume / 100,
      cooldownMs: entrance.cooldownSeconds * 1000,
      load: (trackId, signal) => library.load(guildId, trackId, signal, entrance.maxSeconds) };
  }
  function outputFor(session, channelId) {
    if (session.mainChannelId === channelId && session.main?.state.status === "ready" && session.followTarget) {
      return { target: session.followTarget, player: session.followPlayer };
    }
    const index = session.channels.findIndex(channel => channel.id === channelId);
    const relay = session.relays[index];
    if (!relay || relay.channelId !== channelId || relay.guildId !== session.guild.id ||
        relay.client.isReady?.() === false || relay.connection?.state.status !== "ready") return null;
    return { target: relay, player: relay.voicePlayer };
  }
  function stable(session) {
    const guild = session.guild;
    return activeSession(sessions, guild.id) === session && !session.muted && !session.degraded &&
      !recoveringShards.has(guild.shardId) && guild.available !== false && guild.client.isReady() && !!session.audio;
  }
  function priorityActive(session) {
    return !!session.audio?.streams.size || [session.priorityHeld, session.calloutOpen].some(flags =>
      flags && [...flags].some(([id, held]) => held && session.canCallout(id)));
  }
  function cutOutput(player, stream) {
    if (player?.state.resource?.playStream === stream) player.stop(true);
  }
  function activeLocalCount(){
    return [...sessions.values()].filter(record => (record.session || record).music?.active).length;
  }
  function sessionMusic(session) {
    if (!enabled || !session?.guild || !inScope(session.guild.id) || (!library && !configs.has(session.guild.id))) return null;
    const guild = session.guild;
    const config = session.music?.config || { ...configs.get(guild.id) };
    if (library && settings.get(guild.id)?.entrance) config.entrance = configuredEntrance(guild.id);
    const canPlay = (channelId, trigger) => {
      const bridge = sessions.runtime?.bridge;
      const fits = !library || session.music?.active ||
        activeLocalCount()+Number(!!shared?.queue.music.active)<ACTIVE_MUSIC_LIMIT;
      return stable(session) && fits && (!session.paused || (library && trigger !== "entrance")) &&
        (!(bridge?.desired && bridge.belongs(guild.id)) || (!!library && trigger !== "entrance")) &&
        (library || !session.audio.streams.size) && !!outputFor(session, channelId);
    };
    session.music ||= new SessionMusic({
      config, canPlay,
      ducking: library ? (voiced, trigger) => {
        const active = voiced || priorityActive(session);
        const rules = settings.get(guild.id) || {};
        const volume = trigger === "entrance" ? 1 : (rules.volume ?? 50) / 100;
        return volume * (active ? 1 - (rules.ducking ?? 100) / 100 : 1);
      } : undefined,
      getMixer(channelId) {
        const output = outputFor(session, channelId);
        return output && session.audio?.mixer(output.target);
      },
      cutOutput: (channelId, stream) => cutOutput(outputFor(session, channelId)?.player, stream),
      onFailure: () => warn("[music] Optional playback failed.")
    });
    return session.music;
  }

  function queueFor(session) {
    if (!queues.has(session)) queues.set(session, new MusicQueue(sessionMusic(session), library, session.guild.id));
    return queues.get(session);
  }

  function sharedStatus(guildId) {
    const bridge = sessions.runtime?.bridge;
    if (shared && (bridge !== shared.bridge || bridge.id !== shared.bridgeId ||
        !bridge.active || !bridge.canControlSharedMusic?.(shared.owner))) {
      shared.queue.stop();
      shared = undefined;
    }
    if (!shared) return null;
    return shared.owner === guildId ? shared.queue.snapshot() : { playing: !!shared.queue.current };
  }

  async function sharedCommand(guildId, action, body) {
    const bridge = sessions.runtime?.bridge;
    if (!options.sharedEnabled) throw fault(503, "Shared playback remains disabled pending bridge validation.");
    if (!bridge?.active || !bridge.routingReady) throw fault(409, "Shared playback requires an active bridge.");
    if (!bridge.canControlSharedMusic?.(guildId)) throw fault(403, "Your guild cannot control shared playback.");
    sharedStatus(guildId);
    const members = bridge.guilds.map(id => activeSession(sessions, id));
    if (members.length !== 2 || members.some(session => !session || !stable(session) || session.paused)) {
      throw fault(409, "Both sessions need ready local playback targets.");
    }
    const bridgeId = bridge.id;
    if (!shared || (shared.owner !== guildId && action === "enqueue" && !shared.queue.current)) {
      const music = new SharedMusic({
        allowed: () => bridge === sessions.runtime?.bridge && bridge.id === bridgeId && bridge.active &&
          bridge.routingReady && bridge.canControlSharedMusic?.(guildId) &&
          activeLocalCount()<ACTIVE_MUSIC_LIMIT &&
          members.every(session => stable(session) && !session.paused),
        getTargets: () => members.map(session => {
          const id = settings.get(session.guild.id)?.channelId ?? session.commandVoice?.id;
          const output = outputFor(session, id);
          if (!output) return null;
          return { mixer: session.audio.mixer(output.target),
            current: () => outputFor(session, id)?.target === output.target,
            cutOutput: stream => cutOutput(output.player, stream) };
        }).filter(Boolean),
        ducking: voiced => {
          const rule = settings.get(guildId) || {};
          const held = voiced || members.some(priorityActive);
          return (rule.volume ?? 50) / 100 * (held ? 1 - (rule.ducking ?? 100) / 100 : 1);
        },
        onFailure: () => warn("[music] Shared playback failed.")
      });
      for (const session of members) {
        const local=sessionMusic(session);
        local.onSharedPriority=()=>music.onPriority();
        local.stopShared=reason=>{
          if(reason!=='bridge-permission-revoked' || session.guild.id===guildId)music.stop(reason);
        };
      }
      shared = { bridge, bridgeId, owner: guildId, queue: new MusicQueue(music, library, guildId) };
    }
    const { queue, owner } = shared;
    if (owner !== guildId && (action === "enqueue" || (action === "play" && body.trackId !== undefined))) {
      throw fault(409, "Stop the shared queue before selecting a track from another guild.");
    }
    await Promise.all(members.map(session => guildSettings(session.guild.id)));
    if (shared?.queue !== queue || bridge !== sessions.runtime?.bridge || !bridge.active ||
        !bridge.canControlSharedMusic?.(guildId)) throw fault(409, "Shared playback authority changed.");
    return controlQueue(queue, guildId, action,
      { ...body, channelId: settings.get(owner)?.channelId ?? members.find(session => session.guild.id === owner).commandVoice?.id },
      owner === guildId);
  }

  async function controlQueue(queue, guildId, action, body, showQueue = true) {
    if (action === "enqueue") {
      const { tracks, playlists } = await library.index(guildId);
      const list = playlists.find(item => item.id === body.playlistId);
      if (list) queue.enqueue(list.trackIds);
      else if (tracks.some(item => item.id === body.trackId)) queue.enqueue([body.trackId]);
      else throw fault(404, "Choose a track or playlist from this guild.");
    } else if (action === "play") {
      const channelId = body.channelId ?? queue.channelId ?? settings.get(guildId)?.channelId;
      if (!channelId || typeof channelId !== "string" || !ID.test(channelId)) throw fault(400, "Choose a session voice channel.");
      if (body.trackId !== undefined && !(await library.index(guildId)).tracks.some(item => item.id === body.trackId)) {
        throw fault(404, "Track not found in this guild.");
      }
      if (!await queue.play(channelId, body.trackId)) throw fault(409, "Playback is unavailable in the current session.");
    } else if (action === "pause") queue.pause();
    else if (action === "stop") queue.stop();
    else if (action === "skip") await queue.skip();
    else if (action === "shuffle") queue.shuffle();
    else if (action === "repeat" && ["off", "one", "all"].includes(body.value)) queue.repeat = body.value;
    else throw fault(400, "Unknown music action or invalid option.");
    return showQueue ? queue.snapshot() : { playing: !!queue.current };
  }

  return {
    async command(guildId, action, body = {}) {
      if (!library) {
        if (action === "state") return { enabled: false };
        throw fault(503, "Music remains disabled pending runtime validation.");
      }
      if (!inScope(guildId)) throw fault(403, "Music is enabled only for the configured guild.");
      const session = activeSession(sessions, guildId);
      if (action === "upload") return library.upload(guildId, body);
      if (action === "delete") {
        const result = await library.remove(guildId, body.trackId);
        settings.set(guildId, (await library.index(guildId)).settings);
        if (session) {
          const queue = queueFor(session);
          queue.items = queue.items.filter(id => id !== body.trackId);
          if (queue.current === body.trackId) queue.stop();
          if (session.music.active?.trigger === "entrance") session.music.stop("library-updated");
        }
        return result;
      }
      if (action === "playlist-save" || action === "playlist-delete") return library.playlist(guildId, body, action === "playlist-delete");
      if (action === "settings") {
        const result = await library.settings(guildId, (old, tracks) => settingsUpdate(old, body, tracks));
        settings.set(guildId, result);
        if (session?.music?.active?.trigger === "entrance") session.music.stop("settings-changed");
        return result;
      }
      await guildSettings(guildId);
      if (action === "state") {
        const index = await library.index(guildId);
        const bridge = sessions.runtime?.bridge;
        return { enabled: true, ...index, playback: session ? queueFor(session).snapshot() : null,
          shared: options.sharedEnabled && bridge?.belongs(guildId) ? sharedStatus(guildId) : null };
      }
      if (body.mode === "alliance-shared") return sharedCommand(guildId, action, body);
      if (!session) throw fault(409, "Music requires an active session.");
      if (options?.manualOnly && (activeSession(sessions, guildId) !== session ||
          typeof body.sessionId !== "string" || body.sessionId !== session.sessionId)) {
        throw fault(409, "This session changed. Refresh before changing music.");
      }
      if (body.mode !== undefined && body.mode !== "guild-internal") throw fault(400, "Unknown playback mode.");
      return controlQueue(queueFor(session), guildId, action, body);
    },
    async waiting(guildId, start) {
      const session = activeSession(sessions, guildId);
      const music = sessionMusic(session);
      if (!music?.config.waitingRoom) return false;
      if (start) return music.startWaiting(music.config.waitingRoom.channelId);
      return music.stopWaiting();
    },
    async onVoiceState(oldState, newState) {
      const guild = newState.guild;
      if (options?.manualOnly || !inScope(guild.id) || oldState.channelId === newState.channelId) return;
      const record = sessions.get(guild.id);
      const session = record?.session || record;
      if (library && session) await guildSettings(guild.id);
      const music = sessionMusic(session);
      if (!music?.config.entrance) return;
      const authorized = () => guild.members.cache.get(newState.id)?.user?.bot === false &&
        session.canCallout(newState.id);
      return music.onEntrance({
        userId: newState.id,
        fromChannelId: oldState.channelId,
        toChannelId: newState.channelId,
        authorized: authorized(),
        fresh: activeSession(sessions, guild.id) === session &&
          guild.client.isReady() && !recoveringShards.has(guild.shardId),
        isCurrent: () => guild.voiceStates.cache.get(newState.id)?.channelId === newState.channelId && authorized()
      });
    },
    async sessionPaused(session) {
      session.music?.onPaused();
      if (!library || options?.manualOnly || !inScope(session.guild.id)) return false;
      const { pauseAutoplay, channelId } = await guildSettings(session.guild.id);
      if (!pauseAutoplay || !channelId || !session.paused) return false;
      return queueFor(session).play(channelId, undefined, "pause");
    },
    async sessionResumed(session) {
      if (!library || options?.manualOnly || !inScope(session.guild.id)) return false;
      const guild = session.guild;
      await guildSettings(guild.id);
      const music = sessionMusic(session);
      const userId = session.mainCaller.id;
      return music.onResume({ userId, isCurrent: () => session.mainCaller.id === userId &&
        guild.members.cache.get(userId)?.user?.bot === false && session.canCallout(userId) &&
        guild.voiceStates.cache.get(userId)?.channelId === music.config.entrance?.channelId });
    },
    shardInterrupted(shardId) {
      recoveringShards.add(shardId);
      for (const record of sessions.values()) {
        const session = record.session || record;
        if (session.guild?.shardId === shardId) {
          session.music?.stop("gateway-interrupted");
          session.music?.stopShared?.("gateway-interrupted");
        }
      }
    },
    shardReady(shardId) {
      for (const record of sessions.values()) {
        const session = record.session || record;
        if (session.guild?.shardId === shardId) session.music?.reconcileOccupants(session.guild.voiceStates.cache);
      }
      recoveringShards.delete(shardId);
    }
  };
}

module.exports = { createMusicControl, readMusicConfig };
