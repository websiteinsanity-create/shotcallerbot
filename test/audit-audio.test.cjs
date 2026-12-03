'use strict';
// Audio regressions from the independent audit 2026-11-26 (AUD-*), adapted from its probes.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {PassThrough}=require('node:stream');
const {Session}=require('../src/session');
const {AudioRouter}=require('../src/audio');
const EXTRA='100000000000000002';

function pttFixture(){
 const receivers=[];
 const voiceStates=new Map([[EXTRA,{channelId:'channel7'}]]);
 const guild={id:'900000000000000001',available:true,client:{isReady:()=>true,user:{id:'1'}},voiceStates:{cache:voiceStates},members:{cache:new Map([[EXTRA,{user:{bot:false},roles:{cache:new Map()}}]])}};
 const s=new Session(guild,{id:'channel0'},null,12);
 s.channels=Array.from({length:12},(_,i)=>({id:'channel'+i}));
 s.relays=s.channels.map((c,i)=>{const subs=new Map();const receiver={subscriptions:subs,speaking:{users:new Map()},subscribe(id){if(!subs.has(id))subs.set(id,new PassThrough({objectMode:true}));return subs.get(id);}};receivers.push(receiver);
  return {channelId:c.id,client:{isReady:()=>true,user:{id:'r'+i}},connection:{state:{status:'ready'},receiver},playOpus(st){st.resume();}};});
 s.additionalCallers.add(EXTRA);
 s.audio=new AudioRouter(s);
 const move=(from,to)=>{voiceStates.set(EXTRA,{channelId:to});s.onVoiceStateUpdate({channelId:from},{guild,id:EXTRA,channelId:to});};
 return {s,receivers,move,stop(){s.clearSpeechWindows();s.audio.stop();}};
}

test('AUD-1: a PTT key-down that arrives before the gateway move is applied when the move lands',t=>{
 const log=console.log;console.log=()=>{};t.after(()=>{console.log=log;});
 const f=pttFixture();t.after(()=>f.stop());
 f.receivers[8].speaking.users.set(EXTRA,true);
 f.s.onSpeakingFlags(EXTRA,5,f.s.relays[8]);
 assert.equal(f.s.priorityHeld.get(EXTRA)===true,false,'not yet authorised: gateway still shows the old channel');
 f.move('channel7','channel8');
 assert.equal(f.s.priorityHeld.get(EXTRA),true,'the early hold is applied once the move is visible');
 assert.equal(f.s.audio.streams.size,1,'speech is routed without a second key press');
 f.s.onSpeakingFlags(EXTRA,0,f.s.relays[8]);
 assert.equal(f.s.priorityHeld.has(EXTRA),false);
});

test('AUD-1: a pending hold is dropped on release, on expiry and when the user lands elsewhere',t=>{
 const log=console.log;console.log=()=>{};t.after(()=>{console.log=log;});
 const f=pttFixture();t.after(()=>f.stop());
 f.s.onSpeakingFlags(EXTRA,5,f.s.relays[8]);f.s.onSpeakingFlags(EXTRA,0,f.s.relays[8]);
 f.move('channel7','channel8');assert.equal(f.s.priorityHeld.has(EXTRA),false,'released before the move');
 f.move('channel8','channel7');
 f.s.onSpeakingFlags(EXTRA,5,f.s.relays[8]);f.move('channel7','channel9');
 assert.equal(f.s.priorityHeld.has(EXTRA),false,'landed in a different channel than the key source');
 f.move('channel9','channel7');
 f.s.onSpeakingFlags(EXTRA,5,f.s.relays[8]);f.s.pendingPriority.get(EXTRA).at-=5000;f.move('channel7','channel8');
 assert.equal(f.s.priorityHeld.has(EXTRA),false,'an expired pending hold is never applied');
});

const {AllianceBridge}=require('../src/bridge');const {MainCaller}=require('../src/main-caller');
function bridgePair(){
 const A='111111111111111111',B='222222222222222222',U='333333333333333333',V='444444444444444444';
 const sessions=new Map();
 for(const [id,caller] of [[A,U],[B,V]]){const inputs=new Map();const receiver={subscriptions:inputs,subscribe(user){let s=inputs.get(user);if(!s||s.destroyed){s=new PassThrough({objectMode:true});inputs.set(user,s);}return s;},speaking:{users:new Map()}};
  const s={guild:{id,client:{isReady:()=>true,user:{id:'cb'}},members:{cache:new Map()}},config:{whisperSilenceMs:50},dedicated:new Set([caller]),mainCaller:new MainCaller(caller),channels:Array.from({length:4},(_,i)=>({id:id+'-'+i})),additionalCallActive:()=>false,
   relays:Array.from({length:4},(_,i)=>({client:{isReady:()=>true,user:{id:'relay-'+id+i}},connection:{state:{status:'ready'},receiver},playOpus:st=>st.resume()}))};
  s.mainCaller.observe(s.channels[0].id,true);s.audio=new AudioRouter(s);s.receiver=receiver;sessions.set(id,s);}
 const b=new AllianceBridge({sessions,insanityGuildId:A,allianceGuildId:B});
 const cleanup=()=>{try{b.end(A);}catch{}for(const m of b.mixers.values())m.stop();for(const s of sessions.values()){for(const m of s.audio.mixers.values())m.stop();s.audio.stop();}};
 return {A,B,U,V,sessions,b,a:sessions.get(A),cleanup};
}

test('AUD-4: a bridge mixer kept for a local music clip drops the bridge jitter buffer for local speech',{timeout:10000},t=>{
 const {A,U,b,a,cleanup}=bridgePair();t.after(cleanup);
 b.start(A);b.configure(A,'settings',{bufferMs:100},true);
 const target=a.relays[2];const m=a.audio.mixer(target);
 assert.equal(m.bufferFrames,5);
 clearInterval(m.timer);m.timer=null;m.setInterval=()=>({});m.clearInterval=()=>{};
 m.playOptional({nextFrame:()=>Buffer.alloc(3840,1),ducking:()=>1});
 a.music={ducking:()=>1,active:{trigger:'manual',mixer:m},stopShared(){}};
 b.end(A);
 assert.equal(a.audio.mixers.get(target),m,'the manual clip keeps playing on its mixer');
 a.audio.broadcast(U,0,a.receiver);
 const key='main:'+U;
 assert.equal(m.bufferFrames,0,'local routing uses no bridge buffer');
 m.output.on('data',()=>{});
 m.push(key,Buffer.alloc(3840,0x10));m.tick();
 assert.equal(m.sources.get(key).queue.length,0,'the first voice frame is mixed in the first tick');
 a.audio.stop();
});

test('AUD-4: a local mixer promoted to bridge routing gets the bridge buffer',{timeout:10000},t=>{
 const {A,b,a,cleanup}=bridgePair();t.after(cleanup);
 const target=a.relays[2];const local=a.audio.mixer(target);
 assert.equal(local.bufferFrames,0);
 b.start(A);assert(b.routingReady);
 b.mixers.set(target,local);
 assert.equal(a.audio.mixer(target),local);
 assert.equal(local.bufferFrames,2,'default 40 ms bridge buffer');
 b.end(A);a.audio.stop();
});
