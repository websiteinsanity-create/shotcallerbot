const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path'),{EventEmitter}=require('node:events');
function harness(){let clients=0,logins=0,logouts=0,now=1000;const timers=[],joins=[],events=[];
 class Client extends EventEmitter{constructor(){super();clients++;this.user={id:'relay'};this.channels={fetch:async id=>({id,guild:{members:{me:{}},voiceAdapterCreator:{}},permissionsFor:()=>({has:()=>true})})};}async login(){logins++;this.emit('ready');}async destroy(){logouts++;}}
 const voice={joinVoiceChannel:opts=>{joins.push(opts);const c=new EventEmitter();c.state={status:'ready'};c.receiver={};c.subscribe=p=>{c.player=p;};c.destroy=()=>{c.state={status:'destroyed'};c.emit('stateChange',{},c.state);};c.rejoin=()=>{};return c;},createAudioPlayer:()=>Object.assign(new EventEmitter(),{stop(){},play(){}}),entersState:async c=>{if(c.state.status!=='ready')throw Error('disconnected');},VoiceConnectionStatus:{Ready:'ready',Destroyed:'destroyed'}};
 const module={exports:{}};vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/relay.js'),'utf8'),{module,console,Date:{now:()=>now},setTimeout:(fn,delay)=>{const t={fn,delay};timers.push(t);return t;},clearTimeout:t=>{if(t)t.cancelled=true;},require:n=>n==='discord.js'?{Client,GatewayIntentBits:{},PermissionFlagsBits:{}}:n==='@discordjs/voice'?voice:{watchSpeakingFlags(){}}});
 return {Relay:module.exports.Relay,voice,timers,joins,events,metrics:()=>({clients,logins,logouts}),advance:()=>{const t=timers.find(t=>!t.cancelled&&!t.done);if(t){t.done=true;now+=t.delay;t.fn();}return t;}};
}
test('same relay account logs in once, holds two independent guild connections and survives one session stop',async()=>{const h=harness(),a=new h.Relay('token',0),b=new h.Relay('token',0);try{await Promise.all([a.login(),b.login()]);assert.equal(h.metrics().logins,1);assert.equal(h.metrics().clients,1);await a.connect('party-a','guild-a');await b.connect('party-b','guild-b');assert.notEqual(a.connection,b.connection);assert.notEqual(a.voicePlayer,b.voicePlayer);assert.deepEqual(h.joins.map(j=>j.guildId),['guild-a','guild-b']);const conn=b.connection;await a.destroy();assert.equal(h.metrics().logouts,0);assert.equal(b.connection,conn);assert.equal(conn.state.status,'ready');await b.destroy();assert.equal(h.metrics().logouts,1);}finally{await a.destroy();await b.destroy();}});
test('recovery retries beyond five attempts with bounded backoff and is cancelled by stop',async()=>{const h=harness(),r=new h.Relay('token',0,{operation:{event:(type,data)=>h.events.push({type,data})}});await r.connect('party','guild');const conn=r.connection;conn.state.status='disconnected';const pending=r._recover(conn);const delays=[];
 for(let n=0;n<8;n++){for(let i=0;i<10;i++)await Promise.resolve();const t=h.advance();if(t)delays.push(t.delay);}
 assert(r.rejoins>5);assert.deepEqual(delays.slice(0,5),[1000,2000,5000,10000,30000]);assert(h.events.some(e=>e.type==='relay.recovery.warning'));assert.equal(h.events.filter(e=>e.type==='relay.recovery.warning').length,1);await r.destroy();await pending;assert.equal(r.recovering,false);assert.equal(r.connection,null);
});
test('a duplicate connection in one guild is rejected without disconnecting its owner',async()=>{const h=harness(),a=new h.Relay('token',0),b=new h.Relay('token',0);await a.connect('party-a','guild-a');await assert.rejects(b.connect('party-b','guild-a'),/already has a voice/);await b.destroy();assert.equal(a.connection.state.status,'ready');await a.destroy();});
test('simultaneous connects on the owning relay share one join',async()=>{
 const h=harness(),relay=new h.Relay('token',0);
 try{
  await Promise.all([relay.connect('party','guild'),relay.connect('party','guild')]);
  const connection=relay.connection;
  await relay.connect('party','guild');
  await assert.rejects(relay.connect('other','guild'),/bound to one channel/);
  assert.equal(h.joins.length,1);
  assert.equal(relay.connection,connection);
 }finally{await relay.destroy();}
});
test('shared gateway events affect only the matching shard and expose actual retries',async()=>{
 const h=harness(),resets=[];
 const a=new h.Relay('token',0,{onPriorityReset:r=>resets.push(r)});
 const b=new h.Relay('token',0,{onPriorityReset:r=>resets.push(r)});
 try{
  await Promise.all([a.connect('party-a','guild-a'),b.connect('party-b','guild-b')]);
  a.shardId=1;
  b.shardId=2;
  a.client.emit('shardDisconnect',{},1);
  assert.deepEqual(resets,[a]);
  assert.equal(a.gatewayReconnecting,false);
  assert.equal(b.disconnectedSince,null);
  a.client.emit('shardReconnecting',1);
  assert.equal(a.gatewayReconnecting,true);
  assert.equal(b.gatewayReconnecting,undefined);
  a.client.emit('shardResume',1);
  assert.equal(a.gatewayReconnecting,false);
  assert.equal(a.disconnectedSince,null);
 }finally{await a.destroy();await b.destroy();}
});
