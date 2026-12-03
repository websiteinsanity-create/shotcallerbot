'use strict';
// Bridge regressions from the independent audit 2026-11-26 (SEC-2, SES-8, AUD-5).
const {test}=require('node:test'),assert=require('node:assert/strict');
const {AllianceBridge}=require('../src/bridge');
const {harness,A,B,U,V,X}=require('./helpers/bridge-harness.cjs');

test('SEC-2: an Alliance End and Start cannot lift an Insanity pause',()=>{const h=harness();try{
 h.b.start(A);h.b.configure(A,'pause');assert.equal(h.b.state,'paused');
 assert.throws(()=>h.b.configure(B,'resume'),e=>e.status===403);
 h.b.configure(B,'end');h.b.configure(B,'start');
 assert.equal(h.b.paused,true);assert.equal(h.b.state,'paused');assert.equal(h.b.routingReady,false);
 // Insanity itself can still resume, and an Insanity End clears every hold.
 h.b.configure(A,'resume');assert.equal(h.b.state,'active');
 h.b.configure(A,'pause');h.b.configure(A,'end');h.b.configure(B,'start');assert.equal(h.b.paused,false);
}finally{h.stop();}});

test('SEC-2: Insanity Swipe, Insanity-owned suppression and mains survive an Alliance End and Start',()=>{const h=harness();try{
 h.c.canCallout=u=>u===V||u===X;h.a.canCallout=()=>true;
 h.b.start(A);h.b.configure(A,'settings',{permissions:{callerSuppression:true}},true);
 h.b.configure(A,'mains',{mainEnabled:{[A]:false,[B]:false}});
 h.b.configure(A,'swipe',{enabled:true});h.b.configure(A,'suppress-caller',{guildId:B,userId:X,enabled:true});
 h.b.configure(B,'suppress-caller',{guildId:B,userId:V,enabled:true});
 h.b.configure(B,'end');const afterEnd=h.saved.at(-1);h.b.configure(B,'start');
 assert.equal(h.b.swipe,true);
 assert.equal(h.b.isSuppressed(B,X),true,'Insanity-owned suppression is kept');
 assert.equal(h.b.isSuppressed(B,V),true,'swipe keeps silencing the Alliance main');
 assert.equal(h.b.suppressed.has(B+':'+V),false,'Alliance-owned suppression is the Alliance’s own to drop');
 assert.deepEqual(h.b.mainEnabled,{[A]:false,[B]:false});
 assert.equal(h.b.targets(h.c,h.c.channels[0].id,false,V).length,0);
 // The hold is persisted so a process restart between End and Start keeps it.
 const restored=new AllianceBridge({sessions:h.sessions,insanityGuildId:A,allianceGuildId:B,saved:afterEnd});
 assert.equal(restored.insanityHold?.swipe,true);
}finally{h.stop();}});

const lifecycle=require('../src/lifecycle');
function endFixture(){
 const h=harness();
 for(const s of [h.a,h.c]){s.sessionId='bind-'+s.guild.id;s.createdChannels=[];s.count=12;}
 const choiceError=()=>Object.assign(Error('Choose Keep Bridge Waiting or End Alliance Bridge.'),{status:409,choices:['keep','end']});
 h.sessions.runtime={stopped:()=>h.b.reconcile(),bridge:h.b,
  requireBridgeChoice(guildId,choice){if(h.b.desired && h.b.belongs(guildId) && !['keep','end'].includes(choice))throw choiceError();},
  beforeStop(guildId,choice){this.requireBridgeChoice(guildId,choice);}};
 h.b.start(A);
 h.c.relays[3].connection.state.status='disconnected';h.c.relays[3].recovering=true;h.b.reconcile();
 assert.equal(h.b.routingReady,true);
 return h;
}

test('SES-8: an End rejected for a missing bridgeChoice never detaches the session from the Bridge',async()=>{const h=endFixture();try{
 let validated=0;h.a.validateEndOptions=async()=>{validated++;};
 await assert.rejects(lifecycle.endSession(h.sessions,A,h.a.sessionId,undefined,{mode:'disconnect'}),e=>e.status===409 && Array.isArray(e.choices));
 assert.equal(validated,0,'the choice is checked before validation');
 assert.equal(h.b.routingReady,true);assert.equal(h.a.bridge,h.b);
}finally{h.stop();}});

test('SES-8: the session stays attached while End options are validated and after a failed validation',async()=>{const h=endFixture();try{
 let release;h.a.validateEndOptions=()=>new Promise((_,reject)=>{release=()=>reject(Object.assign(Error('Invalid destination'),{status:400}));});
 const ending=lifecycle.endSession(h.sessions,A,h.a.sessionId,'keep',{mode:'move',destinationId:'777777777777777777'});
 await new Promise(r=>setImmediate(r));
 assert.equal(h.sessions.get(A).lifecycle,'validating-end');
 h.b.reconcile();
 assert.equal(h.b.routingReady,true,'routing survives the validation window');
 release();
 await assert.rejects(ending,/Invalid destination/);
 h.b.reconcile();
 assert.equal(h.b.routingReady,true);assert.equal(h.a.bridge,h.b);
}finally{h.stop();}});
