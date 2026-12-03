const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");

const guildId = "111111111111111111";
const audioChannelId = "222222222222222222";
const destinationId = "333333333333333333";

function setup() {
  const events = [];
  const session = {
    guild: { id: guildId }, sessionId: "binding", logicalSessionId: "durable",
    channels: [], relays: [], dedicated: new Set(), additionalCallers: new Set()
  };
  const sessions = new Map([[guildId, session]]);
  const exported = { exports: {} };
  const dependencies = {
    "discord.js": {},
    "./config": { controlApiKey: "fictional-key", relayTokens: [], partyCloseDestinations: new Map([[guildId, destinationId]]) },
    "./session": {},
    "./lastchannel": { get: () => null },
    "./operations": { recentOperations: () => [] },
    "./preflight": {},
    "./diagnostics": { diagnosticsFor: () => ({}) },
    "./lifecycle": {
      idOf: session => session?.sessionId,
      restartSession: async (...args) => { events.push(["restart", ...args.slice(1)]); },
      closeParty: async (...args) => { events.push(["close", ...args.slice(1)]); return { ok: true }; },
      cancelStart: async (...args) => { events.push(["cancel", ...args.slice(1)]); return { ok: true }; },
      endSession: async (...args) => { events.push(["stop", ...args.slice(1)]); return { ok: true }; }
    }
  };
  const apiPath = path.resolve(__dirname, "../src/api.js");
  const source = fs.readFileSync(apiPath, "utf8");
  const requireFromApi = createRequire(apiPath);
  vm.runInNewContext(source, {
    module: exported, URL, Buffer, console, require: name => dependencies[name] || requireFromApi(name)
  });
  async function request(suffix = "", body, key = "fictional-key", targetGuild = guildId) {
    const req = new EventEmitter();
    req.headers = { authorization: "Bearer " + key };
    req.method = body === undefined ? "GET" : "POST";
    req.url = `/api/guilds/${targetGuild}/session${suffix}`;
    const reply = {};
    const response = exported.exports.handleApi(req, {
      writeHead: status => { reply.status = status; },
      end: json => { reply.body = JSON.parse(json); }
    }, sessions, {});
    if (body !== undefined) {
      req.emit("data", JSON.stringify(body));
      req.emit("end");
    }
    await response;
    return reply;
  }
  return { session, sessions, events, request };
}

test("restart requires authentication, the exact guild and a current session binding", async () => {
  const { events, request } = setup();
  assert.equal((await request("/restart", { sessionId: "binding" }, "wrong")).status, 401);
  assert.equal((await request("/restart", { sessionId: "binding" }, "fictional-key", audioChannelId)).status, 409);
  assert.equal((await request("/restart", { sessionId: "stale" })).status, 409);
  const result = await request("/restart", { sessionId: "binding" });
  assert.equal(result.status, 200);
  assert.equal(result.body.sessionId, "binding");
  assert.equal(result.body.logicalSessionId, "durable");
  assert.deepEqual(events, [["restart", guildId, "binding"]]);
});

test("restarting and recovering keep the RC4 retry status and paused keeps the binding", async () => {
  const { session, request } = setup();
  for (const state of ["restarting", "recovering", "closing-party", "validating-end"]) {
    session.lifecycle = state;
    const { body } = await request();
    assert.equal(body.active, false);
    assert.equal(body.sessionState, "stopping");
    assert.equal(body.lifecycleState, state);
    assert.equal(body.sessionId, "binding");
  }
  delete session.lifecycle;
  session.paused = true;
  const { body } = await request();
  assert.equal(body.active, true);
  assert.equal(body.sessionState, "active");
  assert.equal(body.lifecycleState, "paused");
  assert.equal(body.sessionId, "binding");
  session.degraded = true;
  const degraded = (await request()).body;
  assert.equal(degraded.active, false);
  assert.equal(degraded.sessionState, "stopping");
  assert.equal(degraded.lifecycleState, "degraded");
  assert.equal(degraded.sessionId, "binding");
});

test("cold recovery preflight and uncertain create remain visible as retryable", async () => {
  const { sessions, request } = setup();
  sessions.clear();
  sessions.runtime = {
    snapshot: () => null,
    pendingStatus: () => ({ sessionState: "degraded", logicalSessionId: "persisted", pendingCreate: 1 })
  };
  const { body } = await request();
  assert.equal(body.active, false);
  assert.equal(body.sessionId, null);
  assert.equal(body.logicalSessionId, "persisted");
  assert.equal(body.sessionState, "stopping");
  assert.equal(body.lifecycleState, "degraded");
  assert.equal(body.pendingCreate, 1);
  assert.equal((await request("/stop", {})).status, 409);
});

test("close and End require explicit valid destination semantics while legacy stop stays supported", async () => {
  const { events, request } = setup();
  assert.equal((await request("/close-party", { sessionId: "binding", channelId: audioChannelId })).status, 400);
  assert.equal((await request("/stop", { mode: "move" })).status, 400);
  assert.equal((await request("/stop", { mode: "random" })).status, 400);
  assert.equal((await request("/close-party", { sessionId: "binding", channelId: audioChannelId, destinationId: guildId })).status, 200);
  assert.equal((await request("/close-party", { sessionId: "binding", channelId: audioChannelId, destinationId })).status, 200);
  assert.equal((await request("/close-party", { sessionId: "binding", channelId: audioChannelId, mode: "disconnect" })).status, 200);
  assert.equal((await request("/stop", { sessionId: "binding", mode: "move", destinationId })).status, 200);
  assert.equal((await request("/stop", { sessionId: "binding", mode: "disconnect" })).status, 200);
  // Changed for audit SEC-4: an existing session can no longer be stopped without its sessionId (GuildHub RC4
  // and current always send it; see CHANGES-audit-remediation.md). Legacy options-free stop with the binding stays.
  assert.equal((await request("/stop", {})).status, 400);
  assert.equal((await request("/stop", { sessionId: "binding" })).status, 200);
  assert.deepEqual(events.map(([action]) => action), ["close", "close", "close", "stop", "stop", "stop"]);
  assert.equal(events[3][4].destinationId, destinationId);
  assert.equal(events[4][4].mode, "disconnect");
  assert.equal(events[5][4], undefined);
});

test("legacy Cancel Start can never end the activated binding or cancel recovery", async () => {
  const { session, request, events } = setup();
  session.lifecycle = "starting";
  session.startAttemptId = "attempt";
  assert.equal((await request()).body.sessionId, "attempt");
  assert.equal((await request("/stop", { sessionId: "attempt" })).status, 200);
  delete session.startAttemptId;
  delete session.lifecycle;
  assert.equal((await request("/stop", { sessionId: "attempt" })).status, 409);
  session.lifecycle = "recovering";
  assert.equal((await request("/stop", { sessionId: "binding" })).status, 409);
  assert.deepEqual(events, [["cancel", guildId, "attempt"]]);
});
