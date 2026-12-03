// Regression coverage for the patched API and shared Discord/HTTP lifecycle.
// Voice/Discord transport is mocked; production lifecycle code is exercised.
const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path'),{EventEmitter}=require('node:events');
const GUILD='111111111111111111',CHANNEL='200000000000000001';
const flush=async()=>{for(let i=0;i<12;i++)await Promise.resolve();};
function harness(options={}){
 const sessions=new Map(),created=[],config={controlApiKey:'key',relayTokens:['fake-token']};
 const channel={id:CHANNEL,name:'Anchor',type:2,members:new Map()};
 const guild={id:GUILD,channels:{fetch:async()=>channel}};
 class Session {constructor(guild,selectedChannel,caller,count){this.count=count;this.channels=[channel];this.relays=[];this.dedicated=new Set();this.additionalCallers=new Set();this.destroyed=false;this.audioStopped=false;created.push(this);}async start(){this.started=true;}async destroy(){this.destroyed=true;this.audioStopped=true;}}
 const module={exports:{}},context={module,exports:module.exports,URL,Buffer,console,require:name=>name==='node:crypto'?require('node:crypto'):name==='discord.js'?{ChannelType:{GuildVoice:2}}:name==='./operations'?require('../src/operations'):name==='./preflight'?{preflight:options.preflight || (async ({count,operation})=>({ok:true,count:Math.min(12,count),operationId:operation?.id}))}:name==='./presence'?require('../src/presence'):name==='./config'?config:name==='./session'?{Session}:name==='./lastchannel'?{get:()=>null,remember(){}}:name==='./lifecycle'?require('../src/lifecycle'):name==='./diagnostics'?{diagnosticsFor:()=>({schemaVersion:1})}:(()=>{throw Error(name)})()};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/api.js'),'utf8'),context);
 const client={guilds:{cache:new Map([[GUILD,guild]])}};
 function call(sub,body={}){const req=new EventEmitter();req.method='POST';req.url=`/api/guilds/${GUILD}/session/${sub}`;req.headers={authorization:'Bearer key'};let status,result;const res={writeHead:s=>status=s,end:data=>result=JSON.parse(data)};const done=module.exports.handleApi(req,res,sessions,client);queueMicrotask(()=>{req.emit('data',JSON.stringify(body));req.emit('end');});return done.then(()=>({status,body:result}));}
 return{sessions,created,Session,call};
}
const lifecycle=require('../src/lifecycle');
test('concurrent API starts accept one session and reject the other with 409',async()=>{
 const h=harness(),replies=await Promise.all([h.call('start',{count:1,channelId:CHANNEL}),h.call('start',{count:1,channelId:CHANNEL})]);
 assert.deepEqual(replies.map(x=>x.status).sort(),[200,409]);assert.equal(h.created.length,1);assert.equal(h.sessions.size,1);assert(replies.find(x=>x.status===200).body.sessionId);
});
test('stop shuts audio down before a slow panel update and holds reservation through teardown',async()=>{
 const h=harness(),old=new h.Session();let finish,editDone=false;
 old.destroy=async()=>{old.audioStopped=true;await new Promise(r=>finish=r);old.destroyed=true;};old.panelMessage={edit:()=>new Promise(()=>{})};h.sessions.set(GUILD,old);
 // Changed for audit SEC-4: stopping an existing session requires its sessionId.
 const stop=await h.call('stop',{sessionId:lifecycle.idOf(old)});assert.equal(stop.status,200);assert.equal(stop.body.sessionState,'stopping');assert(old.audioStopped);assert.equal((await h.call('start',{count:1,channelId:CHANNEL})).status,409);
 finish();await flush();assert(!h.sessions.has(GUILD));assert.equal((await h.call('start',{count:1,channelId:CHANNEL})).status,200);
});
test('Discord and HTTP share the same start reservation',async()=>{
 const h=harness(),record=lifecycle.reserveStart(h.sessions,GUILD);assert.equal((await h.call('start',{count:1,channelId:CHANNEL})).status,409);
 lifecycle.cancelStart(h.sessions,GUILD,record.startAttemptId);await assert.rejects(lifecycle.completeStart(h.sessions,GUILD,record,async()=>new h.Session()),/cancelled/);assert(!h.sessions.has(GUILD));
 await h.call('start',{count:1,channelId:CHANNEL});assert.throws(()=>lifecycle.reserveStart(h.sessions,GUILD),/active/);
});
test('stale session stop cannot stop a replacement, and failed cleanup remains retryable',async()=>{
 const h=harness(),a=new h.Session();h.sessions.set(GUILD,a);const id=lifecycle.idOf(a);lifecycle.stopSession(h.sessions,GUILD,id);await flush();
 const b=new h.Session();h.sessions.set(GUILD,b);assert.throws(()=>lifecycle.stopSession(h.sessions,GUILD,id),/changed/);assert(!b.destroyed);
 let fail=true;b.destroy=()=>{if(fail)throw Error('injected cleanup failure');b.destroyed=true;};lifecycle.stopSession(h.sessions,GUILD);await flush();assert.equal(h.sessions.get(GUILD).lifecycle,'stop-failed');assert.throws(()=>lifecycle.reserveStart(h.sessions,GUILD));
 fail=false;lifecycle.stopSession(h.sessions,GUILD);await flush();assert(!h.sessions.has(GUILD));assert(b.destroyed);
});
test('actual Session startup cancellation cleans partial relays before any audio router is created',async()=>{
 let release,relayDestroyed=false,mainDestroyed=false,routers=0;const login=new Promise(r=>release=r),module={exports:{}};
 const context={module,exports:module.exports,console,setTimeout,clearTimeout,clearInterval,require:name=>{
  if(name==='./main-caller')return require('../src/main-caller');
  if(name==='discord.js')return{};
  if(name==='@discordjs/voice')return{joinVoiceChannel:()=>({state:{status:'ready'},on(){},destroy(){mainDestroyed=true;}})};
  if(name==='./config')return{relayTokens:['dummy'],calloutAutoOffMs:20000};
  if(name==='./relay')return{Relay:class{async login(){await login;}async connect(){}destroy(){relayDestroyed=true;}}};
  if(name==='./audio')return{AudioRouter:class{constructor(){routers++;}}};
  if(name==='./speakingflags')return{watchSpeakingFlags(){}};
  if(name==='./janitor')return{retire:async()=>{}};
  if(name==='node:crypto')return require(name);
  throw Error(name);
 }};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/session.js'),'utf8'),context);
 const channel={id:CHANNEL,name:'Anchor',send:async()=>{}},session=new module.exports.Session({id:GUILD,voiceAdapterCreator:{}},channel,null,1);session.loadCallers=async()=>{};session.calloutRow=()=>({});
 const sessions=new Map(),r=lifecycle.reserveStart(sessions,GUILD),starting=lifecycle.completeStart(sessions,GUILD,r,async()=>session);await flush();lifecycle.cancelStart(sessions,GUILD,r.startAttemptId);release();await assert.rejects(starting,/cancelled/);
 assert.equal(routers,0);assert(relayDestroyed);assert.equal(mainDestroyed,false);assert(!sessions.has(GUILD));
});

test('Session cleanup disconnects all voices immediately and waits for gateway logout before unlocking',async()=>{
 const order=[],module={exports:{}};let release;
 const logout=new Promise(r=>release=r);
 const context={module,exports:module.exports,console,clearTimeout,clearInterval,require:name=>name==='./janitor'?{retire:async c=>{order.push('retire:'+c.id);}}:{}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/session.js'),'utf8'),context);
 const session=Object.create(module.exports.Session.prototype);
 Object.assign(session,{calloutTimers:new Map(),priorityTimers:new Map(),audio:{stop(){order.push('audio');}},relays:[{destroy(){order.push('relay1');return logout;}},{destroy(){order.push('relay2');}}],main:{destroy(){order.push('main');}},createdChannels:[{id:'empty'}],channels:[]});
 const sessions=new Map([[GUILD,session]]);lifecycle.stopSession(sessions,GUILD);
 assert.deepEqual(order,['audio','relay1','relay2','main']);assert.equal(sessions.get(GUILD).lifecycle,'stopping');
 release();await flush();assert.deepEqual(order,['audio','relay1','relay2','main','retire:empty']);assert(!sessions.has(GUILD));
});

test('actual Session cleanup failure can be retried without destroying the main connection twice',async()=>{
 const module={exports:{}};let fail=true,mainStops=0;
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/session.js'),'utf8'),{module,exports:module.exports,console,clearTimeout,clearInterval,require:name=>name==='./janitor'?{retire:async()=>{}}:{}});
 const session=Object.create(module.exports.Session.prototype);
 Object.assign(session,{calloutTimers:new Map(),priorityTimers:new Map(),audio:{stop(){}},relays:[{async destroy(){if(fail)throw Error('logout failed');}}],main:{destroy(){mainStops++;if(mainStops>1)throw Error('already destroyed');}},createdChannels:[],channels:[]});
 await assert.rejects(session.destroy(),/cleanup failed/);fail=false;await session.destroy();assert.equal(mainStops,1);
});

test('API caps starts at twelve and rejects invalid main caller IDs before reserving a session',async()=>{
 const h=harness();assert.equal((await h.call('start',{count:15,channelId:CHANNEL,dedicatedCallerId:'bad'})).status,400);assert.equal(h.sessions.size,0);
 const result=await h.call('start',{count:15,channelId:CHANNEL});assert.equal(result.status,200);assert.equal(h.created[0].count,12);
});

test('pause and wait reject stale session identities and pause does not stop the session',async()=>{
 const h=harness();const s=new h.Session();s.setPaused=value=>s.paused=value;s.mainCaller={wait:()=>{s.waited=true;},snapshot:()=>({})};h.sessions.set(GUILD,s);
 assert.equal((await h.call('pause',{sessionId:'wrong',paused:true})).status,409);
 const id=lifecycle.idOf(s);assert.equal((await h.call('pause',{sessionId:id,paused:true})).status,200);assert.equal(s.paused,true);assert.equal(h.sessions.get(GUILD),s);assert.equal(s.destroyed,false);
 assert.equal((await h.call('pause',{sessionId:id,paused:false})).status,200);assert.equal(s.paused,false);
 assert.equal((await h.call('main-wait',{sessionId:'wrong',absenceId:'old'})).status,409);
});

test('ordinary stop refuses preflight and an explicit cancel leaves no startup side effects',async()=>{
 let release;const h=harness({preflight:()=>new Promise(resolve=>release=resolve)});
 const starting=h.call('start',{count:2,channelId:CHANNEL,operationId:'cancel-preflight'});await flush();assert.equal(typeof release,'function');
 const stop=await h.call('stop');assert.equal(stop.status,409);
 const attempt=h.sessions.get(GUILD).startAttemptId;
 assert.equal(lifecycle.cancelStart(h.sessions,GUILD,attempt).sessionState,'stopping');
 release({ok:true,count:2});const result=await starting;
 assert.equal(result.status,409);assert.equal(h.sessions.size,0);assert.equal(h.created[0].started,undefined);assert.equal(h.created[0].destroyed,true);
});

test('cancel targets an original attempt only and cannot end the active session or recovery',async()=>{
 const sessions=new Map();
 const first=lifecycle.reserveStart(sessions,GUILD);
 assert.notEqual(first.startAttemptId,first.sessionId);
 const session={async start(){},async destroy(){assert.fail('cancel must never end an active session');}};
 await lifecycle.completeStart(sessions,GUILD,first,async()=>session);
 assert.throws(()=>lifecycle.cancelStart(sessions,GUILD,first.startAttemptId),/no longer cancellable/);
 assert.equal(sessions.get(GUILD),session);
 const other='222222222222222222';
 const recovered=lifecycle.reserveStart(sessions,other,{restore:{logicalSessionId:'logical'}});
 assert.equal(recovered.startAttemptId,null);
 assert.throws(()=>lifecycle.cancelStart(sessions,other,recovered.sessionId),/no longer cancellable/);
 assert.throws(()=>lifecycle.stopSession(sessions,other,recovered.sessionId),/in progress/);
 assert.equal(sessions.get(other),recovered);
});
test('a failed preflight releases the start reservation and does not construct a voice session',async()=>{
 const h=harness({preflight:async()=>{throw Object.assign(Error('Relay unavailable'),{status:502});}});
 const r=await h.call('start',{count:2,channelId:CHANNEL,operationId:'preflight-failed'});assert.equal(r.status,502);assert.equal(r.body.operationId,'preflight-failed');assert.equal(h.created.length,0);assert.equal(h.sessions.size,0);
});
test('preflight rejects a session change that happened while checks were in flight',async()=>{
 let release;const h=harness({preflight:()=>new Promise(resolve=>release=resolve)});
 const pending=h.call('preflight',{count:2,channelId:CHANNEL,operationId:'preflight-race'});await flush();h.sessions.set(GUILD,new h.Session());release({ok:true,count:2});const r=await pending;assert.equal(r.status,409);assert.equal(h.sessions.size,1);
});

test('restart and party closure serialize against competing lifecycle requests',async()=>{
 let finish;
 const session={sessionId:'session',logicalSessionId:'logical',paused:true,
  restart:()=>new Promise(resolve=>{finish=resolve;}),
  closeParty:async (id,dest)=>{assert.equal(id,'managed');assert.equal(dest,'destination');}
 };
 const sessions=new Map([[GUILD,session]]);
 const restarting=lifecycle.restartSession(sessions,GUILD,'session');
 assert.equal(sessions.get(GUILD).lifecycle,'restarting');
 assert.throws(()=>lifecycle.stopSession(sessions,GUILD,'session'),/in progress/);
 await assert.rejects(lifecycle.closeParty(sessions,GUILD,'session','managed','destination'),/operation/);
 finish();
 const result=await restarting;
 assert.equal(result.sessionState,'paused');
 assert.equal(result.sessionId,'session');
 assert.equal(result.logicalSessionId,'logical');
 assert.equal(sessions.get(GUILD),session);
 await lifecycle.closeParty(sessions,GUILD,'session','managed','destination');
 assert.equal(sessions.get(GUILD),session);
});

test('an explicit End holds its reservation and rejects an invalid destination before persisting cleanup',async()=>{
 let rejectValidation;
 const session={sessionId:'session',createdChannels:[{id:'managed'},{id:'other-managed'}],
  validateEndOptions:()=>new Promise((_resolve,reject)=>{rejectValidation=reject;}),
  destroy(){assert.fail('Rejected End must not destroy transport');}
 };
 const sessions=new Map([[GUILD,session]]);
 sessions.runtime={beforeStop(){assert.fail('Rejected End must not persist cleanup');},stopped(){}};
 const pending=lifecycle.endSession(sessions,GUILD,'session',undefined,{mode:'move',destinationId:'other-managed'});
 assert.equal(sessions.get(GUILD).lifecycle,'validating-end');
 assert.throws(()=>lifecycle.stopSession(sessions,GUILD,'session'),/in progress/);
 rejectValidation(Error('The destination is owned by this session.'));
 await assert.rejects(pending,/destination is owned/);
 assert.equal(sessions.get(GUILD),session);
 assert.throws(()=>lifecycle.stopSession(sessions,GUILD,'session',undefined,{mode:'move',destinationId:'other-managed'}),/outside/);
});
