'use strict';
const path=require('node:path');
const {AllianceBridge}=require('./bridge');
const {loadRuntimeState,writeAtomic,assertWritable}=require('./runtime-state');
const {forwardRuntimeFile}=require('./forward-runtime');
const {reserveStart,completeStart,restartSession,recoverQueuedParty,queuePartyRecovery}=require('./lifecycle');
const {randomUUID}=require('node:crypto');
class Runtime {
 constructor(sessions,client,config){
  this.sessions=sessions;this.client=client;this.config=config;this.file=path.join(config.dataDir,'runtime.json');
  if(!!config.insanityGuildId!==!!config.allianceGuildId || (config.insanityGuildId && (!/^\d{15,25}$/.test(config.insanityGuildId) || !/^\d{15,25}$/.test(config.allianceGuildId) || config.insanityGuildId===config.allianceGuildId)))throw Error('Set two distinct Discord ids in INSANITY_GUILD_ID and ALLIANCE_GUILD_ID.');
  if(config.forwardRuntime)this.file=forwardRuntimeFile(config.dataDir);
  // Legacy data is migrated, damaged data is preserved under a new name; see runtime-state.js.
  const loaded=loadRuntimeState(this.file,{now:config.now,log:config.log,quarantine:!!config.forwardRuntime});this.saved=loaded.state;this.loadResult={kind:loaded.kind,notes:loaded.notes,preservedAs:loaded.preservedAs?path.basename(loaded.preservedAs):null};
  this.restoring=new Set();this.retryAt=new Map();this.restartRetryAt=new WeakMap();
  this.bridge=config.insanityGuildId && config.allianceGuildId?new AllianceBridge({sessions,insanityGuildId:config.insanityGuildId,allianceGuildId:config.allianceGuildId,saved:this.saved.bridge,save:value=>this.write({...this.saved,bridge:value})}):null;
  sessions.runtime=this;
 }
 write(state=this.saved){assertWritable(state);writeAtomic(this.file,state);this.saved=state;}
 quarantined(guildId){return this.saved.quarantine?.[guildId] || null;}
 setRecord(guildId,record){
  const sessions={...this.saved.sessions};
  if(record)sessions[guildId]=record;
  else if(guildId in sessions)delete sessions[guildId];
  else return;
  this.write({...this.saved,sessions});
 }
 capture(s,phase='active'){
  s.logicalSessionId ||= randomUUID();
  return {channelId:s.commandVoice.id,count:s.count,callerId:s.mainCaller.id,additionalCallers:[...s.additionalCallers],paused:!!s.paused,muted:!!s.muted,
   logicalSessionId:s.logicalSessionId,phase,pendingCreate:s.pendingCreate ?? null,
   ...(s.pendingCreate!=null && s.pendingCreateOperation?{pendingCreateOperation:s.pendingCreateOperation}:{}),pendingPartyClose:s.pendingPartyClose ?? null,
   pendingPartyAdd:s.pendingPartyAdd ?? null,
   relaySlots:s.relaySlots,
   channels:Array.from({length:s.count},(_,i)=>{
    const channel=s.channels[i];
    return channel?{id:channel.id,name:channel.name,created:s.createdChannels.includes(channel)}:s.restoreSpec?.channels?.[i] || null;
   })};
 }
 starting(s){
  const guildId=s.guild.id;
  // Keep the original IDs in the restore plan until each slot has been reconciled.
  this.setRecord(guildId,this.capture(s,'starting'));
  s.checkpoint=()=>{
   if(this.saved.sessions[guildId]?.phase!=='cleanup-pending')this.setRecord(guildId,this.capture(s,'starting'));
  };
 }
 started(s,{persist=true}={}){
  s.checkpoint=()=>this.remember(s);
  s.onChanged=()=>{if(this.sessions.get(s.guild.id)===s)this.remember(s);};
  if(persist)this.remember(s);
  this.bridge?.reconcile();
  s.resumeSpeaking?.();
 }
 remember(s){this.setRecord(s.guild.id,this.capture(s));}
 requireBridgeChoice(guildId,choice){
  if(this.bridge?.desired && this.bridge.belongs(guildId) && !['keep','end'].includes(choice)){
   throw Object.assign(Error('Choose Keep Bridge Waiting or End Alliance Bridge.'),{status:409,choices:['keep','end']});
  }
 }
 beforeStop(guildId,choice,endOptions=null,{skipBridge=false}={}){
  if(!skipBridge && this.bridge?.desired && this.bridge.belongs(guildId)){
   this.requireBridgeChoice(guildId,choice);
   if(choice==='end')this.bridge.end(guildId);
  }
  const record=this.saved.sessions[guildId];
  if(record)this.setRecord(guildId,{...record,phase:'cleanup-pending',endOptions});
 }
 finished(guildId){this.setRecord(guildId,null);}
 stopped(){this.bridge?.reconcile();}
 snapshot(guildId,admin=false){if(!this.bridge?.belongs(guildId))return null;return this.bridge.snapshot(guildId,admin);}
 pendingStatus(guildId){
  const record=this.saved.sessions[guildId];
  const quarantined=!record && this.quarantined(guildId);
  if(quarantined)return {logicalSessionId:null,sessionState:'stop-failed',quarantined:true,pendingCreate:null,pendingPartyClose:null,pendingPartyAdd:null};
  return record?{logicalSessionId:record.logicalSessionId || null,
   sessionState:record.phase==='cleanup-pending'?'stop-failed':record.pendingCreate!=null?'degraded':'recovering',
   pendingCreate:record.pendingCreate ?? null,pendingPartyClose:record.pendingPartyClose || null,
   pendingPartyAdd:record.pendingPartyAdd || null}:null;
 }
 // End for a persisted session that has no live session object (SES-6b, SES-1b). Explicit options replace the
 // stored ones; the cleanup itself runs through restoreOne's cleanup-pending path.
 endPersisted(guildId,{endOptions,logicalSessionId}={}){
  const fault=(message,status=409)=>Object.assign(Error(message),{status});
  const record=this.saved.sessions[guildId];
  if(!record)throw fault(this.quarantined(guildId)?'The saved session is quarantined. Repair the runtime state before ending it.':'There is no persisted session to end.');
  if(this.shuttingDown || this.sessions.has(guildId) || this.restoring.has(guildId))throw fault('Persisted session recovery or cleanup is in progress. Retry shortly.');
  if(logicalSessionId!==undefined && record.logicalSessionId && logicalSessionId!==record.logicalSessionId)throw fault('Session changed. Refresh before stopping it.');
  const blocked=record.phase==='cleanup-pending' || record.pendingCreate!=null;
  if(!blocked)throw fault('Persisted session recovery or cleanup is still pending.');
  const owned=(record.channels || []).filter(item=>item?.created).map(item=>item.id);
  if(endOptions?.mode==='move' && owned.includes(endOptions.destinationId))throw fault('Choose a destination outside this session’s managed parties.',400);
  const next={...record,phase:'cleanup-pending',endOptions:endOptions===undefined?(record.endOptions ?? null):endOptions};
  this.setRecord(guildId,next);
  this.retryAt.delete(guildId);
  this.pendingCleanup=this.restoreOne(guildId);
  return {ok:true,sessionState:'stopping',sessionId:null,logicalSessionId:record.logicalSessionId || null};
 }
 async restoreOne(guildId){
  let record=this.saved.sessions[guildId];if(this.shuttingDown || !record || this.sessions.has(guildId) || this.restoring.has(guildId) || Date.now()<(this.retryAt.get(guildId)||0))return;
  this.restoring.add(guildId);
  try{
   const guild=this.client.guilds.cache.get(guildId);if(!guild)throw Error('Restore guild unavailable');
   if(!guild.available && guild.available!==undefined)throw Error('Restore guild unavailable');
   if(record.pendingCreate!=null && record.phase!=='cleanup-pending')throw Error('Unconfirmed Discord channel creation. Reconcile the recorded slot or End the session.');
   if(record.phase==='cleanup-pending'){
    const janitor=require('./janitor');
    // SES-1/SES-2: an unconfirmed creation has no channel ID to clean up. Never block End on it; log it.
    if(record.pendingPartyAdd && record.pendingPartyAdd.channelId === null)console.warn(`[restore] ${guildId}: End continues with an unconfirmed party creation (operation ${record.pendingPartyAdd.operationId}); a channel may be orphaned.`);
    if(record.pendingCreate!=null)console.warn(`[restore] ${guildId}: End continues with an unconfirmed channel creation for slot ${record.pendingCreate}${record.pendingCreateOperation?.reason?` (audit reason "${record.pendingCreateOperation.reason}")`:''}; a channel may be orphaned.`);
    const owned=(record.channels || []).filter((item,index)=>index>0 && item?.created && item.id!==record.channelId);
    if(record.pendingPartyAdd?.channelId && record.pendingPartyAdd.channelId!==record.channelId){
     owned.push({id:record.pendingPartyAdd.channelId,created:true,name:record.pendingPartyAdd.name});
    }
    if(record.endOptions?.mode==='move' && owned.length){
     await janitor.validateDestination(guild,record.endOptions.destinationId,owned.map(item=>item.id));
    }
    for(const item of owned)await janitor.cleanupOwned(guild,item.id,record.endOptions,item);
    this.finished(guildId);
    return;
   }
   if(record.pendingPartyClose){
    const {channelId,destinationId,mode='move'}=record.pendingPartyClose;
    const index=record.channels?.findIndex(c=>c?.id===channelId) ?? -1;
    const item=record.channels?.[index];
    if(index<1 || !item?.created || record.count<2)throw Error('Pending party close ownership could not be verified.');
    const janitor=require('./janitor');
    let closed=false;
    try{
     if(mode==='move')await janitor.validateDestination(guild,destinationId,record.channels.filter(c=>c?.created).map(c=>c.id));
     await janitor.cleanupOwned(guild,channelId,{mode,destinationId},item);
     closed=true;
    }catch(error){
     // SES-7: one participant who cannot be moved (or a vanished destination) must not block the whole
     // session. Restore it with the close still pending; the close is retried in the background.
     console.warn(`[restore] ${guildId}: pending Close Party is retried after restore: ${error.message}`);
    }
    if(this.shuttingDown || this.saved.sessions[guildId]!==record || this.sessions.has(guildId))return;
    if(closed){
     const relaySlots=record.relaySlots || Array.from({length:record.count},(_,i)=>i);
     record={...record,count:record.count-1,channels:record.channels.filter((_,i)=>i!==index),
      relaySlots:relaySlots.filter((_,i)=>i!==index),pendingPartyClose:null};
     this.setRecord(guildId,record);
    }
   }
   const channel=await guild.channels.fetch(record.channelId,{force:true});if(!channel || channel.guild.id!==guildId)throw Error('Restore channel unavailable');
   if(this.shuttingDown || this.saved.sessions[guildId]!==record || this.sessions.has(guildId))return;
   const {preflight}=require('./preflight');
   const config=record.relaySlots?{...this.config,relayTokens:record.relaySlots.map(slot=>this.config.relayTokens[slot]).filter(Boolean)}:this.config;
   await preflight({guild,channel,count:record.count,config,client:this.client});
   if(this.shuttingDown || this.saved.sessions[guildId]!==record || this.sessions.has(guildId))return;
   const reservation=reserveStart(this.sessions,guildId,{restore:record});
   const {Session}=require('./session');
   await completeStart(this.sessions,guildId,reservation,async()=>{
    const session=new Session(guild,channel,record.callerId,record.count);
    session.restoreSpec=record;
    if(record.relaySlots)session.relaySlots=[...record.relaySlots];
    session.additionalCallers=new Set(record.additionalCallers || []);
    session.paused=!!record.paused;
    session.mainCaller.pause(session.paused);
    session.muted=!!record.muted;
    session.pendingPartyClose=record.pendingPartyClose || null;
    session.pendingPartyAdd=record.pendingPartyAdd || null;
    return session;
   });
  }catch(error){this.retryAt.set(guildId,Date.now()+30000);console.error('[restore]',guildId,error.message);}
  finally{this.restoring.delete(guildId);}
 }
 async start(){
  await Promise.all(Object.keys(this.saved.sessions).map(id=>this.restoreOne(id)));
  this.timer=setInterval(()=>{
   this.bridge?.reconcile();
   for(const id of Object.keys(this.saved.sessions))this.restoreOne(id).catch(e=>console.error('[restore]',e.message));
   const ownershipDue=Date.now()>=(this.nextOwnershipCheck||0);
   if(ownershipDue)this.nextOwnershipCheck=Date.now()+60000;
   for(const [guildId,session] of this.sessions){
    if(ownershipDue)try{this.checkOwnedChannels(guildId,session);}catch(error){console.warn('[restore] Ownership check failed:',error.message);}
    if(session.pendingPartyClose && !session.lifecycle){this.retryPendingClose(guildId,session);continue;}
    if(session.pendingPartyRecoveries?.size){
     recoverQueuedParty(this.sessions,guildId).catch(()=>console.warn('[restore] Owned party recovery remains pending.'));
    }else this.retryDegraded(guildId,session);
   }
  },1000);this.timer.unref?.();
 }
 // SES-4: periodic ownership check from the gateway cache (no REST). A managed channel missing from the
 // cache is queued; recoverOwnedParty re-checks with a forced fetch before any replacement is created.
 checkOwnedChannels(guildId,session){
  const cache=session.guild?.channels?.cache;
  if(!cache || session.lifecycle || session.guild.available===false || session.guild.client?.isReady?.()===false)return;
  for(const channel of session.createdChannels || []){
   if(!cache.has(channel.id))queuePartyRecovery(this.sessions,guildId,channel.id);
  }
 }
 // SES-7: background retry of a Close Party that a restore (or an earlier attempt) left pending.
 async retryPendingClose(guildId,session){
  const pending=session.pendingPartyClose;
  if(this.shuttingDown || !pending || session.lifecycle || session.partyOperation || session.degraded ||
     Date.now()<(this.closeRetryAt?.get(session)||0))return;
  (this.closeRetryAt ||= new WeakMap()).set(session,Date.now()+30000);
  try{
   const {closeParty}=require('./lifecycle');
   await closeParty(this.sessions,guildId,session.sessionId,pending.channelId,
    pending.mode==='disconnect'?{mode:'disconnect'}:{mode:'move',destinationId:pending.destinationId});
   this.closeRetryAt.delete(session);
  }catch(error){console.warn(`[restore] ${guildId}: pending Close Party still incomplete: ${error.message}`);}
 }
 async retryDegraded(guildId,session){
  if(this.shuttingDown || session.lifecycle || !session.degraded || session.pendingPartyClose ||
     Date.now()<(this.restartRetryAt.get(session)||0))return;
  this.restartRetryAt.set(session,Date.now()+30000);
  try{
   await restartSession(this.sessions,guildId,session.sessionId);
   this.restartRetryAt.delete(session);
  }catch{
   console.warn('[restore] Existing session transport is still degraded.');
  }
 }
 async shutdown(){
  this.shuttingDown=true;
  clearInterval(this.timer);
  const records=[...this.sessions.values()];
  for(const record of records){
   if(record.lifecycle==='starting' || record.lifecycle==='recovering'){
    record.cancelRequested=true;
    record.session?.cancelStart();
   }
  }
  await Promise.allSettled(records.map(async record=>{
   if(record.done)await record.done;
   const session=record.session || record;
   if(session.partyOperation?.done)await Promise.resolve(session.partyOperation.done).catch(()=>{});
   if(this.sessions.get(session.guild?.id)===session)await session.destroy({preserveChannels:true});
  }));
 }
}
module.exports={Runtime};
