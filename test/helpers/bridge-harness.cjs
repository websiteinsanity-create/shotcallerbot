'use strict';
// Two-guild Alliance Bridge harness copied from test/bridge.test.cjs.
const {PassThrough}=require('node:stream');
const {AllianceBridge}=require('../../src/bridge');const {AudioRouter}=require('../../src/audio');const {MainCaller}=require('../../src/main-caller');
const A='111111111111111111',B='222222222222222222',U='333333333333333333',V='444444444444444444',X='555555555555555555';
function harness(){const sessions=new Map(),outputs=[];
 for(const [id,caller] of [[A,U],[B,V]]){const inputs=new Map();const receiver={subscriptions:inputs,subscribe(user){let stream=inputs.get(user);if(!stream || stream.destroyed){stream=new PassThrough({objectMode:true});inputs.set(user,stream);}return stream;},speaking:{users:new Map()}};
  const s={guild:{id,client:{isReady:()=>true,user:{id:'control-bot'}},members:{cache:new Map()}},config:{whisperSilenceMs:50},dedicated:new Set([caller]),mainCaller:new MainCaller(caller),channels:Array.from({length:12},(_,i)=>({id:id+'-'+i})),additionalCallActive:u=>u===X,relays:Array.from({length:12},(_,i)=>({client:{isReady:()=>true,user:{id:'relay-'+i}},connection:{state:{status:'ready'},receiver},playOpus:stream=>{outputs.push({id,i,stream});stream.resume();}}))};s.mainCaller.observe(s.channels[0].id,true);s.audio=new AudioRouter(s);s.inputs=inputs;sessions.set(id,s);
 }
 const saved=[];const b=new AllianceBridge({sessions,insanityGuildId:A,allianceGuildId:B,save:s=>saved.push(JSON.parse(JSON.stringify(s)))});return {b,sessions,a:sessions.get(A),c:sessions.get(B),outputs,saved,stop(){b.end(A);for(const s of sessions.values())s.audio.stop();}};
}
module.exports={harness,A,B,U,V,X};
