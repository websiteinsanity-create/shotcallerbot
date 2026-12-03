'use strict';
// Session/recovery regressions from the independent audit 2026-11-26 (SES-*), adapted from its probes.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
process.env.CONTROL_API_KEY='audit-key';
const lifecycle=require('../src/lifecycle');
const janitor=require('../src/janitor');
const {harness,runtimeFixture,msg}=require('./helpers/session-harness.cjs');
const {handleApi}=require('../src/api');
const {makeCaller}=require('./helpers/api-call.cjs');
const call=makeCaller(handleApi,'audit-key');
const G='111111111111111111';
function tmp(t,prefix){const dir=fs.mkdtempSync(path.join(os.tmpdir(),prefix));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
function patchJanitor(t,changes){const orig={...janitor};Object.assign(janitor,changes);t.after(()=>Object.assign(janitor,orig));}
const quiet=t=>{const e=console.error,w=console.warn;console.error=()=>{};console.warn=()=>{};t.after(()=>{console.error=e;console.warn=w;});};

async function failedMoveEnd(h){
 await lifecycle.createParty(h.sessions,'guild','session');
 h.toggles.cleanupError=Object.assign(Error('Managed channel was preserved. Cleanup is pending confirmation for 1 participant(s).'),{status:409});
 await lifecycle.endSession(h.sessions,'guild','session',undefined,{mode:'move',destinationId:'waiting'});
 await h.sessions.get('guild').done;
 assert.equal(h.sessions.get('guild').lifecycle,'stop-failed');
 h.channels.delete('waiting');h.toggles.cleanupError=null;
}

for(const retry of [{mode:'move',destinationId:'other'},{mode:'disconnect'}]){
 test(`SES-6: End retry after a failed Move uses the newly chosen ${retry.mode} options`,async t=>{
  quiet(t);const h=harness();await failedMoveEnd(h);
  const result=await lifecycle.endSession(h.sessions,'guild','session',undefined,retry);
  assert.equal(result.sessionState,'stopping');
  await h.sessions.get('guild')?.done;
  assert.equal(h.sessions.has('guild'),false,'the guild is free again');
  const cleanups=h.voiceCalls.filter(c=>c[0]==='cleanup');
  assert.deepEqual(cleanups.at(-1),['cleanup','created-1',retry.mode,retry.destinationId]);
 });
}

test('SES-6: a retry without options keeps the stored options; conflicting options during a running End are 409',async t=>{
 quiet(t);const h=harness();await lifecycle.createParty(h.sessions,'guild','session');
 let release;h.janitor.cleanupOwned=async(server,id,options)=>{h.voiceCalls.push(['cleanup',id,options?.mode,options?.destinationId]);await new Promise(r=>{release=r;});h.channels.delete(id);};
 await lifecycle.endSession(h.sessions,'guild','session',undefined,{mode:'move',destinationId:'waiting'});
 await new Promise(r=>setImmediate(r));
 await assert.rejects(lifecycle.endSession(h.sessions,'guild','session',undefined,{mode:'disconnect'}),e=>e.status===409);
 assert.equal((await lifecycle.endSession(h.sessions,'guild','session',undefined,{mode:'move',destinationId:'waiting'})).sessionState,'stopping');
 assert.equal((await lifecycle.endSession(h.sessions,'guild','session')).sessionState,'stopping');
 release();await h.sessions.get('guild')?.done;
 assert.equal(h.sessions.has('guild'),false);
});

test('SES-6b: a persisted cleanup-pending End with a vanished destination can be retried with new options after restart',async t=>{
 quiet(t);const dir=tmp(t,'audit-ses6b-');
 const record={channelId:'222222222222222222',count:2,phase:'cleanup-pending',relaySlots:[0,1],logicalSessionId:'durable',endOptions:{mode:'move',destinationId:'444444444444444444'},
  channels:[{id:'222222222222222222',name:'anchor',created:false},{id:'333333333333333333',name:'Party 2',created:true}]};
 const {r,sessions}=runtimeFixture(dir,record);
 const cleaned=[];
 patchJanitor(t,{validateDestination:async()=>{throw Object.assign(Error('The destination voice channel is unavailable.'),{status:409});},
  cleanupOwned:async(guild,id,options)=>{cleaned.push([id,options?.mode]);}});
 await r.restoreOne(G);
 assert.equal(r.pendingStatus(G).sessionState,'stop-failed');
 // Wrong logical binding is refused; a malformed option is 400.
 assert.equal((await call(sessions,{},`/api/guilds/${G}/session/stop`,{logicalSessionId:'other',mode:'disconnect'})).status,409);
 assert.equal((await call(sessions,{},`/api/guilds/${G}/session/stop`,{mode:'move'})).status,400);
 const reply=await call(sessions,{},`/api/guilds/${G}/session/stop`,{logicalSessionId:'durable',mode:'disconnect'});
 assert.equal(reply.status,200);assert.equal(reply.body.sessionState,'stopping');
 await r.pendingCleanup;
 assert.deepEqual(cleaned,[['333333333333333333','disconnect']]);
 assert.equal(r.pendingStatus(G),null);
 assert.doesNotThrow(()=>lifecycle.reserveStart(sessions,G));
});

async function timedOutAdd(h,{created=false}={}){
 const realCreate=h.guild.channels.create;
 h.guild.channels.create=async options=>{
  h.voiceCalls.push(['create',options.name,options.reason]);
  if(created){const item=h.channel('created-late',options.name);h.toggles.loggedAudits.push({targetId:item.id,executorId:'main',reason:options.reason});}
  throw Error('simulated socket hang up');
 };
 await assert.rejects(lifecycle.createParty(h.sessions,'guild','session'),/hang up/);
 h.guild.channels.create=realCreate;
 assert.equal(h.session.pendingPartyAdd.channelId,null);
}

test('SES-2: an unconfirmed add without a channel can be abandoned after the waiting period, without a duplicate',async t=>{
 quiet(t);const h=harness();await timedOutAdd(h);
 await assert.rejects(lifecycle.resolvePendingPartyAdd(h.sessions,'guild','session',{}),e=>e.status===409);
 await assert.rejects(lifecycle.resolvePendingPartyAdd(h.sessions,'guild','session',{confirmAbsent:true}),/wait/i);
 h.session.pendingPartyAdd.requestedAt=Date.now()-61000;
 const resolved=await lifecycle.resolvePendingPartyAdd(h.sessions,'guild','session',{confirmAbsent:true});
 assert.equal(resolved.party.resolution,'abandoned');
 assert.equal(h.session.pendingPartyAdd,null);
 assert.equal(h.checkpoints.at(-1).pendingPartyAdd,null);
 const added=await lifecycle.createParty(h.sessions,'guild','session');
 assert.equal(added.party.channelId,'created-2');
 assert.deepEqual(h.session.channels.map(c=>c.id),['anchor','created-2']);
});

test('SES-2: audit evidence of the operation reason adopts the channel that Discord did create',async t=>{
 quiet(t);const h=harness();await timedOutAdd(h,{created:true});
 const resolved=await lifecycle.resolvePendingPartyAdd(h.sessions,'guild','session',{});
 assert.equal(resolved.party.channelId,'created-late');
 assert.equal(h.session.pendingPartyAdd,null);
 assert.equal(h.voiceCalls.filter(c=>c[0]==='create').length,1,'no second channel was created');
 assert.deepEqual(h.session.channels.map(c=>c.id),['anchor','created-late']);
});

test('SES-2: End is possible with an unconfirmed add and logs the orphan candidate with its audit reason',async t=>{
 const warnings=[];const w=console.warn;console.warn=(...a)=>warnings.push(a.join(' '));t.after(()=>{console.warn=w;});
 const h=harness();await timedOutAdd(h);
 const result=lifecycle.stopSession(h.sessions,'guild','session');
 assert.equal(result.sessionState,'stopping');
 await h.sessions.get('guild')?.done;
 assert.equal(h.sessions.has('guild'),false);
 assert.ok(warnings.some(line=>/orphan/i.test(line) && /Shotcaller party creation logical \//.test(line)),warnings.join('\n'));
});

test('SES-2b: a persisted cleanup with an unconfirmed add finishes instead of retrying forever',async t=>{
 quiet(t);const dir=tmp(t,'audit-ses2b-');
 const record={channelId:'222222222222222222',count:2,phase:'cleanup-pending',relaySlots:[0,1],endOptions:{mode:'disconnect'},
  channels:[{id:'222222222222222222',name:'anchor',created:false},{id:'333333333333333333',name:'Party 2',created:true}],
  pendingPartyAdd:{index:2,slot:2,name:'Party 3',operationId:'op-1',channelId:null}};
 const {r}=runtimeFixture(dir,record);const cleaned=[];
 patchJanitor(t,{cleanupOwned:async(guild,id)=>{cleaned.push(id);}});
 await r.restoreOne(G);
 assert.deepEqual(cleaned,['333333333333333333']);
 assert.equal(r.pendingStatus(G),null);
});

test('SES-2: the API exposes the resolution only for the current binding',async t=>{
 quiet(t);const h=harness();await timedOutAdd(h);
 h.session.guild.id=G;const sessions=new Map([[G,h.session]]);
 assert.equal((await call(sessions,{},`/api/guilds/${G}/session/resolve-party-add`,{sessionId:'stale',confirmAbsent:true})).status,409);
 h.session.pendingPartyAdd.requestedAt=0;
 const reply=await call(sessions,{},`/api/guilds/${G}/session/resolve-party-add`,{sessionId:'session',confirmAbsent:true});
 assert.equal(reply.status,200);assert.equal(reply.body.party.resolution,'abandoned');
});

async function ambiguousReplacement(h,{created=false}={}){
 await lifecycle.createParty(h.sessions,'guild','session');
 h.channels.delete('created-1');
 assert(lifecycle.queuePartyRecovery(h.sessions,'guild','created-1'));
 const realCreate=h.guild.channels.create;
 h.guild.channels.create=async options=>{
  h.voiceCalls.push(['create',options.name,options.reason]);
  if(created){const item=h.channel('replacement-late',options.name);h.toggles.loggedAudits.push({targetId:item.id,executorId:'main',reason:options.reason});}
  throw Error('simulated upstream timeout');
 };
 await assert.rejects(lifecycle.recoverQueuedParty(h.sessions,'guild'),/timeout/);
 h.guild.channels.create=realCreate;
 h.session.pendingPartyRecoveries.get(1).retryAt=0;
 assert.equal(h.session.pendingCreate,1);
}

test('SES-1: every party channel creation carries an audit reason, initial and replacement',async t=>{
 quiet(t);const initial=harness();
 initial.session.count=3;initial.session.relaySlots=[0,1,2];
 await initial.session.createPartyChannels();
 const h=harness();await ambiguousReplacement(h);
 const reasons=[...initial.voiceCalls,...h.voiceCalls].filter(c=>c[0]==='create').map(c=>c[2]);
 assert.equal(reasons.length,4);
 for(const reason of reasons)assert.match(reason,/^Shotcaller (party|channel) creation logical \/ [0-9a-f-]{36}$/);
 assert.equal(new Set(reasons).size,4);
 assert.equal(h.checkpoints.at(-1).pendingCreate,1);
});

test('SES-1: End proceeds after an ambiguous replacement create and logs the orphan candidate',async t=>{
 const warnings=[];const w=console.warn;console.warn=(...a)=>warnings.push(a.join(' '));t.after(()=>{console.warn=w;});
 const h=harness();await ambiguousReplacement(h);
 assert.equal((await lifecycle.endSession(h.sessions,'guild','session',undefined,{mode:'disconnect'})).sessionState,'stopping');
 await h.sessions.get('guild')?.done;
 assert.equal(h.sessions.has('guild'),false);
 assert.ok(warnings.some(line=>/channel-create/.test(line) && /Shotcaller channel creation logical \//.test(line)),warnings.join('\n'));
});

test('SES-1: audit evidence adopts the replacement Discord created; recovery reattaches without a duplicate',async t=>{
 quiet(t);const h=harness();await ambiguousReplacement(h,{created:true});
 const resolved=await lifecycle.resolvePendingCreate(h.sessions,'guild','session',{});
 assert.equal(resolved.party.resolution,'adopted');
 assert.equal(h.session.pendingCreate,null);
 await lifecycle.recoverQueuedParty(h.sessions,'guild');
 assert.deepEqual(h.session.channels.map(c=>c.id),['anchor','replacement-late']);
 assert.equal(h.voiceCalls.filter(c=>c[0]==='create').length,2,'initial add + the one ambiguous replacement');
 assert.equal(h.session.pendingPartyRecoveries.size,0);
});

test('SES-1: without evidence an operator confirms absence after the waiting period and recovery creates once more',async t=>{
 quiet(t);const h=harness();await ambiguousReplacement(h);
 await assert.rejects(lifecycle.resolvePendingCreate(h.sessions,'guild','session',{confirmAbsent:true}),/wait/i);
 h.session.pendingCreateOperation.requestedAt=Date.now()-61000;
 assert.equal((await lifecycle.resolvePendingCreate(h.sessions,'guild','session',{confirmAbsent:true})).party.resolution,'abandoned');
 assert.equal(h.checkpoints.at(-1).pendingCreate,null);
 await lifecycle.recoverQueuedParty(h.sessions,'guild');
 assert.equal(h.session.pendingCreate,null);
 assert.equal(h.session.channels[1].id,'created-3');
});

test('SES-1b: a persisted pendingCreate no longer locks the guild; End cleans the known channels',async t=>{
 quiet(t);const dir=tmp(t,'audit-ses1b-');
 const record={channelId:'222222222222222222',count:2,phase:'active',relaySlots:[0,1],logicalSessionId:'durable',
  channels:[{id:'222222222222222222',name:'anchor',created:false},{id:'333333333333333333',name:'Party 2',created:true}],pendingCreate:1};
 const {r,sessions}=runtimeFixture(dir,record);const cleaned=[];
 patchJanitor(t,{cleanupOwned:async(guild,id,options)=>{cleaned.push([id,options]);}});
 await r.restoreOne(G);
 assert.equal(sessions.has(G),false);
 const status=await call(sessions,{},`/api/guilds/${G}/session`);
 assert.equal(status.body.pendingCreate,1);
 const reply=await call(sessions,{},`/api/guilds/${G}/session/stop`,{});
 assert.equal(reply.status,200);
 await r.pendingCleanup;
 assert.deepEqual(cleaned,[['333333333333333333',null]]);
 assert.equal(r.pendingStatus(G),null);
 assert.doesNotThrow(()=>lifecycle.reserveStart(sessions,G));
});

test('SES-7: a failed persisted Close Party no longer blocks restoring the remaining session',async t=>{
 quiet(t);const dir=tmp(t,'audit-ses7-');
 const record={channelId:'222222222222222222',count:3,phase:'active',relaySlots:[0,1,2],pendingPartyClose:{channelId:'333333333333333333',mode:'move',destinationId:'555555555555555555'},
  channels:[{id:'222222222222222222',name:'anchor',created:false},{id:'333333333333333333',name:'Party 2',created:true},{id:'444444444444444444',name:'Party 3',created:true}]};
 const {r,guild}=runtimeFixture(dir,record);
 const fetched=[];guild.channels.fetch=async id=>{fetched.push(id);throw Error('restore continues past the close');};
 patchJanitor(t,{validateDestination:async()=>({}),cleanupOwned:async()=>{throw Object.assign(Error('Managed channel was preserved. Cleanup is pending confirmation for 1 participant(s).'),{status:409});}});
 await r.restoreOne(G);
 assert.deepEqual(fetched,['222222222222222222'],'restore proceeds to the anchor channel instead of stopping at the close');
 assert.deepEqual(r.saved.sessions[G].pendingPartyClose,record.pendingPartyClose,'the close stays pending for a background retry');
 assert.equal(r.saved.sessions[G].count,3);
});

test('SES-7: a restored session retries its pending Close Party in the background; new explicit options replace it',async t=>{
 quiet(t);const dir=tmp(t,'audit-ses7b-');
 const h=harness();await lifecycle.createParty(h.sessions,'guild','session');
 h.session.guild.id=G;const sessions=new Map([[G,h.session]]);
 const {Runtime}=require('../src/runtime');const r=new Runtime(sessions,{guilds:{cache:new Map()}},{dataDir:dir,relayTokens:['a','b','c']});
 h.session.checkpoint=()=>r.remember(h.session);
 h.toggles.cleanupError=Object.assign(Error('Managed channel was preserved.'),{status:409});
 await assert.rejects(lifecycle.closeParty(sessions,G,'session','created-1',{mode:'move',destinationId:'waiting'}),/preserved/);
 assert.equal(h.session.pendingPartyClose.destinationId,'waiting');
 h.toggles.cleanupError=null;h.channels.delete('waiting');
 // Changing the action for the same pending channel is allowed and validated.
 await assert.rejects(lifecycle.closeParty(sessions,G,'session','created-1',{mode:'move',destinationId:'missing'}),/Invalid destination/);
 h.toggles.cleanupError=Object.assign(Error('Managed channel was preserved.'),{status:409});
 await assert.rejects(lifecycle.closeParty(sessions,G,'session','created-1',{mode:'disconnect'}),/preserved/);
 assert.equal(h.session.pendingPartyClose.mode,'disconnect');
 h.toggles.cleanupError=null;
 await r.retryPendingClose(G,h.session);
 assert.equal(h.session.pendingPartyClose,null);
 assert.deepEqual(h.session.channels.map(c=>c.id),['anchor']);
 assert.equal(r.saved.sessions[G].count,1);
});
