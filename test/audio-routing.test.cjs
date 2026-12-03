const {test}=require('node:test'),assert=require('node:assert/strict');
const {PassThrough}=require('node:stream');
const {AudioRouter,prioritySourceIsCurrent}=require('../src/audio');
const {MainCaller}=require('../src/main-caller');
const {OpusEncoder}=require('@discordjs/opus');
const MAIN='100000000000000001',EXTRA='100000000000000002';
function harness(main=null){const streams=new Map(),receiver={subscriptions:streams,subscribe(id){if(!streams.has(id))streams.set(id,new PassThrough({objectMode:true}));return streams.get(id);}};
 const outputs=[];const s={config:{whisperSilenceMs:100},dedicated:new Set(main?[main]:[]),mainCaller:new MainCaller(main),channels:Array.from({length:12},(_,i)=>({id:'channel'+i})),additionalCallActive:id=>id===EXTRA,relays:Array.from({length:12},(_,i)=>({connection:{state:{status:'ready'},receiver},playOpus:stream=>{outputs.push({index:i,stream});stream.resume();}}))};s.audio=new AudioRouter(s);return{s,receiver,outputs,streams};}
test('PTT-Prio reaches all other relays without a main caller; ordinary speech stays local',()=>{const h=harness();try{h.s.audio.broadcast(EXTRA,7,h.receiver);assert.equal(h.outputs.length,0);h.s.audio.additionalBroadcast(7,EXTRA,h.receiver);assert.equal(h.outputs.length,11);assert(!h.outputs.some(o=>o.index===7));}finally{h.s.audio.stop();}});
test('PTT-Prio reaches only the ready main caller channel and falls back when unavailable',()=>{const h=harness(MAIN);try{h.s.mainCaller.observe('channel2',true);h.s.audio.additionalBroadcast(7,EXTRA,h.receiver);assert.deepEqual(h.outputs.map(o=>o.index),[2]);h.s.audio.stop();h.outputs.length=0;h.s.mainCaller.observe(null,false);h.s.audio.additionalBroadcast(7,EXTRA,h.receiver);assert.equal(h.outputs.length,11);}finally{h.s.audio.stop();}});
test('callout in main caller channel does not echo back into that channel',()=>{const h=harness(MAIN);try{h.s.mainCaller.observe('channel7',true);h.s.audio.additionalBroadcast(7,EXTRA,h.receiver);assert.equal(h.outputs.length,0);}finally{h.s.audio.stop();}});
test('external main bot receives callouts and broadcasts only the selected main caller',()=>{const h=harness(MAIN);try{h.s.mainChannelId='external';h.s.main={state:{status:'ready'},receiver:h.receiver};h.s.followTarget={playOpus:stream=>{h.outputs.push({index:'external',stream});stream.resume();}};h.s.mainCaller.observe('external',true);h.s.audio.additionalBroadcast(7,EXTRA,h.receiver);assert.deepEqual(h.outputs.map(o=>o.index),['external']);h.s.audio.stop();h.outputs.length=0;h.s.audio.broadcast(MAIN,-1,h.receiver);assert.equal(h.outputs.length,12);}finally{h.s.audio.stop();}});
test('paused audio creates no routes and stop discards existing sources',()=>{const h=harness();try{h.s.paused=true;h.s.audio.additionalBroadcast(7,EXTRA,h.receiver);assert.equal(h.outputs.length,0);h.s.paused=false;h.s.audio.additionalBroadcast(7,EXTRA,h.receiver);assert.equal(h.s.audio.streams.size,1);h.s.audio.stop();assert.equal(h.s.audio.streams.size,0);assert.equal(h.s.audio.mixers.size,0);}finally{h.s.audio.stop();}});
test('real Opus packets from simultaneous main and extra callers share one player and decode successfully',async()=>{const h=harness(MAIN);const encoded=new OpusEncoder(48000,2),decoded=new OpusEncoder(48000,2),pcm=Buffer.alloc(3840);for(let i=0;i<1920;i++)pcm.writeInt16LE(Math.round(2000*Math.sin(i*0.1)),i*2);
 try{h.s.mainCaller.observe('channel2',true);h.s.audio.broadcast(MAIN,2,h.receiver);h.s.audio.additionalBroadcast(7,EXTRA,h.receiver);
 assert.equal(h.outputs.filter(o=>o.index===2).length,1);assert.equal(h.s.audio.streams.size,2);
 // channel 0 hears the main; channel 2 hears the additional caller. A second additional
 // caller routed to the same main channel must reuse that channel's player.
 h.s.additionalCallActive=()=>true;const SECOND='100000000000000003';h.s.audio.additionalBroadcast(8,SECOND,h.receiver);assert.equal(h.outputs.filter(o=>o.index===2).length,1);
 const output=h.outputs.find(o=>o.index===2).stream;
 const packetPromise=new Promise(resolve=>output.once('data',resolve));
 for(const id of [MAIN,EXTRA,SECOND])h.streams.get(id).write(encoded.encode(pcm));
 const packet=await packetPromise;const result=decoded.decode(packet);assert.equal(result.length,3840);assert(result.some(x=>x!==0));
 }finally{h.s.audio.stop();}
});

test('dropping one target discards its queued speech and preserves other parties; recovery adds only fresh frames',()=>{const h=harness(MAIN);try{h.s.audio.broadcast(MAIN,0,h.receiver);const bad=h.s.relays[5],healthy=h.s.relays[6],oldMixer=h.s.audio.mixers.get(bad),healthyMixer=h.s.audio.mixers.get(healthy);assert(oldMixer);assert(healthyMixer);oldMixer.push('main:'+MAIN,Buffer.alloc(3840,1));bad.connection.state.status='disconnected';h.s.audio.dropTarget(bad);assert.equal(oldMixer.sources.size,0);assert.equal(oldMixer.output,null);assert.equal(h.s.audio.mixers.get(healthy),healthyMixer);assert.equal(h.s.audio.streams.size,1);bad.connection.state.status='ready';h.s.audio.refreshTargets();const fresh=h.s.audio.mixers.get(bad);assert(fresh);assert.notEqual(fresh,oldMixer);assert.equal(fresh.sources.get('main:'+MAIN).queue.length,0);assert.equal(h.s.audio.mixers.get(healthy),healthyMixer);}finally{h.s.audio.stop();}});

test('loss of a source receiver cannot continue forwarding buffered source audio',()=>{const h=harness(MAIN);try{h.s.audio.broadcast(MAIN,0,h.receiver);assert.equal(h.s.audio.streams.size,1);h.s.audio.dropReceiver(h.receiver);assert.equal(h.s.audio.streams.size,0);assert(h.streams.get(MAIN).destroyed);for(const mixer of h.s.audio.mixers.values())assert.equal(mixer.sources.size,0);}finally{h.s.audio.stop();}});

test('late speaking events from disconnected or replaced source receivers are discarded',()=>{const h=harness(MAIN);try{h.s.relays[0].connection.state.status='disconnected';h.s.audio.broadcast(MAIN,0,h.receiver);assert.equal(h.outputs.length,0);h.s.relays[0].connection={state:{status:'ready'},receiver:{}};h.s.audio.broadcast(MAIN,0,h.receiver);assert.equal(h.outputs.length,0);}finally{h.s.audio.stop();}});

test('an ongoing callout follows the main caller to a different party without restarting its input stream',()=>{const h=harness(MAIN);try{h.s.mainCaller.observe('channel2',true);h.s.audio.additionalBroadcast(7,EXTRA,h.receiver);const stream=h.streams.get(EXTRA),old=h.s.audio.mixers.get(h.s.relays[2]);old.push('extra:'+EXTRA,Buffer.alloc(3840,1));h.s.mainCaller.observe('channel3',true);h.s.audio.refreshTargets();assert.equal(h.streams.get(EXTRA),stream);assert.equal(stream.destroyed,false);assert.equal(old.sources.size,0);const next=h.s.audio.mixers.get(h.s.relays[3]);assert(next.sources.has('extra:'+EXTRA));assert.equal(next.sources.get('extra:'+EXTRA).queue.length,0);}finally{h.s.audio.stop();}});

test('revoking a callout during speech drops its source and queued audio before processing more packets',()=>{
 const h=harness(MAIN);
 try{
  h.s.mainCaller.observe('channel2',true);
  h.s.audio.additionalBroadcast(7,EXTRA,h.receiver);
  const stream=h.streams.get(EXTRA),mixer=h.s.audio.mixers.get(h.s.relays[2]);
  mixer.push('extra:'+EXTRA,Buffer.alloc(3840,1));
  h.s.additionalCallActive=()=>false;
  stream.write(Buffer.alloc(10));
  assert.equal(h.s.audio.stats.packets,0);
  assert.equal(h.s.audio.streams.size,0);
  assert.equal(mixer.sources.size,0);
  assert(stream.destroyed);
 }finally{h.s.audio.stop();}
});

test('a moved caller can only acquire priority from their current ready relay',()=>{
 const h=harness(MAIN);
 h.s.guild={client:{isReady:()=>true},voiceStates:{cache:new Map([[EXTRA,{channelId:'channel8'}]])}};
 const stale=h.s.relays[7],current=h.s.relays[8];
 assert.equal(prioritySourceIsCurrent(h.s,EXTRA,stale),false);
 assert.equal(prioritySourceIsCurrent(h.s,EXTRA,current),true);
 assert.equal(prioritySourceIsCurrent(h.s,EXTRA,undefined),false);
 current.gatewayReconnecting=true;
 assert.equal(prioritySourceIsCurrent(h.s,EXTRA,current),false);
 current.gatewayReconnecting=false;
 h.s.guild.voiceStates.cache.set(EXTRA,{channelId:null});
 assert.equal(prioritySourceIsCurrent(h.s,EXTRA,current),false);
});

test('old speaking callbacks cannot replace a newer route when both relays remain connected',()=>{
 const h=harness(MAIN);
 h.s.guild={voiceStates:{cache:new Map([[EXTRA,{channelId:'channel8'}]])}};
 try{
  h.s.mainCaller.observe('channel2',true);
  h.s.audio.additionalBroadcast(8,EXTRA,h.receiver);
  const current=h.s.audio.streams.get('extra:'+EXTRA);
  assert.equal(current.sourceId,'channel8');
  h.s.audio.additionalBroadcast(7,EXTRA,h.receiver);
  assert.equal(h.s.audio.streams.get('extra:'+EXTRA),current);
  assert.equal(current.stream.destroyed,false);
  h.s.audio.dropUserSource(EXTRA,'channel7');
  assert.equal(h.s.audio.streams.get('extra:'+EXTRA),current);
  h.s.audio.dropUserSource(EXTRA,'channel8');
  assert.equal(h.s.audio.streams.size,0);
 }finally{h.s.audio.stop();}
});

test('pausing transport can retain only a local optional playback mixer',()=>{
 const h=harness(MAIN);
 try{
  h.s.mainCaller.observe('channel2',true);
  const local=h.s.audio.mixer(h.s.relays[6]);
  local.playOptional({nextFrame:()=>Buffer.alloc(3840)});
  h.s.audio.additionalBroadcast(7,EXTRA,h.receiver);
  assert.equal(h.s.audio.mixers.size,2);
  h.s.audio.stop({preserveMusic:true});
  assert.equal(h.s.audio.mixers.size,1);
  assert.equal(h.s.audio.mixers.get(h.s.relays[6]),local);
  assert.ok(local.optional);
  assert.equal(h.s.audio.streams.size,0);
 }finally{h.s.audio.stop();}
});
