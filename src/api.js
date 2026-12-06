"use strict";
// A small authenticated HTTP control API for an external panel (Guild Hall) to read and drive a session
// without going through Discord. Everything here mirrors an existing Discord button/menu handler in
// index.js one-for-one - same fields, same side effects - so the two control surfaces can never drift
// into disagreeing about what "muted" or "dedicated" means.
//
// Auth is a single shared secret (CONTROL_API_KEY), checked against every request's Authorization header.
// It authenticates the CALLING SERVER, not a specific Discord member - so unlike the Discord-side buttons,
// there is no per-member permission check here. Whoever holds the key can do anything this file exposes;
// keep it secret, and let the panel's own login system decide who gets to click its buttons.
const { ChannelType } = require("discord.js");
const config = require("./config");
const sessionModule = require("./session");
const { Session } = sessionModule;
const MAX_ADDITIONAL_CALLERS = sessionModule.MAX_ADDITIONAL_CALLERS || 16;
const lastchannel = require("./lastchannel");
const { diagnosticsFor } = require("./diagnostics");
const {idOf,reserveStart,completeStart,endSession,restartSession,closeParty,createParty,distributePlayers,cancelStart,reconcilePartyAdd,resolvePendingPartyAdd,resolvePendingCreate}=require("./lifecycle");
const {preflight}=require("./preflight");
const {createOperation,operationId,recentOperations}=require("./operations");
const newOperation=(guildId,id,sessionId)=>createOperation({id,guildId,sessionId,secrets:[config.mainToken,config.controlApiKey,...config.relayTokens]});

function send(res, status, body) {
  const json = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(json) });
  res.end(json);
}

function readJsonBody(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > limit) {
        reject(Object.assign(Error("Request body too large."), { status: 413 }));
        data = "";
        req.removeAllListeners("data");
        req.resume?.();
      }
    });
    req.on("end", () => {
      if (!data) return resolve({});
      try {
        const body = JSON.parse(data);
        if (!body || typeof body !== "object" || Array.isArray(body)) throw Error();
        resolve(body);
      } catch { reject(Object.assign(Error("Body must be a JSON object."), { status: 400 })); }
    });
    req.on("error", reject);
  });
}

// AUD-2: music request bodies are read as bytes; anything larger than 64 KiB is parsed (and an upload's
// base64 validated and decoded) in a worker thread so the 20 ms voice clock is never blocked.
const OFF_THREAD_BYTES = 65536;
const MAX_PRESENCE_CHANNELS = 50, MAX_PRESENCE_LOOKUPS = 25;
function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0, done = false;
    req.on("data", chunk => {
      if (done) return;
      const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      size += part.length;
      if (size > limit) {
        done = true; chunks.length = 0;
        reject(Object.assign(Error("Request body too large."), { status: 413 }));
        req.removeAllListeners("data"); req.resume?.(); return;
      }
      chunks.push(part);
    });
    req.on("end", () => {
      if (done) return; done = true;
      // Copy into a dedicated ArrayBuffer that can be transferred to the worker without another copy.
      const raw = Buffer.from(new ArrayBuffer(size));
      let offset = 0; for (const part of chunks) { part.copy(raw, offset); offset += part.length; }
      resolve(raw);
    });
    req.on("error", reject);
  });
}
let musicParsing = false;
async function parseMusicBody(raw) {
  if (!raw.length) return {};
  if (raw.length <= OFF_THREAD_BYTES) {
    try {
      const body = JSON.parse(raw.toString("utf8"));
      if (!body || typeof body !== "object" || Array.isArray(body)) throw Error();
      return body;
    } catch { throw Object.assign(Error("Body must be a JSON object."), { status: 400 }); }
  }
  if (musicParsing) throw Object.assign(Error("Another music upload is being processed."), { status: 409 });
  musicParsing = true;
  const { Worker } = require("node:worker_threads");
  const { UPLOAD_BYTES } = require("./music-library");
  const buffer = raw.buffer.byteLength === raw.length && raw.byteOffset === 0 ? raw.buffer : Uint8Array.from(raw).buffer;
  const worker = new Worker(require("node:path").join(__dirname, "music-upload-worker.js"),
    { workerData: { buffer, length: raw.length }, transferList: [buffer], env: {}, resourceLimits: { maxOldGenerationSizeMb: 256 } });
  try {
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Object.assign(Error("Upload processing exceeded its time budget."), { status: 400 })), 15000);
      worker.once("message", message => { clearTimeout(timer); resolve(message); });
      worker.once("error", () => { clearTimeout(timer); reject(Object.assign(Error("Upload processing failed."), { status: 400 })); });
      worker.once("exit", code => { clearTimeout(timer); reject(Object.assign(Error("Upload processing failed."), { status: 400 })); });
    });
    if (result.error) throw Object.assign(Error(result.error.message), { status: result.error.status });
    const body = result.body;
    if (result.bytes) body[UPLOAD_BYTES] = Buffer.from(result.bytes.buffer, result.bytes.byteOffset, result.bytes.byteLength);
    return body;
  } finally {
    musicParsing = false;
    worker.terminate().catch(() => {});
  }
}

// SEC-5: constant-time key comparison (hash both sides to equal length) and a per-address brake on
// failed attempts: 20 failures within 60 s block that address (even with the right key) for 60 s.
const AUTH_WINDOW_MS = 60000, AUTH_MAX_FAILURES = 20, AUTH_BLOCK_MS = 60000, AUTH_TRACKED = 1000;
const authFailures = new Map();
const keyDigest = value => require("node:crypto").createHash("sha256").update(String(value)).digest();
function clientAddress(req) { return req.socket?.remoteAddress || req.connection?.remoteAddress || "unknown"; }
function throttled(req, now = Date.now()) {
  const entry = authFailures.get(clientAddress(req));
  return !!entry && entry.blockedUntil > now;
}
function recordFailure(req, now = Date.now()) {
  const address = clientAddress(req);
  let entry = authFailures.get(address);
  if (!entry || now - entry.windowStart > AUTH_WINDOW_MS) entry = { windowStart: now, count: 0, blockedUntil: 0 };
  entry.count++;
  if (entry.count >= AUTH_MAX_FAILURES) entry.blockedUntil = now + AUTH_BLOCK_MS;
  authFailures.delete(address); authFailures.set(address, entry);
  while (authFailures.size > AUTH_TRACKED) authFailures.delete(authFailures.keys().next().value);
}
function authorized(req) {
  if (!config.controlApiKey) return false; // no key configured = control API stays off entirely
  if (throttled(req)) { req.authThrottled = true; return false; }
  const header = req.headers["authorization"] || "";
  const m = /^Bearer (.+)$/.exec(header);
  const ok = !!m && require("node:crypto").timingSafeEqual(keyDigest(m[1]), keyDigest(config.controlApiKey));
  if (!ok) recordFailure(req);
  return ok;
}
function sendUnauthorized(req, res) {
  if (req.authThrottled) { res.setHeader?.("Retry-After", String(AUTH_BLOCK_MS / 1000)); send(res, 429, { error: "Too many failed attempts." }); }
  else send(res, 401, { error: "Unauthorized" });
}

// The session's control-panel-facing shape: plain JSON-safe data, no Discord.js objects. Kept separate
// from Session#panel() (which builds a Discord embed) so a change to one can't silently break the other.
//
// connectedUserIds/connectedStates (alongside the existing `connected` count): who, not just how many, is
// a non-bot member of that party's voice channel right now. `channel.members` is discord.js's own live view
// (kept current by the gateway's voice-state events, not polled), so this is exact at the moment it's read.
// Added for Guild Hall's voice-presence attendance tracking - it already knows each player's Discord id
// (that's what "owner" already is on its side), so handing back the ids themselves is what lets it match
// "this person is in Party 2's channel" to "this character belongs to that person" without this bot needing
// to know anything about characters, parties-as-Guild-Hall-knows-them, or attendance at all.
// connectedStates adds each of those same people's own mute/deaf state (`.voice.mute`/`.voice.deaf` are
// discord.js's already-combined self-OR-server booleans) - Guild Hall's own "don't count someone fully
// muted" setting needs that, and would otherwise have no way to tell a player just listening along without
// a mic from one who's actually AFK with voice chat closed entirely. Kept alongside `connected`/
// `connectedUserIds`, not replacing them, so anything reading just those is unaffected.
const {readPresence,presenceOf}=require("./presence");
function legacySessionState(state) {
  // RC4 retries both values, but renders Cancel Start only for "starting".
  return ["restarting", "recovering", "closing-party", "validating-end", "degraded", "cancelling-start"].includes(state) ? "stopping" : state;
}

function sessionStatus(s, client) {
  if (!s) return { active: false, sessionId: null, sessionState: "inactive" };
  if (s.lifecycle || s.degraded) {
    // RC4 treats inactive states other than starting/stopping as a terminal event.
    const lifecycleState = s.lifecycle || "degraded";
    const sessionState = legacySessionState(lifecycleState);
    return {
      active: false, sessionId: s.startAttemptId || idOf(s), logicalSessionId: s.logicalSessionId || null,
      startAttemptId: s.startAttemptId || null,
      operationId: s.operationId || null, sessionState, lifecycleState,
      connectionIssue: !!s.degraded,
      operations: recentOperations(s.guild?.id || s.session?.guild?.id),
      diagnostics: { ...diagnosticsFor(null, client, config.relayTokens.length, sessionState === "starting"), sessionState }
    };
  }
  const names = (set) => [...set];
  return {
    active: true,
    sessionId:idOf(s),logicalSessionId:s.logicalSessionId || null,operationId:s.operationId || null,sessionState:"active",lifecycleState:s.paused?"paused":"active",connectionIssue:s.relays.some(r=>r.connection?.state.status!=="ready" || r.client?.isReady?.()===false),operations:recentOperations(s.guild?.id),
    diagnostics: diagnosticsFor(s, client || s.guild?.client, config.relayTokens.length),
    partyOperation: s.partyOperation?.kind || null,
    pendingCreate: s.pendingCreate ?? null,
    pendingPartyRecoveries: s.pendingPartyRecoveries?.size || 0,
    pendingPartyAdd: s.pendingPartyAdd || null,
    pendingPartyClose: s.pendingPartyClose || null,
    muted: s.muted,paused:!!s.paused,mainCaller:s.mainCaller?.snapshot() || null,audioTelemetry:s.audio?{...s.audio.stats,lastPrioritySignal:s.lastPrioritySignal || null}:null,
    dedicated: names(s.dedicated),
    additionalCallers: names(s.additionalCallers),
    callerRoleId: s.callerRoleId,
    bridge: s.bridge ? { active: !!s.bridge.active, partnerGuildId: s.bridge.partnerGuildId || null } : null,
    parties: s.channels.map((c, i) => ({ index: i + 1, channelId: c.id, name: c.name, voiceState:s.relays[i]?.connection?.state.status || null,connectionIssue:!!s.relays[i] && (s.relays[i].connection?.state.status!=="ready" || s.relays[i].client?.isReady?.()===false), ...presenceOf(c) })),
  };
}

// Returns true if this request was an API call (handled here, response already sent or in flight),
// false if the caller (index.js's health server) should keep looking at it (e.g. GET /health).
async function handleApi(req, res, sessions, client) {
  let url;
  try { url = new URL(req.url, "http://localhost"); } catch { return false; }

  const chans = /^\/api\/guilds\/(\d{15,25})\/voice-channels\/?$/.exec(url.pathname);
  if (chans) {
    if (!authorized(req)) { sendUnauthorized(req, res); return true; }
    if (req.method !== "GET") { send(res, 404, { error: "Not found" }); return true; }
    const guild = client.guilds.cache.get(chans[1]);
    if (!guild) { send(res, 404, { error: "This bot is not in that server." }); return true; }
    const channels = [...guild.channels.cache.values()]
      .filter((c) => c.type === ChannelType.GuildVoice)
      .sort((a, b) => a.rawPosition - b.rawPosition)
      .map((c) => ({ id: c.id, name: c.name }));
    send(res, 200, { channels });
    return true;
  }

  // Presence for arbitrary voice channels, independent of any session - Guild Hall's "other channels always
  // tracked" setting (Admin > Events) needs this for channels that are never part of a Shotcaller session at
  // all (a standing "Main" voice channel, say), so it can't reuse the session-scoped `parties` list above.
  // ?channels=id1,id2,... ; a channel this bot can't find (wrong id, not a voice channel, bot kicked from it
  // since it was picked) comes back with found:false rather than failing the whole request - one stale
  // pick in Guild Hall's list shouldn't stop every other channel from reporting.
  const vp = /^\/api\/guilds\/(\d{15,25})\/voice-presence\/?$/.exec(url.pathname);
  if (vp) {
    if (!authorized(req)) { sendUnauthorized(req, res); return true; }
    if (req.method !== "GET") { send(res, 404, { error: "Not found" }); return true; }
    const guild = client.guilds.cache.get(vp[1]);
    if (!guild) { send(res, 404, { error: "This bot is not in that server." }); return true; }
    if(client.isReady?.()===false){send(res,503,{error:"Discord gateway is not ready; voice presence is unknown."});return true;}
    const ids = [...new Set((url.searchParams.get("channels") || "").split(",").map((s) => s.trim()).filter(Boolean))];
    // SEC-3: bounded per request. 50 covers 12 session parties plus GuildHub's configured extra channels;
    // at most 25 uncached channels are looked up over REST, the rest report found:false.
    if (ids.length > MAX_PRESENCE_CHANNELS) { send(res, 400, { error: `Request at most ${MAX_PRESENCE_CHANNELS} voice channels.` }); return true; }
    const channels = await readPresence(guild,ids,{voiceType:ChannelType.GuildVoice,maxLookups:MAX_PRESENCE_LOOKUPS});
    send(res, 200, { channels });
    return true;
  }

  // Exposed only by a contract test harness. Startup intentionally supplies no producer.
  const attendance = /^\/api\/guilds\/(\d{15,25})\/attendance-snapshot\/?$/.exec(url.pathname);
  if (attendance) {
    if (!authorized(req)) { sendUnauthorized(req, res); return true; }
    if (req.method !== "GET" || !sessions.attendancePreview) {
      send(res, 404, { error: "Not found" }); return true;
    }
    const guild = client.guilds.cache.get(attendance[1]);
    if (!guild) { send(res, 404, { error: "Guild unavailable" }); return true; }
    try {
      const {parseChannels}=require("./attendance-snapshot");
      const ids = parseChannels(url.searchParams.get("channels"));
      const session = sessions.get(guild.id);
      if (!session && sessions.runtime?.pendingStatus?.(guild.id)) {
        res.setHeader("Retry-After", "2");
        send(res, 503, { error: "Session recovery is in progress." }); return true;
      }
      const result = sessions.attendancePreview.read(guild, session, ids);
      if (result.retryAfter) res.setHeader("Retry-After", String(result.retryAfter));
      send(res, result.status, result.observation ?? {
        error: result.status === 409 ? "The complete channel set exceeds the observation bound." : "Voice continuity unavailable."
      });
    } catch (error) {
      send(res, error.status || 500, { error: error.status === 400 ? error.message : "Observation unavailable." });
    }
    return true;
  }

  const callers=/^\/api\/guilds\/(\d{15,25})\/callers\/?$/.exec(url.pathname);
  if(callers){
    if(!authorized(req)){sendUnauthorized(req,res);return true;}
    if(req.method!=='GET'){send(res,404,{error:'Not found'});return true;}
    const guild=client.guilds.cache.get(callers[1]);if(!guild){send(res,404,{error:'Guild unavailable'});return true;}
    try{await guild.members.fetch();const allowed=[config.shotcallerRoleName,config.additionalCallerRoleName,config.officerRoleName,config.leaderRoleName].map(n=>n.toLowerCase());
      send(res,200,{callers:[...guild.members.cache.values()].filter(m=>!m.user.bot && (m.permissions.has(require('discord.js').PermissionFlagsBits.Administrator) || m.roles.cache.some(r=>allowed.includes(r.name.toLowerCase())))).map(m=>({id:m.id,name:m.displayName}))});
    }catch{send(res,502,{error:'Caller lookup failed'});}return true;
  }
  const m = /^\/api\/guilds\/(\d{15,25})\/session(\/[a-z-]+)?\/?$/.exec(url.pathname);
  if (!m) return false;

  if (!authorized(req)) { sendUnauthorized(req, res); return true; }

  const guildId = m[1];
  const sub = m[2] || "";
  const s = sessions.get(guildId);

  try {
    const bridge=sessions.runtime?.bridge;
    const admin=req.headers['x-shotcaller-admin']==='true' && guildId===config.insanityGuildId;
    if (sub === "/music" && ["GET", "POST"].includes(req.method)) {
      if (!sessions.music?.command || config.musicEnabled !== true) {
        send(res, 404, { error: "Music controls are unavailable." }); return true;
      }
      // SEC-6: only guilds this bot is in have a music library; unknown IDs never create storage. The admin
      // header is GuildHub's per-guild administrator approval (D10: each guild manages its own local music).
      if (!client?.guilds?.cache?.has?.(guildId)) { send(res, 404, { error: "This bot is not in that server." }); return true; }
      if (config.musicGuildId && guildId !== config.musicGuildId) {
        send(res, 403, { error: "Music is enabled only for the configured guild." }); return true;
      }
      const guildAdmin = req.headers["x-shotcaller-admin"] === "true";
      if (req.method === "GET") {
        send(res, 200, await sessions.music.command(guildId, "state")); return true;
      }
      const actions = new Set(["upload", "delete", "playlist-save", "playlist-delete", "enqueue", "play", "pause", "stop", "skip", "shuffle", "repeat", "settings"]);
      const administrative = new Set(["upload", "delete", "playlist-save", "playlist-delete", "settings"]);
      const body = await parseMusicBody(await readRawBody(req, guildAdmin ? 16_000_000 : 16_000));
      if (!actions.has(body.action)) { send(res, 400, { error: "Unknown music action." }); return true; }
      if (administrative.has(body.action) && !guildAdmin) {
        send(res, 403, { error: "GuildHub administrator approval is required for this action." }); return true;
      }
      try {
        send(res, 200, await sessions.music.command(guildId, body.action, body));
      } catch (error) {
        send(res, error.status || 400, { error: error.status ? error.message : "Music action unavailable." });
      }
      return true;
    }
    if(sub==='/bridge' && req.method==='POST'){
      if(!bridge?.belongs(guildId))throw Object.assign(Error('Configure INSANITY_GUILD_ID and ALLIANCE_GUILD_ID.'),{status:409});
      const body=await readJsonBody(req);send(res,200,bridge.configure(guildId,body.action,body,admin));return true;
    }
    if (sub === "" && req.method === "GET") {
      const pending = !s && sessions.runtime?.pendingStatus?.(guildId);
      const status = s ? sessionStatus(s, client) : {
        active: false, sessionId: null, logicalSessionId: pending?.logicalSessionId || null,
        sessionState: pending ? legacySessionState(pending.sessionState) : "inactive",
        lifecycleState: pending?.sessionState || "inactive",
        pendingCreate: pending?.pendingCreate ?? null,
        pendingPartyAdd: pending?.pendingPartyAdd || null,
        pendingPartyClose: pending?.pendingPartyClose || null,
        ...(pending?.quarantined ? { quarantined: true } : {}),
        operations: recentOperations(guildId), lastVoiceChannel: lastchannel.get(guildId),
        diagnostics: diagnosticsFor(null, client, config.relayTokens.length, !!pending)
      };
      send(res, 200, { ...status, bridge: sessions.runtime?.snapshot(guildId, admin),
        partyDestinationDefaultId: config.partyCloseDestinations?.get(guildId) || null });
      return true;
    }

    if(sub==="/preflight" && req.method==="POST"){
      const body=await readJsonBody(req),guild=client.guilds.cache.get(guildId),operation=newOperation(guildId,body.operationId);
      const existingId=idOf(sessions.get(guildId));
      try{
        if(sessions.has(guildId) && !(body.allowActive===true && !sessions.get(guildId).lifecycle))throw Object.assign(Error('Shotcaller is active or transitioning.'),{status:409});
        if(!guild)throw Object.assign(Error('This bot is not in that server.'),{status:404});
        const channel=await guild.channels.fetch(String(body.channelId || ''));
        const result=await preflight({guild,channel,count:body.count,config,client,operation});
        if(idOf(sessions.get(guildId))!==existingId)throw Object.assign(Error('Session changed during preflight. Try again.'),{status:409});
        send(res,200,{...result,operationId:operation.id,existingSessionId:existingId});
      }catch(error){send(res,error.status || 502,{error:error.message,operationId:operation.id});}
      return true;
    }

    if (sub === "/start" && req.method === "POST") {
      // Same guard as the Discord command: one session per guild, whoever claims the (synchronous) slot
      // first wins. Lifecycle records keep the slot reserved through start and teardown.
      if (sessions.has(guildId)) { send(res, 409, { error: "A Shotcaller session is already active." }); return true; }
      const body = await readJsonBody(req);
      const requestedCount = Number(body.count);
      const count = Math.min(12,requestedCount);
      if (!Number.isInteger(requestedCount) || requestedCount < 1) { send(res, 400, { error: "count must be a positive whole number; at most 12 channels are started." }); return true; }
      if(body.dedicatedCallerId && !/^\d{15,25}$/.test(String(body.dedicatedCallerId))){send(res,400,{error:"Choose a valid main caller Discord user id."});return true;}
      const channelId = String(body.channelId || "");
      if (!/^\d{15,25}$/.test(channelId)) { send(res, 400, { error: "channelId must be a Discord voice channel id." }); return true; }
      const guild = client.guilds.cache.get(guildId);
      if (!guild) { send(res, 404, { error: "This bot is not in that server." }); return true; }
      // Claim the common Discord/HTTP slot before the asynchronous channel lookup.
      const opId=operationId(body.operationId);
      const reservation=reserveStart(sessions,guildId);reservation.operationId=opId;
      const operation=newOperation(guildId,opId,reservation.sessionId);
      try {
        const s2=await completeStart(sessions,guildId,reservation,async()=>{
          let channel;try{channel=await guild.channels.fetch(channelId);}catch{}
          if(!channel || channel.type!==ChannelType.GuildVoice){const e=Error('That channel is not a voice channel in this server.');e.status=400;throw e;}
          await preflight({guild,channel,count,config,client,operation});
          const session=new Session(guild,channel,body.dedicatedCallerId?String(body.dedicatedCallerId):null,count);session.operation=operation;session.operationId=opId;return session;
        });
        // Optional display renames must not hold session activation or resurrect a stopped session.
        const names=Array.isArray(body.partyNames)?body.partyNames:[];
        for(let i=1;i<s2.channels.length;i++)if(names[i-1])s2.channels[i].setName(String(names[i-1]).slice(0,80)).catch(e=>console.warn('[api] party rename failed:',e.message));
        lastchannel.remember(guildId,s2.commandVoice);
        send(res,200,sessionStatus(s2,client));
      }catch(e){operation.event('start.failed',{error:e,status:'failed'});send(res,e.status || 502,{error:e.message || 'Could not start Shotcaller.',operationId:opId});}
      return true;
    }

    if (sub === "/cancel-start" && req.method === "POST") {
      const body = await readJsonBody(req);
      send(res, 200, await cancelStart(sessions, guildId, body.startAttemptId));
      return true;
    }
    if (!s && sub !== "/stop") { send(res, 409, { error: "No active Shotcaller session for this guild." }); return true; }
    if(s?.lifecycle && sub!=="/stop"){send(res,409,{error:"Session is transitioning."});return true;}

    if (sub === "/stop" && req.method === "POST") {
      const body=await readJsonBody(req);
      if (sessions.get(guildId) !== s) throw Object.assign(Error("Session changed. Refresh before stopping it."), { status: 409 });
      let endOptions;
      if (body.mode !== undefined) {
        if (!["move", "disconnect"].includes(body.mode) ||
            (body.mode === "move" && !/^\d{15,25}$/.test(String(body.destinationId || "")))) {
          send(res, 400, { error: "Choose disconnect or provide a destination voice channel for move." });
          return true;
        }
        endOptions = { mode: body.mode, destinationId: body.mode === "move" ? String(body.destinationId) : undefined };
      }
      if (!s && sessions.runtime?.pendingStatus?.(guildId)) {
        if (typeof sessions.runtime.endPersisted !== "function") {
          throw Object.assign(Error("Persisted session recovery or cleanup is still pending."), { status: 409 });
        }
        send(res, 200, sessions.runtime.endPersisted(guildId, {
          endOptions: endOptions && (endOptions.mode === "move" ? endOptions : { mode: "disconnect" }),
          logicalSessionId: typeof body.logicalSessionId === "string" ? body.logicalSessionId : undefined
        }));
        return true;
      }
      if (["starting", "cancelling-start"].includes(s?.lifecycle) && s.startAttemptId && body.sessionId === s.startAttemptId) {
        send(res, 200, await cancelStart(sessions, guildId, body.sessionId));
        return true;
      }
      if (s?.lifecycle && !["stop-failed", "stopping"].includes(s.lifecycle)) {
        throw Object.assign(Error("Wait for the current transition before ending the session."), { status: 409 });
      }
      // SEC-4: a session can only be ended by its binding. GuildHub (RC4 and current) always sends the
      // sessionId that GET /session reported, and this bot reports one for every existing session.
      if (s && (typeof body.sessionId !== "string" || !body.sessionId)) {
        send(res, 400, { error: "sessionId is required. Refresh the session before stopping it." }); return true;
      }
      if (body.sessionId && body.sessionId !== idOf(s)) {
        throw Object.assign(Error("Session changed. Refresh before stopping it."), { status: 409 });
      }
      send(res,200,await endSession(sessions,guildId,s ? body.sessionId : undefined,body.bridgeChoice,endOptions));
      return true;
    }

    if (["/restart", "/add-party", "/close-party", "/distribute", "/reconcile-party-add", "/resolve-party-add", "/resolve-pending-create"].includes(sub) && req.method === "POST") {
      const body = await readJsonBody(req);
      if (sessions.get(guildId) !== s || body.sessionId !== idOf(s)) {
        send(res, 409, { error: "Session changed. Refresh and try again." });
        return true;
      }
      if (sub === "/restart") {
        await restartSession(sessions, guildId, body.sessionId);
        send(res, 200, sessionStatus(sessions.get(guildId), client));
        return true;
      }
      if (sub === "/add-party") {
        const { party } = await createParty(sessions, guildId, body.sessionId);
        send(res, 200, { ...sessionStatus(s, client), party });
        return true;
      }
      if (sub === "/resolve-party-add" || sub === "/resolve-pending-create") {
        if (body.confirmAbsent !== undefined && typeof body.confirmAbsent !== "boolean") {
          send(res, 400, { error: "confirmAbsent must be a boolean." }); return true;
        }
        const resolve = sub === "/resolve-party-add" ? resolvePendingPartyAdd : resolvePendingCreate;
        const { party } = await resolve(sessions, guildId, body.sessionId, { confirmAbsent: body.confirmAbsent === true });
        send(res, 200, { ...sessionStatus(sessions.get(guildId), client), party });
        return true;
      }
      if (sub === "/distribute") {
        // Session controls 2026-12-03: explicit, operator-started distribution of staged players (see
        // Session.distributePlayers). The assignments are GuildHub's party plan; at most 300 entries.
        const sourceChannelId = String(body.sourceChannelId || "");
        const list = body.assignments;
        if (!/^\d{15,25}$/.test(sourceChannelId)) { send(res, 400, { error: "Choose the staging voice channel to move players from." }); return true; }
        if (!Array.isArray(list) || list.length > 300 || !list.every(item => item && typeof item === "object" &&
            /^\d{15,25}$/.test(String(item.userId || "")) && /^\d{15,25}$/.test(String(item.channelId || "")))) {
          send(res, 400, { error: "assignments must be a list of at most 300 {userId, channelId} Discord IDs." }); return true;
        }
        const result = await distributePlayers(sessions, guildId, body.sessionId, { sourceChannelId,
          assignments: list.map(item => ({ userId: String(item.userId), channelId: String(item.channelId) })) });
        send(res, 200, { ...sessionStatus(sessions.get(guildId), client), distribution: result.party });
        return true;
      }
      const channelId = String(body.channelId || "");
      if (sub === "/reconcile-party-add") {
        if (!/^\d{15,25}$/.test(channelId)) {
          send(res, 400, { error: "Provide the Discord ID of the channel created by this operation." }); return true;
        }
        const { party } = await reconcilePartyAdd(sessions, guildId, body.sessionId, channelId);
        send(res, 200, { ...sessionStatus(s, client), party });
        return true;
      }
      const destinationId = String(body.destinationId || "");
      const mode = body.mode === undefined && body.destinationId ? "move" : body.mode;
      if (!/^\d{15,25}$/.test(channelId) || !["move", "disconnect"].includes(mode) ||
          (mode === "move" && !/^\d{15,25}$/.test(destinationId))) {
        send(res, 400, { error: "Choose a managed party and either disconnect or specify a voice destination." });
        return true;
      }
      send(res, 200, await closeParty(sessions, guildId, body.sessionId, channelId,
        mode === "move" ? { mode, destinationId } : { mode }));
      return true;
    }

    if ((sub === "/pause" || sub === "/main-wait") && req.method === "POST") {
      const body=await readJsonBody(req);
      if(sessions.get(guildId)!==s || s.lifecycle || body.sessionId!==idOf(s)){send(res,409,{error:"Session changed. Refresh and try again."});return true;}
      if(sub==="/pause") {
        if(typeof body.paused!=="boolean"){send(res,400,{error:"paused must be a boolean."});return true;}
        if (s.partyOperation) throw Object.assign(Error("Wait for the current party operation."), { status: 409 });
        const changed = !!s.paused !== body.paused;
        s.setPaused(body.paused);
        if (changed) {
          Promise.resolve().then(() => body.paused
            ? sessions.music?.sessionPaused(s) : sessions.music?.sessionResumed(s))
            .catch(() => console.warn("[music] Session transition audio update failed."));
        }
      }
      else s.mainCaller.wait(body.absenceId);
      send(res,200,sessionStatus(s,client));return true;
    }

    if (sub === "/mute" && req.method === "POST") {
      const body = await readJsonBody(req);
      if(sessions.get(guildId)!==s || s.lifecycle){const e=Error('Session changed during this request.');e.status=409;throw e;}
      // SEC-4: bound to the current session like every other mutation.
      if (typeof body.sessionId !== "string" || !body.sessionId) { send(res, 400, { error: "sessionId is required. Refresh the session and try again." }); return true; }
      if (body.sessionId !== idOf(s)) { send(res, 409, { error: "Session changed. Refresh and try again." }); return true; }
      // SES-5: persist first (rolled back on failure); a degraded session has no audio router.
      const previous = s.muted;
      s.muted = typeof body.muted === "boolean" ? body.muted : !s.muted;
      try { sessions.runtime?.remember(s); }
      catch { s.muted = previous; throw Object.assign(Error("The mute state could not be saved."), { status: 500 }); }
      if (s.muted) s.audio?.stop();
      sessions.runtime?.bridge?.reconcile();if(!s.muted)s.resumeSpeaking?.();
      await s.panelMessage?.edit?.(s.panel()).catch(() => {});
      send(res, 200, { muted: s.muted });
      return true;
    }

    if (sub === "/dedicated" && req.method === "POST") {
      const body = await readJsonBody(req);
      if(sessions.get(guildId)!==s || s.lifecycle){const e=Error('Session changed during this request.');e.status=409;throw e;}
      if (!Array.isArray(body.userIds)) { send(res, 400, { error: "userIds must be an array of Discord user ids." }); return true; }
      const ids=[...new Set(body.userIds.map(String))];
      if(ids.length>1 || ids.some(id=>!/^\d{15,25}$/.test(id))){send(res,400,{error:"Choose zero or one main caller."});return true;}
      if(body.sessionId && body.sessionId!==idOf(s)){send(res,409,{error:"Session changed."});return true;}
      if(body.absenceId && (body.absenceId!==s.mainCaller?.snapshot().absenceId || !s.mainCaller?.snapshot().showReplacement)){send(res,409,{error:"Main caller availability changed."});return true;}
      s.setDedicated(ids);
      s.audio?.stopBroadcast(); // same as the dedicated_select menu handler: cut any in-flight broadcast, the new set takes over from the next speech
      await s.panelMessage?.edit?.(s.panel()).catch(() => {});
      send(res, 200, { dedicated: [...s.dedicated] });
      return true;
    }

    if (sub === "/additional-callers" && req.method === "POST") {
      const body = await readJsonBody(req);
      if(sessions.get(guildId)!==s || s.lifecycle){const e=Error('Session changed during this request.');e.status=409;throw e;}
      if (typeof body.sessionId !== "string" || !body.sessionId) { send(res, 400, { error: "sessionId is required. Refresh the session and try again." }); return true; }
      if (body.sessionId !== idOf(s)) { send(res, 409, { error: "Session changed. Refresh and try again." }); return true; }
      if (!Array.isArray(body.userIds) || body.userIds.some(id => typeof id !== "string" || !/^\d{15,25}$/.test(id))) {
        send(res, 400, { error: "userIds must be an array of Discord user ids." }); return true;
      }
      const ids = [...new Set(body.userIds)];
      if (ids.length > MAX_ADDITIONAL_CALLERS) { send(res, 400, { error: `Choose at most ${MAX_ADDITIONAL_CALLERS} extra callers.` }); return true; }
      const previous = s.additionalCallers;
      s.additionalCallers = new Set(ids);
      try { sessions.runtime?.remember(s); }
      catch (error) { s.additionalCallers = previous; throw Object.assign(Error("The extra callers could not be saved."), { status: 500 }); }
      await s.panelMessage?.edit?.(s.panel()).catch(() => {});
      send(res, 200, { additionalCallers: [...s.additionalCallers] });
      return true;
    }


    send(res, 404, { error: "Not found" });
    return true;
  } catch (e) {
    console.error("[api]", req.method, url.pathname, e);
    send(res, e.status || 500, { error: e.message || "Internal error",choices:e.choices });
    return true;
  }
}

module.exports = { handleApi, parseMusicBody };
