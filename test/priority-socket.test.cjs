
const {test}=require('node:test'),assert=require('node:assert/strict'),{EventEmitter}=require('node:events');
const {watchSpeakingFlags}=require('../src/speakingflags');
test('priority packets remain guild-local on shared accounts and reattach after socket replacement',()=>{
 const connect=()=>{const ws=new EventEmitter(),networking=Object.assign(new EventEmitter(),{state:{ws}}),connection=Object.assign(new EventEmitter(),{state:{networking}});return{connection,networking,ws};};
 const a=connect(),b=connect(),receivedA=[],receivedB=[];let resets=0;watchSpeakingFlags(a.connection,'Insanity',(u,f)=>receivedA.push([u,f]));const stop=watchSpeakingFlags(b.connection,'Alliance',(u,f)=>receivedB.push([u,f]),()=>resets++);
 b.ws.emit('packet',{op:5,d:{user_id:'alliance-caller',speaking:5}});assert.deepEqual(receivedB,[['alliance-caller',5]]);assert.equal(receivedA.length,0);
 const next=new EventEmitter();b.networking.emit('stateChange',b.networking.state,{ws:next});next.emit('packet',{op:5,d:{user_id:'alliance-caller',speaking:1}});assert.deepEqual(receivedB.at(-1),['alliance-caller',1]);
 b.ws.emit('packet',{op:5,d:{user_id:'alliance-caller',speaking:5}});
 assert.equal(resets,1);
 assert.equal(b.ws.listenerCount('packet'),0);
 assert.deepEqual(receivedB,[['alliance-caller',5],['alliance-caller',1]]);
 a.ws.emit('packet',{op:5,d:{user_id:'insanity-caller',speaking:5}});assert.deepEqual(receivedA,[['insanity-caller',5]]);
 stop();stop();
 assert.equal(resets,2);
 assert.equal(next.listenerCount('packet'),0);
 assert.equal(b.networking.listenerCount('stateChange'),0);
 assert.equal(b.connection.listenerCount('stateChange'),0);
});

test('a packet listener already captured by the old socket cannot change flags after a socket replacement',()=>{
 const ws=new EventEmitter(),replacement=new EventEmitter();
 const networking=Object.assign(new EventEmitter(),{state:{ws}});
 const connection=Object.assign(new EventEmitter(),{state:{status:'ready',networking}});
 const delivered=[];
 const packet={op:5,d:{user_id:'caller',speaking:5}};
 ws.once('packet',()=>networking.emit('stateChange',networking.state,{ws:replacement}));
 const stop=watchSpeakingFlags(connection,'relay',(_user,flags)=>delivered.push(flags));
 ws.emit('packet',packet);
 assert.deepEqual(delivered,[]);
 replacement.emit('packet',packet);
 assert.deepEqual(delivered,[5]);
 stop();
});
