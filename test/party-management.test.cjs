'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {EventEmitter}=require('node:events');
const lifecycle=require('../src/lifecycle');

function harness(relayTokens=['relay-0','relay-1','relay-2']){
 const module={exports:{}}, voiceCalls=[], checkpoints=[], channels=new Map(), transports=[];
 const config={relayTokens,mainToken:'main',calloutAutoOffMs:20000,partyPlacement:'inplace',partyCloseDestinations:new Map([['guild','waiting']])};
 const toggles={createError:null,connectError:null,cleanupError:null,lookupError:null,releaseConnect:null,loggedAudits:[]};
 const client=new EventEmitter();
 client.user={id:'main'};
 const guild={id:'guild',client,members:{me:{},cache:new Map()},voiceStates:{cache:new Map()}};
 function channel(id,name){
  const item={id,name,type:2,guild,send:async()=>{}};
  channels.set(id,item);
  return item;
 }
 guild.channels={
  create:async options=>{
   voiceCalls.push(['create',options.name,options.reason]);
   if(toggles.createError)throw toggles.createError;
   return channel('created-'+voiceCalls.filter(x=>x[0]==='create').length,options.name);
  }
 };
 guild.fetchAuditLogs=async()=>({entries:toggles.loggedAudits});
 const janitor={
  track(item,owner){voiceCalls.push(['track',item.id,owner]);},
  findVoiceChannel:async (server,id)=>{
   if(toggles.lookupError)throw toggles.lookupError;
   return channels.get(id) || null;
  },
  validateDestination:async (server,id,owned)=>{if(!id || owned.includes(id) || !channels.has(id))throw Error('Invalid destination');},
  validateCleanupSource:async()=>{},
  cleanupOwned:async (server,id,options)=>{
   voiceCalls.push(['cleanup',id,options.mode,options.destinationId]);
   if(toggles.cleanupError)throw toggles.cleanupError;
   channels.delete(id);
  }
 };
 class Relay {
  constructor(token,slot,options){
   Object.assign(this,{token,slot,options,client:{user:{id:token},isReady:()=>true}});
   transports.push(this);
  }
  async login(){}
  async connect(id){
   if(toggles.releaseConnect)await toggles.releaseConnect;
   if(toggles.connectError)throw toggles.connectError;
   const speaking=Object.assign(new EventEmitter(),{users:new Map()});
   this.connection={state:{status:'ready'},receiver:{speaking}};
   this.channelId=id;
  }
  async destroy(){this.destroyed=true;}
 }
 const modules={
  './config':config,'./relay':{Relay},'./janitor':janitor,'./main-caller':require('../src/main-caller'),
  './audio':{},'node:crypto':require('node:crypto'),
  'discord.js':{ChannelType:{GuildVoice:2}},'@discordjs/voice':{VoiceConnectionStatus:{Ready:'ready'}}
 };
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/session.js'),'utf8'),
  {module,console,require:name=>modules[name] || {}});
 const anchor=channel('anchor','Permanent anchor');
 channel('waiting','Waiting Room');
 channel('other','Alternate destination');
 const session=new module.exports.Session(guild,anchor,'main-caller',1);
 const firstRelay={channelId:anchor.id,destroy(){assert.fail('Existing relay was destroyed');}};
 Object.assign(session,{sessionId:'session',logicalSessionId:'logical',channels:[anchor],relays:[firstRelay],
  voiceListener:()=>{},syncMainCaller:()=>{},postCallout:async()=>{},
  checkpoint(){checkpoints.push(JSON.parse(JSON.stringify({
   pendingPartyAdd:this.pendingPartyAdd,pendingPartyClose:this.pendingPartyClose,pendingCreate:this.pendingCreate,
   count:this.count,relaySlots:this.relaySlots,channels:this.channels.map(item=>item.id)
  })));},
  audio:{refreshTargets(){},dropTarget(){},dropReceiver(){}}
 });
 const sessions=new Map([[guild.id,session]]);
 return {session,sessions,guild,channels,voiceCalls,checkpoints,transports,toggles,firstRelay,channel};
}

test('additional party checkpoints identity before publication and leaves live voice and binding intact',async()=>{
 const h=harness();
 let release;
 h.toggles.releaseConnect=new Promise(resolve=>{release=resolve;});
 const adding=lifecycle.createParty(h.sessions,h.guild.id,h.session.sessionId);
 assert.equal(lifecycle.activeSession(h.sessions,h.guild.id),h.session);
 assert.equal(h.session.partyOperation.kind,'adding-party');
 assert.equal(h.session.count,1);
 assert.throws(()=>lifecycle.stopSession(h.sessions,h.guild.id,h.session.sessionId),/in progress/);
 await assert.rejects(lifecycle.createParty(h.sessions,h.guild.id,h.session.sessionId),/party operation/);
 release();
 const result=await adding;
 assert.equal(result.party.channelId,'created-1');
 assert.equal(result.sessionId,'session');
 assert.equal(h.session.relays[0],h.firstRelay);
 assert.equal(h.session.count,2);
 assert.deepEqual(h.checkpoints.map(row=>[row.count,row.pendingPartyAdd?.channelId]),[[1,null],[1,'created-1'],[2,undefined]]);
 assert.deepEqual(h.checkpoints.at(-1).relaySlots,[0,1]);
 assert.match(h.voiceCalls[0][2],/^Shotcaller party creation logical \/ [0-9a-f-]{36}$/);
});

test('relay exhaustion rejects another party before creating anything',async()=>{
 const h=harness(['relay-0']);
 await assert.rejects(lifecycle.createParty(h.sessions,h.guild.id,'session'),/No available relay/);
 assert.deepEqual(h.voiceCalls,[]);
 assert.equal(h.session.count,1);
});

test('failed relay connection leaves a durable known channel and retry reuses it',async()=>{
 const h=harness();
 h.toggles.connectError=Error('simulated relay failure');
 await assert.rejects(lifecycle.createParty(h.sessions,h.guild.id,'session'),/simulated relay failure/);
 assert.equal(h.session.count,1);
 assert.equal(h.checkpoints.at(-1).pendingPartyAdd.channelId,'created-1');
 assert(h.transports[0].destroyed);
 h.toggles.connectError=null;
 const result=await lifecycle.createParty(h.sessions,h.guild.id,'session');
 assert.equal(result.party.channelId,'created-1');
 assert.equal(h.voiceCalls.filter(call=>call[0]==='create').length,1);
});

test('uncertain creation cannot duplicate and reconciliation requires matching server audit proof',async()=>{
 const h=harness();
 h.toggles.createError=Error('simulated timeout');
 await assert.rejects(lifecycle.createParty(h.sessions,h.guild.id,'session'),/timeout/);
 const pending=h.session.pendingPartyAdd;
 assert.equal(pending.channelId,null);
 await assert.rejects(lifecycle.createParty(h.sessions,h.guild.id,'session'),/unconfirmed/);
 await assert.rejects(lifecycle.reconcilePartyAdd(h.sessions,h.guild.id,'session','other'),/does not confirm/);
 const owned=h.channel('created-uncertain','Party 2');
 h.toggles.loggedAudits=[{targetId:owned.id,executorId:'main',reason:h.voiceCalls[0][2]}];
 const result=await lifecycle.reconcilePartyAdd(h.sessions,h.guild.id,'session',owned.id);
 assert.equal(result.party.channelId,owned.id);
 assert.equal(h.voiceCalls.filter(call=>call[0]==='create').length,1);
 assert.equal(h.session.pendingPartyAdd,null);
});

test('party close permits Move override or explicit Disconnect and never closes the permanent anchor',async()=>{
 const h=harness();
 await lifecycle.createParty(h.sessions,h.guild.id,'session');
 await lifecycle.createParty(h.sessions,h.guild.id,'session');
 await assert.rejects(lifecycle.closeParty(h.sessions,h.guild.id,'session','anchor',{mode:'disconnect'}),/not a bot-managed party/);
 const failed=Error('simulated move failure');
 h.toggles.cleanupError=failed;
 await assert.rejects(lifecycle.closeParty(h.sessions,h.guild.id,'session','created-1',{mode:'move',destinationId:'other'}),failed);
 assert.equal(h.session.count,3);
 assert.equal(h.checkpoints.at(-1).pendingPartyClose.destinationId,'other');
 assert(h.channels.has('created-1'));
 h.toggles.cleanupError=null;
 await lifecycle.closeParty(h.sessions,h.guild.id,'session','created-1',{mode:'move',destinationId:'other'});
 assert.deepEqual(Array.from(h.session.relaySlots),[0,2]);
 await lifecycle.closeParty(h.sessions,h.guild.id,'session','created-2',{mode:'disconnect'});
 assert.deepEqual(h.voiceCalls.filter(call=>call[0]==='cleanup').at(-1),['cleanup','created-2','disconnect',undefined]);
 assert.equal(h.session.count,1);
 assert(h.channels.has('anchor'));
});

test('deleted ownership, exact Discord confirmation and durable slot precede targeted party recovery',async()=>{
 const h=harness();
 await lifecycle.createParty(h.sessions,h.guild.id,'session');
 await lifecycle.createParty(h.sessions,h.guild.id,'session');
 const relayA=h.session.relays[1],relayB=h.session.relays[2];
 const countCreated=()=>h.voiceCalls.filter(call=>call[0]==='create').length;
 assert(!lifecycle.queuePartyRecovery(h.sessions,h.guild.id,'anchor'));
 assert(lifecycle.queuePartyRecovery(h.sessions,h.guild.id,'created-1'));
 assert(lifecycle.queuePartyRecovery(h.sessions,h.guild.id,'created-1'));
 assert.equal(h.session.pendingPartyRecoveries.size,1);
 await lifecycle.recoverQueuedParty(h.sessions,h.guild.id);
 assert.equal(countCreated(),2); // Discord still returned the original channel.
 h.channels.delete('created-1');
 h.toggles.lookupError=Error('simulated temporary REST failure');
 lifecycle.queuePartyRecovery(h.sessions,h.guild.id,'created-1');
 await assert.rejects(lifecycle.recoverQueuedParty(h.sessions,h.guild.id),/temporary REST/);
 assert.equal(await lifecycle.recoverQueuedParty(h.sessions,h.guild.id),null);
 assert.equal(countCreated(),2);
 h.session.pendingPartyRecoveries.get(1).retryAt=0;
 h.toggles.lookupError=null;
 h.session.paused=true;
 const recovered=await lifecycle.recoverQueuedParty(h.sessions,h.guild.id);
 assert.equal(recovered.sessionId,'session');
 assert.equal(recovered.logicalSessionId,'logical');
 assert.equal(recovered.sessionState,'paused');
 assert.equal(recovered.party.channelId,'created-3');
 assert.deepEqual(h.checkpoints.slice(-2).map(row=>[row.pendingCreate,row.channels[1]]),[[1,'created-1'],[null,'created-3']]);
 assert.deepEqual(Array.from(h.session.relaySlots),[0,1,2]);
 assert.equal(h.session.relays[0],h.firstRelay);
 assert.equal(h.session.relays[2],relayB);
 assert(!relayB.destroyed);
 assert(relayA.destroyed);
 assert.equal(h.session.relays[1].slot,1);
 assert(h.channels.has('created-2'));
 assert.equal(h.session.pendingPartyRecoveries.size,0);
});

test('retry reuses the persisted replacement after relay reconnection fails',async()=>{
 const h=harness();
 await lifecycle.createParty(h.sessions,h.guild.id,'session');
 h.channels.delete('created-1');
 lifecycle.queuePartyRecovery(h.sessions,h.guild.id,'created-1');
 h.toggles.connectError=Error('simulated reconnect failure');
 await assert.rejects(lifecycle.recoverQueuedParty(h.sessions,h.guild.id),/reconnect failure/);
 assert.equal(h.checkpoints.at(-1).channels[1],'created-2');
 assert.equal(h.checkpoints.at(-1).pendingCreate,null);
 assert.equal(await lifecycle.recoverQueuedParty(h.sessions,h.guild.id),null);
 h.session.pendingPartyRecoveries.get(1).retryAt=0;
 h.toggles.connectError=null;
 const recovered=await lifecycle.recoverQueuedParty(h.sessions,h.guild.id);
 assert.equal(recovered.party.channelId,'created-2');
 assert.equal(h.voiceCalls.filter(call=>call[0]==='create').length,2);
 assert.equal(h.session.count,2);
 assert.equal(h.session.pendingPartyRecoveries.size,0);
});

test('an ambiguous replacement failure keeps pending intent and retries cannot create a duplicate',async()=>{
 const h=harness();
 await lifecycle.createParty(h.sessions,h.guild.id,'session');
 h.channels.delete('created-1');
 lifecycle.queuePartyRecovery(h.sessions,h.guild.id,'created-1');
 h.toggles.createError=Error('simulated uncertain POST');
 await assert.rejects(lifecycle.recoverQueuedParty(h.sessions,h.guild.id),/uncertain POST/);
 assert.equal(h.checkpoints.at(-1).pendingCreate,1);
 h.session.pendingPartyRecoveries.get(1).retryAt=0;
 h.toggles.createError=null;
 assert.equal(await lifecycle.recoverQueuedParty(h.sessions,h.guild.id),null);
 assert.equal(h.voiceCalls.filter(call=>call[0]==='create').length,2);
 assert.equal(h.session.relays[0],h.firstRelay);
});

test('a channel deleted during Restart is queued and repaired before another transport attempt',async()=>{
 const h=harness();
 await lifecycle.createParty(h.sessions,h.guild.id,'session');
 let fail;
 h.session.restart=()=>new Promise((_resolve,reject)=>{fail=reject;});
 const restarting=lifecycle.restartSession(h.sessions,h.guild.id,'session');
 h.channels.delete('created-1');
 assert(lifecycle.queuePartyRecovery(h.sessions,h.guild.id,'created-1'));
 assert.equal(await lifecycle.recoverQueuedParty(h.sessions,h.guild.id),null);
 h.session.degraded=true;
 h.session.startCancelled=true;
 h.session.relays=[];
 fail(Error('simulated Restart transport failure'));
 await assert.rejects(restarting,/simulated Restart/);
 const recovered=await lifecycle.recoverQueuedParty(h.sessions,h.guild.id);
 assert.equal(recovered.party.channelId,'created-2');
 assert.equal(h.session.relays.length,0);
 assert.equal(h.session.pendingPartyRecoveries.size,0);
 assert.equal(h.session.sessionId,'session');
});
