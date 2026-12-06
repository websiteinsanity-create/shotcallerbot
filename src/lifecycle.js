'use strict';

const {randomUUID}=require('node:crypto');
const fault=(message,status=409)=>Object.assign(Error(message),{status});

function idOf(session){
 if(session && !session.sessionId)session.sessionId=randomUUID();
 return session?.sessionId || null;
}

function activeSession(sessions,guildId){
 const session=sessions.get(guildId);
 return session && !session.lifecycle?session:null;
}

function reserveStart(sessions,guildId,{restore}={}){
 if(sessions.has(guildId) || (!restore && sessions.runtime?.saved.sessions[guildId]) || sessions.runtime?.quarantined?.(guildId)){
  throw fault('A Shotcaller session is active or has an unfinished lifecycle operation.');
 }
 let resolve;
 const record={
  lifecycle:restore?'recovering':'starting',
  startAttemptId:restore?null:randomUUID(),
  sessionId:randomUUID(),
  logicalSessionId:restore?.logicalSessionId || randomUUID(),
  restoring:!!restore,
  done:new Promise(r=>{resolve=r;}),
  resolve
 };
 sessions.set(guildId,record);
 return record;
}

async function completeStart(sessions,guildId,record,factory){
 let session;
 try{
  session=await factory();
  record.session=session;
  session.sessionId=record.sessionId;
  session.logicalSessionId=record.logicalSessionId;
  session.operationId ||= record.operationId || record.sessionId;
  if(record.cancelRequested)throw fault('Session start cancelled.');
  session.operation?.event('session.start',{count:session.count,status:record.lifecycle});
  sessions.runtime?.starting(session);
  await session.start();
  if(record.cancelRequested || sessions.get(guildId)!==record)throw fault('Session start cancelled.');
  sessions.runtime?.remember(session);
  sessions.set(guildId,session);
  sessions.runtime?.started(session,{persist:false});
  session.operation?.event('session.active',{count:session.count,status:session.paused?'paused':'active'});
  return session;
 }catch(error){
  session?.operation?.event('session.start.failed',{error,status:'failed'});
  const preserve=record.restoring || session?.pendingCreate!=null || !!session?.pendingPartyAdd || !!sessions.runtime?.shuttingDown;
  try{
   if(session && !preserve)sessions.runtime?.beforeStop(guildId,undefined,null,{skipBridge:true});
   await session?.destroy(preserve?{preserveChannels:true}:undefined);
   if(!preserve)sessions.runtime?.finished(guildId);
   if(sessions.get(guildId)===record || sessions.get(guildId)===session)sessions.delete(guildId);
  }catch(cleanup){
   record.lifecycle='stop-failed';
   record.cleanupError=true;
   console.error('[lifecycle] start cleanup failed:',cleanup.message);
  }
  throw error;
 }finally{
  record.resolve();
 }
}

function cancelStart(sessions,guildId,attemptId){
 const record=sessions.get(guildId);
 if(!record || record.restoring || !attemptId || record.startAttemptId!==attemptId ||
    !['starting','cancelling-start'].includes(record.lifecycle)){
  throw fault('This Start attempt is no longer cancellable.');
 }
 record.cancelRequested=true;
 record.lifecycle='cancelling-start';
 record.session?.cancelStart?.();
 return{ok:true,sessionState:'stopping',sessionId:record.sessionId};
}

function sameEndOptions(a,b){
 return (a?.mode || null)===(b?.mode || null) && (a?.mode!=='move' || a.destinationId===b?.destinationId);
}

function stopSession(sessions,guildId,expectedId,bridgeChoice,endOptions){
 const current=sessions.get(guildId);
 if(!current)return{ok:true,sessionState:'inactive',sessionId:null};
 const id=idOf(current);
 if(expectedId && expectedId!==id)throw fault('This session has changed. Refresh before stopping it.');
 if(current.lifecycle==='stopping'){
  // SES-6: an explicit, different choice cannot be honoured while cleanup is running. Report it instead of
  // answering success with the previous options.
  if(endOptions && !sameEndOptions(endOptions,current.endOptions))throw fault('End is already running with different options. Retry after it completes or fails.');
  return{ok:true,sessionState:'stopping',sessionId:id};
 }
 if(current.lifecycle && current.lifecycle!=='stop-failed' || current.partyOperation){
  throw fault('A session operation is in progress. End is available after the session settles.');
 }
 const session=current.lifecycle==='stop-failed'?current.session:current;
 if(!session)throw fault('The session cannot be stopped until cleanup can be reconciled.');
 // SES-6: explicitly supplied options replace the ones of a failed attempt; a retry without options reuses them.
 const options=endOptions ?? current.endOptions ?? null;
 // SES-1/SES-2: an ambiguous creation never locks End. Channels with an unknown ID cannot be cleaned up;
 // they are logged as orphan candidates with the audit reason recorded at creation.
 for(const item of session.orphanCandidates?.() || []){
  session.operation?.event('session.stop.orphan-candidate',{status:'unconfirmed',...item});
  console.warn(`[lifecycle] End proceeds with an unconfirmed ${item.kind}; a channel may be orphaned. Audit reason: "${item.reason || 'not recorded'}".`);
 }
 if(options?.mode==='move' && (!options.destinationId ||
  session.createdChannels?.some(channel=>channel.id===options.destinationId))){
  throw fault('Choose a destination outside this session’s managed parties.',400);
 }
 sessions.runtime?.beforeStop(guildId,bridgeChoice,options,{skipBridge:current.lifecycle==='stop-failed'});
 const record={lifecycle:'stopping',sessionId:id,logicalSessionId:session.logicalSessionId,operationId:session.operationId,session,endOptions:options};
 session.operation?.event('session.stop',{status:'stopping'});
 sessions.set(guildId,record);
 sessions.runtime?.stopped();
 // Start transport shutdown before waiting for any message edits or resource cleanup.
 let cleanup;
 try{cleanup=session.destroy(options?{endOptions:options}:undefined);}
 catch(error){cleanup=Promise.reject(error);}
 record.done=Promise.resolve(cleanup).then(()=>{
  sessions.runtime?.finished(guildId);
  session.operation?.event('session.stopped',{status:'inactive'});
  if(sessions.get(guildId)===record)sessions.delete(guildId);
 }).catch(error=>{
  session.operation?.event('session.stop.failed',{status:'stop-failed',error});
  record.lifecycle='stop-failed';
  record.cleanupError=true;
  console.error('[lifecycle] stop cleanup failed:',error.message);
 });
 Promise.resolve().then(()=>session.panelMessage?.edit({content:'Shotcaller stopped.',embeds:[],components:[]})).catch(()=>{});
 return{ok:true,sessionState:'stopping',sessionId:id,logicalSessionId:session.logicalSessionId};
}

async function withSessionOperation(sessions,guildId,expectedId,lifecycle,operation){
 const session=activeSession(sessions,guildId);
 if(!session)throw fault('There is no active session or a session operation is already in progress.');
 if(session.partyOperation)throw fault('A party operation is in progress.');
 const id=idOf(session);
 if(expectedId!==id)throw fault('This session has changed. Refresh and try again.');
 const record={lifecycle,sessionId:id,logicalSessionId:session.logicalSessionId,session};
 let finish;
 record.done=new Promise(resolve=>{finish=resolve;});
 sessions.set(guildId,record);
 try{
  await operation(session);
  return{ok:true,sessionId:id,logicalSessionId:session.logicalSessionId,sessionState:session.paused?'paused':'active'};
 }finally{
  try{
   if(sessions.get(guildId)===record){
    sessions.set(guildId,session);
    sessions.runtime?.stopped();
   }
  }finally{finish();}
 }
}

function restartSession(sessions,guildId,expectedId){
 return withSessionOperation(sessions,guildId,expectedId,'restarting',session=>{
  if(session.pendingPartyClose || session.pendingPartyAdd || session.pendingCreate!=null)throw fault('Complete the pending party operation before restarting.');
  return session.restart();
 });
}

async function endSession(sessions,guildId,expectedId,bridgeChoice,endOptions){
 const current=sessions.get(guildId);
 if(!endOptions || current?.lifecycle==='stopping' || current?.lifecycle==='stop-failed' || !current){
  return stopSession(sessions,guildId,expectedId,bridgeChoice,endOptions);
 }
 const id=idOf(current);
 // SES-8: reject a missing Bridge choice before the session leaves the active slot for validation.
 if(!current.lifecycle)sessions.runtime?.requireBridgeChoice?.(guildId,bridgeChoice);
 await withSessionOperation(sessions,guildId,expectedId || id,'validating-end',
  session=>session.validateEndOptions(endOptions));
 return stopSession(sessions,guildId,id,bridgeChoice,endOptions);
}

async function withPartyOperation(sessions,guildId,expectedId,kind,operation){
 const session=activeSession(sessions,guildId);
 if(!session || session.partyOperation || (!['recovering-party','resolving-create'].includes(kind) && (session.degraded || session.startCancelled))){
  throw fault('The session is unavailable or another party operation is in progress.');
 }
 const id=idOf(session);
 if(expectedId!==id)throw fault('This session has changed. Refresh and try again.');
 let finish;
 const record={kind,done:new Promise(resolve=>{finish=resolve;})};
 session.partyOperation=record;
 try{
  const party=await operation(session);
  return{ok:true,sessionId:id,logicalSessionId:session.logicalSessionId,sessionState:session.paused?'paused':'active',party};
 }finally{
  session.partyOperation=null;
  finish();
 }
}

function createParty(sessions,guildId,expectedId){
 return withPartyOperation(sessions,guildId,expectedId,'adding-party',session=>session.addParty());
}

function reconcilePartyAdd(sessions,guildId,expectedId,channelId){
 return withPartyOperation(sessions,guildId,expectedId,'adding-party',session=>session.reconcilePartyAdd(channelId));
}

function resolvePendingPartyAdd(sessions,guildId,expectedId,options){
 return withPartyOperation(sessions,guildId,expectedId,'adding-party',session=>session.resolvePendingPartyAdd(options));
}

function resolvePendingCreate(sessions,guildId,expectedId,options){
 return withPartyOperation(sessions,guildId,expectedId,'resolving-create',session=>session.resolvePendingCreate(options));
}

function closeParty(sessions,guildId,expectedId,channelId,options){
 return withPartyOperation(sessions,guildId,expectedId,'closing-party',async session=>{
  const party=await session.closeParty(channelId,options);
  sessions.runtime?.remember(session);
  return party;
 });
}

// Session controls 2026-12-03: explicit distribution of staged players. Runs as a party operation, so it never
// overlaps Add, Close, Restart, End or Pause, and it is bound to the session the operator saw (expectedId).
function distributePlayers(sessions,guildId,expectedId,plan){
 return withPartyOperation(sessions,guildId,expectedId,'distributing',session=>session.distributePlayers(plan));
}

function queuePartyRecovery(sessions,guildId,channelId){
 const current=sessions.get(guildId);
 // SES-4: a delete event during Restart, End validation, restore or start must not be lost.
 const session=['restarting','validating-end','recovering','starting'].includes(current?.lifecycle)?current.session:activeSession(sessions,guildId);
 return !!session?.queuePartyRecovery?.(channelId);
}

async function recoverQueuedParty(sessions,guildId){
 const session=activeSession(sessions,guildId);
 if(!session || sessions.runtime?.shuttingDown || session.partyOperation ||
    session.pendingPartyAdd || session.pendingPartyClose)return null;
 const job=[...session.pendingPartyRecoveries?.values() || []].find(item=>!(item.retryAt>Date.now()) &&
  (session.pendingCreate==null || (item.reattach && session.pendingCreate===session.relaySlots.indexOf(item.slot))));
 if(!job)return null;
 return withPartyOperation(sessions,guildId,idOf(session),'recovering-party',async current=>{
  try{
   const party=await current.recoverOwnedParty(job);
   current.pendingPartyRecoveries.delete(job.slot);
   return party;
  }catch(error){
   job.retryAt=Date.now()+30000;
   throw error;
  }
 });
}

module.exports={sameEndOptions,idOf,activeSession,reserveStart,completeStart,cancelStart,stopSession,endSession,restartSession,
 createParty,reconcilePartyAdd,resolvePendingPartyAdd,resolvePendingCreate,closeParty,distributePlayers,queuePartyRecovery,recoverQueuedParty};
