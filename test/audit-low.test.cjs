'use strict';
// Low-severity findings of the independent audit 2026-11-26 (SEC-3..6, SES-4/5/9/10, AUD-3/5, ATT-4).
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
process.env.CONTROL_API_KEY='audit-key';
const {handleApi}=require('../src/api');
const {makeCaller}=require('./helpers/api-call.cjs');
const call=makeCaller(handleApi,'audit-key');
const lifecycle=require('../src/lifecycle');
const {harness,msg}=require('./helpers/session-harness.cjs');
const G='111111111111111111';
const snow=n=>String(100000000000000000n+BigInt(n));
const quiet=t=>{const e=console.error,w=console.warn;console.error=()=>{};console.warn=()=>{};t.after(()=>{console.error=e;console.warn=w;});};
function tmp(t,prefix){const dir=fs.mkdtempSync(path.join(os.tmpdir(),prefix));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}

test('SEC-3: voice-presence bounds IDs per request and REST lookups for uncached channels',async()=>{
 let fetches=0;const cached=new Map();const guild={id:G,channels:{cache:cached,fetch:async()=>{fetches++;throw Error('Unknown Channel');}}};
 const client={isReady:()=>true,guilds:{cache:new Map([[G,guild]])}};
 const many=Array.from({length:700},(_,i)=>snow(i));
 const big=await call(new Map(),client,`/api/guilds/${G}/voice-presence?channels=${many.join(',')}`);
 assert.equal(big.status,400);assert.equal(fetches,0);
 const forty=many.slice(0,40);
 const r=await call(new Map(),client,`/api/guilds/${G}/voice-presence?channels=${forty.join(',')}`);
 assert.equal(r.status,200);assert.equal(r.body.channels.length,40);
 assert.ok(fetches<=25,`${fetches} REST lookups`);
 assert.ok(r.body.channels.every(c=>c.found===false));
});

test('SEC-4: /mute requires the current sessionId; /stop requires it whenever a session exists',async t=>{
 quiet(t);
 const session={guild:{id:G},sessionId:'binding',channels:[],relays:[],muted:false,audio:{stop(){}},resumeSpeaking(){},dedicated:new Set(),additionalCallers:new Set()};
 const sessions=new Map([[G,session]]);
 assert.equal((await call(sessions,{},`/api/guilds/${G}/session/mute`,{muted:true})).status,400);
 assert.equal((await call(sessions,{},`/api/guilds/${G}/session/mute`,{muted:true,sessionId:'stale'})).status,409);
 assert.equal(session.muted,false);
 const ok=await call(sessions,{},`/api/guilds/${G}/session/mute`,{muted:true,sessionId:'binding'});
 assert.equal(ok.status,200);assert.equal(session.muted,true);
 assert.equal((await call(sessions,{},`/api/guilds/${G}/session/stop`,{})).status,400);
 assert.equal(sessions.get(G),session);
 // Without any session the legacy empty body is still answered (nothing to stop).
 assert.equal((await call(new Map(),{},`/api/guilds/${G}/session/stop`,{})).status,200);
});

test('SEC-5: the API key comparison is constant-time and repeated failures are throttled per address',async()=>{
 const src=fs.readFileSync(path.join(__dirname,'../src/api.js'),'utf8');
 assert.match(src,/timingSafeEqual/);
 assert.doesNotMatch(src,/m\[1\] === config\.controlApiKey/);
 const {EventEmitter}=require('node:events');
 const req=(key,ip)=>{const r=new EventEmitter();r.headers={authorization:'Bearer '+key};r.method='GET';r.url=`/api/guilds/${G}/session`;r.socket={remoteAddress:ip};return r;};
 const status=async r=>{let s;await handleApi(r,{setHeader(){},writeHead:x=>{s=x;},end(){}},new Map(),{});return s;};
 for(let i=0;i<20;i++)assert.equal(await status(req('wrong','10.0.0.9')),401);
 assert.equal(await status(req('wrong','10.0.0.9')),429);
 assert.equal(await status(req('audit-key','10.0.0.9')),429,'a throttled address waits out the cool-off');
 assert.equal(await status(req('audit-key','10.0.0.10')),200,'other addresses are unaffected');
 const config=require('../src/config');
 assert.ok('bindAddress' in config);assert.equal(config.bindAddress,undefined,'default keeps listening on all interfaces');
});

test('SEC-6: music routes reject guilds the bot is not in before touching storage',async()=>{
 const vm=require('node:vm');const {createRequire}=require('node:module');
 const apiPath=path.resolve(__dirname,'../src/api.js');const exported={exports:{}};const base=createRequire(apiPath);
 let commands=0;
 const deps={'./config':{...require('../src/config'),controlApiKey:'k',musicEnabled:true}};
 vm.runInNewContext(fs.readFileSync(apiPath,'utf8'),{module:exported,URL,Buffer,console,__dirname:path.dirname(apiPath),require:n=>deps[n]||base(n)});
 const sessions=new Map();sessions.music={command:async()=>{commands++;return {};}};
 const local=makeCaller(exported.exports.handleApi,'k');
 const client={guilds:{cache:new Map([[G,{id:G}]])}};
 const unknown='222222222222222222';
 assert.equal((await local(sessions,client,`/api/guilds/${unknown}/session/music`,{action:'upload'},{'x-shotcaller-admin':'true'})).status,404);
 assert.equal((await local(sessions,client,`/api/guilds/${unknown}/session/music`)).status,404);
 assert.equal(commands,0);
 assert.equal((await local(sessions,client,`/api/guilds/${G}/session/music`)).status,200);
});

test('SES-4: a channel deleted while End is validated is queued for repair',async t=>{
 quiet(t);const h=harness();
 await lifecycle.createParty(h.sessions,'guild','session');
 h.toggles.validateFail=true;let release;h.toggles.validateHold=new Promise(r=>{release=r;});
 const ending=lifecycle.endSession(h.sessions,'guild','session',undefined,{mode:'move',destinationId:'waiting'});
 await new Promise(r=>setImmediate(r));
 assert.equal(h.sessions.get('guild').lifecycle,'validating-end');
 h.channels.delete('created-1');
 assert.equal(lifecycle.queuePartyRecovery(h.sessions,'guild','created-1'),true);
 release();await assert.rejects(ending);
 assert.equal(h.session.pendingPartyRecoveries.size,1);
 // A restore reservation that already holds its session also queues.
 const sessions=new Map();const rec=lifecycle.reserveStart(sessions,'g2',{restore:{logicalSessionId:'x'}});rec.session=h.session;
 h.session.pendingPartyRecoveries.clear();
 assert.equal(lifecycle.queuePartyRecovery(sessions,'g2','created-1'),true);
});

test('SES-4: the periodic ownership check queues a managed channel missing from the cache',async t=>{
 quiet(t);const h=harness();await lifecycle.createParty(h.sessions,'guild','session');
 const {Runtime}=require('../src/runtime');const dir=tmp(t,'audit-ses4-');
 const r=new Runtime(h.sessions,{guilds:{cache:new Map()}},{dataDir:dir});
 h.guild.channels.cache=new Map([['anchor',h.session.channels[0]]]);
 r.checkOwnedChannels('guild',h.session);
 assert.equal(h.session.pendingPartyRecoveries.size,1);
});

test('SES-5: /mute and /dedicated on a degraded session neither crash nor leave unsaved state',async t=>{
 quiet(t);const {MainCaller}=require('../src/main-caller');
 const remembered=[];
 const session={guild:{id:G},sessionId:'binding',channels:[],relays:[],degraded:true,startCancelled:true,audio:null,muted:false,
  mainCaller:new MainCaller(null),dedicated:new Set(),additionalCallers:new Set(),
  setDedicated(ids){this.mainCaller.select(ids);this.dedicated=new Set(ids);this.audio?.stopBroadcast();},resumeSpeaking(){},panel(){return{};}};
 const sessions=new Map([[G,session]]);sessions.runtime={remember:s=>remembered.push(s.muted),bridge:null};
 const mute=await call(sessions,{},`/api/guilds/${G}/session/mute`,{muted:true,sessionId:'binding'});
 assert.equal(mute.status,200);assert.equal(session.muted,true);assert.deepEqual(remembered,[true]);
 const ded=await call(sessions,{},`/api/guilds/${G}/session/dedicated`,{userIds:[snow(4)],sessionId:'binding'});
 assert.equal(ded.status,200);assert.deepEqual([...session.dedicated],[snow(4)]);
 sessions.runtime.remember=()=>{throw Error('simulated ENOSPC');};
 assert.equal((await call(sessions,{},`/api/guilds/${G}/session/mute`,{muted:false,sessionId:'binding'})).status,500);
 assert.equal(session.muted,true,'a failed save rolls the mute change back');
});

test('SES-9: the party registry is written atomically and a damaged file is quarantined, not fatal',async t=>{
 quiet(t);const dir=tmp(t,'audit-ses9-');
 const config=require('../src/config');const prev=config.dataDir;config.dataDir=dir;t.after(()=>{config.dataDir=prev;});
 const janitor=require('../src/janitor');
 const file=path.join(dir,'party-channels.json');
 fs.writeFileSync(file,'{"1111111111111');
 const ch={id:'333333333333333333',guild:{id:G},guildId:G};
 janitor.track(ch,'logical');
 assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{[G]:{[ch.id]:{logicalSessionId:'logical',retired:false}}});
 assert.ok(fs.readdirSync(dir).some(name=>name.startsWith('party-channels.json.corrupt-')),'the damaged bytes are preserved');
 assert.equal(fs.readdirSync(dir).filter(name=>name.endsWith('.tmp')).length,0);
 assert.match(fs.readFileSync(path.join(__dirname,'../src/janitor.js'),'utf8'),/writeAtomic/);
});

test('SES-10: a failed checkpoint in Close Party rolls the pending close back',async t=>{
 quiet(t);const h=harness();await lifecycle.createParty(h.sessions,'guild','session');
 const real=h.session.checkpoint;let fail=true;
 h.session.checkpoint=function(){if(fail){fail=false;throw Error('simulated ENOSPC');}return real.call(this);};
 assert.match(await msg(()=>lifecycle.closeParty(h.sessions,'guild','session','created-1',{mode:'move',destinationId:'waiting'})),/ENOSPC/);
 assert.equal(h.session.pendingPartyClose,null);
 assert.equal((await lifecycle.closeParty(h.sessions,'guild','session','created-1',{mode:'disconnect'})).party.mode,'disconnect');
});

test('AUD-3: a decoder wrapper that does not exec is killed as a process group and uploads recover',{timeout:20000},async t=>{
 const dir=tmp(t,'audit-aud3-');
 const wrapper=path.join(dir,'wrapper.sh');
 fs.writeFileSync(wrapper,'#!/bin/sh\n/bin/sleep 1000\n');fs.chmodSync(wrapper,0o755);
 const {MusicLibrary,UPLOAD_BYTES}=require('../src/music-library');
 const lib=new MusicLibrary({dataDir:dir,decoderPath:wrapper,decodeTimeoutMs:300});
 const body={name:'x',format:'mp3',[UPLOAD_BYTES]:Buffer.from('ID3 not really audio')};
 const started=Date.now();
 await assert.rejects(lib.upload(G,body),{status:400});
 assert.ok(Date.now()-started<5000,'the upload settles soon after the time budget');
 assert.equal(lib.decoding,false);
 await assert.rejects(lib.upload(G,body),e=>e.status===400 && !/busy/.test(e.message));
});

test('AUD-5: suppressing one caller interrupts only that caller’s streams',()=>{
 const {PassThrough}=require('node:stream');
 const {AllianceBridge}=require('../src/bridge');const {AudioRouter}=require('../src/audio');const {MainCaller}=require('../src/main-caller');
 const A='111111111111111111',B='222222222222222222',U='333333333333333333',V='444444444444444444',X='555555555555555555';
 const sessions=new Map();
 for(const [id,caller] of [[A,U],[B,V]]){const inputs=new Map();const receiver={subscriptions:inputs,subscribe(user){let s=inputs.get(user);if(!s||s.destroyed){s=new PassThrough({objectMode:true});inputs.set(user,s);}return s;},speaking:{users:new Map()}};
  const s={guild:{id,client:{isReady:()=>true,user:{id:'cb'}},members:{cache:new Map()}},config:{whisperSilenceMs:50},dedicated:new Set([caller]),mainCaller:new MainCaller(caller),channels:Array.from({length:3},(_,i)=>({id:id+'-'+i})),
   additionalCallActive:u=>u===X,canCallout:u=>u===X||u===caller,
   relays:Array.from({length:3},(_,i)=>({client:{isReady:()=>true,user:{id:'relay-'+id+i}},connection:{state:{status:'ready'},receiver},voicePlayer:{stop(){s.playerStops=(s.playerStops||0)+1;}},playOpus:st=>st.resume()}))};
  s.mainCaller.observe(s.channels[0].id,true);s.audio=new AudioRouter(s);s.receiver=receiver;sessions.set(id,s);}
 const a=sessions.get(A),c=sessions.get(B);
 const b=new AllianceBridge({sessions,insanityGuildId:A,allianceGuildId:B});b.start(A);
 try{
  a.audio.broadcast(U,0,a.receiver);c.audio.broadcast(V,0,c.receiver);c.audio.additionalBroadcast(1,X,c.receiver);
  const others=[...a.audio.streams.values(),...c.audio.streams.values()].filter(x=>x.userId!==X).map(x=>x.stream);
  assert.equal(others.length,2);
  const stops=[a.playerStops||0,c.playerStops||0];
  b.configure(A,'suppress-caller',{guildId:B,userId:X,enabled:true});
  assert.equal(others.filter(s=>s.destroyed).length,0,'unrelated speakers keep talking');
  assert.deepEqual([a.playerStops||0,c.playerStops||0],stops,'no relay player is reset');
  assert.equal([...c.audio.streams.values()].some(x=>x.userId===X),false,'the suppressed caller is cut');
 }finally{b.end(A);a.audio.stop();c.audio.stop();for(const m of b.mixers.values())m.stop();}
});

test('ATT-4: the per-user hydrating collector is a test fixture, not shipped bot code (D20)',()=>{
 assert.equal(fs.existsSync(path.join(__dirname,'../src/attendance-observation.js')),false);
 for(const file of fs.readdirSync(path.join(__dirname,'../src'))){
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname,'../src',file),'utf8'),/attendance-observation/,file);
 }
});
