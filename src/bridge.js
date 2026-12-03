'use strict';
const {randomUUID}=require('node:crypto');
const fail=(message,status=409)=>Object.assign(Error(message),{status});
const DEFAULT_PERMISSIONS=Object.freeze({
 mainShotcaller:false,
 sharedSpeakingControl:false,
 callerSuppression:false,
 sharedMusicControl:false,
 pttPriority:true,
 endBridge:true
});
const permissionKeys=Object.keys(DEFAULT_PERMISSIONS);
const userIdPattern=/^\d{15,25}$/;

function delegation(saved){
 const permissions={...DEFAULT_PERMISSIONS,mainShotcaller:saved.allowAllianceManage===true};
 for(const key of permissionKeys)if(typeof saved.permissions?.[key]==='boolean')permissions[key]=saved.permissions[key];
 return permissions;
}

function permissionAuditOf(saved,insanityGuildId){
 if(!Array.isArray(saved))return [];
 return saved.filter(entry=>entry?.actor===insanityGuildId && ['settings','restore-defaults'].includes(entry.action) &&
  typeof entry.at==='string' && Number.isFinite(Date.parse(entry.at)) &&
  entry.changed && !Array.isArray(entry.changed) && typeof entry.changed==='object' &&
  Object.entries(entry.changed).every(([key,value])=>permissionKeys.includes(key) && typeof value==='boolean'))
  .slice(0,30).map(({at,actor,action,changed})=>({at,actor,action,changed:{...changed}}));
}

const snowflakeKey=value=>typeof value==='string' && userIdPattern.test(value);
function validHold(hold){
 return !!hold && typeof hold==='object' && !Array.isArray(hold) && typeof hold.paused==='boolean' && typeof hold.swipe==='boolean' &&
  hold.mainEnabled && typeof hold.mainEnabled==='object' && Object.entries(hold.mainEnabled).every(([k,v])=>snowflakeKey(k) && typeof v==='boolean') &&
  Array.isArray(hold.suppressed) && hold.suppressed.length<=100 && hold.suppressed.every(item=>snowflakeKey(item?.guildId) && snowflakeKey(item?.userId));
}

// Policy and lifecycle only. AudioRouter owns decoding; all sources share one output mixer per target.
class AllianceBridge {
 constructor({sessions,insanityGuildId,allianceGuildId,save=()=>{},saved={}}){
  this.sessions=sessions;this.guilds=[insanityGuildId,allianceGuildId];this.save=save;
  this.originalMains={...saved.originalMains};this.id=saved.id || randomUUID();this.desired=!!saved.desired;this.paused=this.desired && saved.paused===true;this.state='off';this.everActive=false;
  this.mainEnabled={...this.defaultMains(),...saved.mainEnabled};
  this.permissions=delegation(saved);this.permissionAudit=permissionAuditOf(saved.permissionAudit,insanityGuildId);
  if(!this.permissions.mainShotcaller)this.mainEnabled[allianceGuildId]=false;
  this.bufferMs=saved.bufferMs ?? 40;
  this.swipe=false;this.suppressed=new Map();
  // SEC-2: restrictions imposed by Insanity survive an Alliance End followed by an Alliance Start.
  this.pausedBy=this.paused?(saved.pausedBy || insanityGuildId):null;
  this.insanityHold=validHold(saved.insanityHold)?structuredClone(saved.insanityHold):null;
  this.restoreSwipe=false;
  this.mixers=new Map();this.attached=new Set();this.events=[];this.lastRoutingReady=false;this.readyPair=null;
 }
 // Caller presence is a routing concern, not proof of transport failure.
 defaultMains(){return {[this.guilds[0]]:true,[this.guilds[1]]:false};}
 health(id){const s=this.session(id);if(!s)return {present:false,ready:false,failure:false,recovering:false};
  const gateway=s.guild.client.isReady?.()!==false;
  const relays=s.relays || [],readyRelays=relays.filter(r=>r.connection?.state.status==='ready' && r.client.isReady?.()!==false).length;
  const expected=s.count || s.channels?.length || relays.length;
  const caller=s.mainCaller.snapshot(),needsFollow=!!caller.channelId && !s.channels?.some(c=>c.id===caller.channelId);
  const followReady=!needsFollow || !!s.followTarget && s.main?.state.status==='ready';
  const failure=!!(needsFollow && (s.followError || s.main && ['disconnected','destroyed'].includes(s.main.state.status))) || !gateway || relays.some(r=>r.disconnectedSince || r.recovering || r.recoveryFailed || r.connection && ['disconnected','destroyed'].includes(r.connection.state.status) || r.client.isReady?.()===false);
  const recovering=relays.some(r=>r.gatewayReconnecting===true ||
   r.recovering===true && r.connection?.state.status!=='ready'
  ) || (needsFollow && s.followPending===true && !!s.followError);
  return {present:true,paused:!!s.paused,ready:!!s.audio && !s.paused && gateway && expected>0 && readyRelays===expected && followReady,failure,recovering};
 }
 get active(){return this.state==='active';}
 // A targeted relay recovery does not silence the remaining healthy paths.
 get routingReady(){
  if(!this.desired || this.paused)return false;
  const sessions=this.guilds.map(id=>this.session(id));
  if(!sessions.every(s=>s?.audio && !s.paused && s.guild.client.isReady?.()!==false &&
   s.relays.some(r=>r.connection?.state.status==='ready' && r.client.isReady?.()!==false)))return false;
  // Both sessions must qualify together at startup. Once attached, a targeted relay fault keeps healthy paths.
  return sessions.every((s,i)=>this.readyPair?.[i]===s) || this.guilds.every(id=>this.health(id).ready);
 }
 belongs(id){return this.guilds.includes(id);}
 // SES-8: validating End options leaves transport and routing untouched, so the session stays attached.
 session(id){let s=this.sessions.get(id);if(s?.lifecycle==='validating-end')s=s.session;return s && !s.lifecycle && !s.startCancelled?s:null;}
 get allowAllianceManage(){return this.permissions.mainShotcaller;}
 allowed(guildId,permission){return guildId===this.guilds[0] || guildId===this.guilds[1] && this.permissions[permission]===true;}
 requirePermission(guildId,permission){if(!this.allowed(guildId,permission))throw fail('Alliance permission is not enabled for this action.',403);}
 canUsePriority(guildId){
  return this.belongs(guildId) && (!this.desired || this.paused || this.allowed(guildId,'pttPriority'));
 }
 canControlSharedMusic(guildId){return this.allowed(guildId,'sharedMusicControl');}
 persist(){this.save({id:this.id,desired:this.desired,paused:this.paused,mainEnabled:this.mainEnabled,allowAllianceManage:this.allowAllianceManage,
  permissions:this.permissions,permissionAudit:this.permissionAudit,bufferMs:this.bufferMs,originalMains:this.originalMains,
  ...(this.paused && this.pausedBy?{pausedBy:this.pausedBy}:{}),...(this.insanityHold?{insanityHold:this.insanityHold}:{})});}
 event(type,actor){this.events.unshift({at:new Date().toISOString(),type,actor});this.events=this.events.slice(0,30);}
 resetAudio(){
  const local = new Map();
  for(const session of this.attached)session.music?.stopShared?.('bridge-routing-reset');
  for(const session of this.attached){
   const active = session.music?.active;
   const clip = session.music?.ducking && active?.trigger === 'manual' ? active.mixer : null;
   const targets = [...session.relays, session.followTarget].filter(Boolean);
   for (const target of targets) {
    if (clip?.optional && (session.audio?.mixers?.get(target) === clip || this.mixers.get(target) === clip)) {
     local.set(target, { session, clip });
    }
   }
   session.audio?.stop({ preserveMusic: !!clip });
   for(const relay of session.relays)if(!local.has(relay))relay.voicePlayer?.stop(true);
   if(!local.has(session.followTarget))session.followPlayer?.stop(true);
  }
  for(const [target,mixer] of this.mixers)if(!local.has(target))mixer.stop();
  this.mixers.clear();
  for(const [target,{session,clip}] of local) {
   if(this.routingReady)this.mixers.set(target,clip);
   else session.audio?.mixers.set(target,clip);
  }
 }
 reconcile(){
  for(const s of this.attached)if(this.session(s.guild.id)!==s){
   s.audio?.stop();if(s.bridge===this)s.bridge=null;this.attached.delete(s);
   this.readyPair=null;
   for(const [key,entry] of this.suppressed)if(entry.guildId===s.guild.id)this.suppressed.delete(key);
  }
  for(const id of this.guilds){const s=this.session(id);if(this.desired && s && s.bridge!==this){s.audio?.stop({preserveMusic:!!s.music?.ducking && s.music.active?.trigger==='manual'});if(!(id in this.originalMains)){this.originalMains[id]=[...s.dedicated];this.persist();}s.bridge=this;this.attached.add(s);}}
  const health=this.guilds.map(id=>this.health(id));
  const ready=health.every(h=>h.ready);
  if(this.desired && ready)this.readyPair=this.guilds.map(id=>this.session(id));
  const alliance=this.session(this.guilds[1]);
  if(!this.canUsePriority(this.guilds[1]) &&
   (alliance?.priorityHeld?.size || alliance?.calloutOpen?.size))alliance?.clearSpeechWindows?.();
  const failed=health.some(h=>h.failure);
  const recovering=health.some(h=>h.recovering);
  const infrastructureState=ready?'active':health.some(h=>!h.present || h.paused)?'waiting':recovering?'reconnecting':failed?'error':'connecting';
  this.infrastructureState=infrastructureState;
  const next=!this.desired?'off':this.paused?'paused':infrastructureState;
  const routing=this.routingReady;if(routing!==this.lastRoutingReady){this.resetAudio();this.lastRoutingReady=routing;}
  if(next!==this.state){this.state=next;if(next!=='active' && next!=='paused')this.swipe=false;else if(next==='active')this.everActive=true;this.event(next);}
  if(this.restoreSwipe && this.desired && infrastructureState==='active'){this.restoreSwipe=false;if(!this.swipe){this.swipe=true;this.resetAudio();}}
  if(this.paused && infrastructureState!=='active')this.swipe=false;
  if(!this.desired){for(const s of this.attached){if(s.bridge===this)s.bridge=null;s.resumeSpeaking?.();}this.attached.clear();this.readyPair=null;}
  for(const s of this.attached){s.audio?.refreshTargets();s.resumeSpeaking?.();}
 }
 start(actor){
  if(!this.desired){
   this.id=randomUUID();this.mainEnabled=this.defaultMains();this.everActive=false;this.originalMains={};this.paused=false;this.pausedBy=null;
   const hold=this.insanityHold;
   if(actor===this.guilds[0])this.insanityHold=null;
   else if(hold){
    // SEC-2: re-apply what Insanity had imposed before the Alliance ended the bridge.
    this.paused=hold.paused;this.pausedBy=hold.paused?this.guilds[0]:null;
    this.mainEnabled={...this.mainEnabled,...hold.mainEnabled};
    if(!this.permissions.mainShotcaller)this.mainEnabled[this.guilds[1]]=false;
    for(const {guildId,userId} of hold.suppressed)this.suppressed.set(guildId+':'+userId,{actor:this.guilds[0],guildId});
    this.restoreSwipe=hold.swipe;
    this.insanityHold=null;
   }
  }
  this.desired=true;this.persist();this.event('start',actor);this.reconcile();
 }
 setPaused(value,actor){
  this.requirePermission(actor,'sharedSpeakingControl');
  if(!this.desired)throw fail('Start the bridge first.');
  if(this.paused===value){this.reconcile();return;}
  // Discard all pre-transition source and output queues synchronously. Sessions and connections stay intact.
  this.paused=value;this.pausedBy=value?actor:null;this.resetAudio();this.persist();this.event(value?'pause':'resume',actor);this.reconcile();
 }
 restart(actor){
  this.requirePermission(actor,'sharedSpeakingControl');
  if(!this.desired)throw fail('Start the bridge first.');
  // Restart only bridge audio routing: never tear down relays, reset mains or end/start sessions.
  this.resetAudio();this.event('restart',actor);this.reconcile();
 }
 end(actor){this.requirePermission(actor,'endBridge');
  // SEC-2: an Alliance End keeps Insanity's restrictions for the next Alliance Start; an Insanity End clears them.
  if(actor===this.guilds[0])this.insanityHold=null;
  else if(this.desired){
   this.insanityHold={paused:this.paused && this.pausedBy!==this.guilds[1],swipe:this.swipe || this.restoreSwipe,
    mainEnabled:{[this.guilds[0]]:!!this.mainEnabled[this.guilds[0]],[this.guilds[1]]:!!this.mainEnabled[this.guilds[1]]},
    suppressed:[...this.suppressed].filter(([,entry])=>entry.actor===this.guilds[0]).slice(0,100)
     .map(([key,entry])=>({guildId:entry.guildId,userId:key.slice(entry.guildId.length+1)}))};
  }
  this.desired=false;this.paused=false;this.pausedBy=null;this.restoreSwipe=false;this.persist();this.resetAudio();
  this.swipe=false;this.suppressed.clear();
  for(const id of this.guilds){const s=this.session(id);if(s && this.originalMains[id] && s.setDedicated){s.setDedicated(this.originalMains[id]);}}
  this.event('end',actor);this.reconcile();}

 updateSettings(actor,action,body){
  const updates=action==='restore-defaults'?{...DEFAULT_PERMISSIONS}:{...(body.permissions || {})};
  if(action==='restore-defaults' && body.permissions!==undefined)throw fail('Restore defaults does not accept permission overrides.',400);
  if(action==='settings' && body.permissions!==undefined &&
   (!body.permissions || typeof body.permissions!=='object' || Array.isArray(body.permissions)))throw fail('Supply a permissions object.',400);
  if(body.allowAllianceManage!==undefined){
   if(action==='restore-defaults' || typeof body.allowAllianceManage!=='boolean' ||
    (updates.mainShotcaller!==undefined && updates.mainShotcaller!==body.allowAllianceManage))throw fail('Conflicting or invalid main permissions.',400);
   updates.mainShotcaller=body.allowAllianceManage;
  }
  if(Object.entries(updates).some(([key,value])=>!permissionKeys.includes(key) || typeof value!=='boolean'))throw fail('Unknown or invalid Alliance permission.',400);
  if(body.bufferMs!==undefined && (action==='restore-defaults' || ![20,40,60,80,100].includes(body.bufferMs)))throw fail('Buffer must be 20, 40, 60, 80 or 100 ms.',400);
  const changed=Object.fromEntries(Object.entries(updates).filter(([key,value])=>this.permissions[key]!==value));
  const previous={permissions:this.permissions,mainEnabled:this.mainEnabled,permissionAudit:this.permissionAudit,bufferMs:this.bufferMs};
  this.permissions={...this.permissions,...updates};
  if(!this.permissions.mainShotcaller)this.mainEnabled={...this.mainEnabled,[this.guilds[1]]:false};
  if(Object.keys(changed).length || action==='restore-defaults'){
   this.permissionAudit=[{at:new Date().toISOString(),actor,action,changed},...this.permissionAudit].slice(0,30);
  }
  if(body.bufferMs!==undefined)this.bufferMs=body.bufferMs;
  try{this.persist();}catch(error){Object.assign(this,previous);throw error;}
  const alliance=this.session(this.guilds[1]);
  if(changed.pttPriority===false)alliance?.clearSpeechWindows?.();
  if(changed.callerSuppression===false){
   for(const [key,entry] of this.suppressed)if(entry.actor===this.guilds[1])this.suppressed.delete(key);
  }
  if(changed.sharedMusicControl===false)alliance?.music?.stopShared?.('bridge-permission-revoked');
  // Drop queued speech when route ownership changes. Relay accounts and voice connections stay intact.
  if(changed.pttPriority===false || changed.mainShotcaller===false || previous.bufferMs!==this.bufferMs)this.resetAudio();
  this.event(action,actor);
 }

 isSuppressed(guildId,userId){
  if(!this.desired || this.paused || !this.lastRoutingReady)return false;
  return this.suppressed.has(guildId+':'+userId) ||
   this.swipe && guildId===this.guilds[1] && this.session(guildId)?.dedicated.has(userId);
 }

 suppressCaller(actor,{guildId,userId,enabled}){
  this.requirePermission(actor,'callerSuppression');
  if(!this.active)throw fail('Caller suppression needs an active bridge.');
  if(!this.belongs(guildId) || (actor!==this.guilds[0] && actor!==guildId))throw fail('Caller suppression is restricted to the authorized guild.',403);
  if(typeof userId!=='string' || !userIdPattern.test(userId) || typeof enabled!=='boolean')throw fail('Supply a caller ID and a boolean enabled value.',400);
  const session=this.session(guildId),key=guildId+':'+userId;
  const previous=this.suppressed.get(key);
  if(actor!==this.guilds[0] && previous?.actor===this.guilds[0])throw fail('This caller is controlled by Insanity.',403);
  if(enabled){
   if(!session?.canCallout?.(userId))throw fail('The selected user is not an active caller.',400);
   this.suppressed.set(key,{actor,guildId});
  }else this.suppressed.delete(key);
  // AUD-5: cut only the suppressed caller's streams; every other speaker of both guilds keeps talking.
  if(enabled)session?.audio?.stopUser?.(userId);
  this.event('suppress-caller',actor);
 }
 configure(actorGuild,action,body={},admin=false){
  if(!this.belongs(actorGuild))throw fail('Guild is not part of this bridge.',403);
  const own=actorGuild===this.guilds[0];
  if(action==='start')this.start(actorGuild);
  else if(action==='end')this.end(actorGuild);
  else if(action==='pause')this.setPaused(true,actorGuild);
  else if(action==='resume')this.setPaused(false,actorGuild);
  else if(action==='restart')this.restart(actorGuild);
  else if(action==='mains'){
   if(!own)this.requirePermission(actorGuild,'mainShotcaller');
   if(!this.desired)throw fail('Start the bridge first.');
   if(!body.mainEnabled || this.guilds.some(id=>typeof body.mainEnabled[id]!=='boolean') || Object.keys(body.mainEnabled).some(id=>!this.belongs(id)))throw fail('Supply a boolean for each bridge main.',400);
   if(!own && body.mainEnabled[this.guilds[0]]!==this.mainEnabled[this.guilds[0]])throw fail('Changing the Insanity bridge main is restricted to Insanity.',403);
   if(body.mainEnabled[this.guilds[1]] && !this.permissions.mainShotcaller)throw fail('Alliance main authority is not enabled.',403);
   this.mainEnabled={...body.mainEnabled};this.persist();this.resetAudio();this.event('mains',actorGuild);
  }else if(action==='swipe'){
   if(!own)throw fail('Swipe is restricted to Insanity.',403);
   if(!this.active || typeof body.enabled!=='boolean')throw fail('Swipe needs an active bridge and a boolean enabled value.');
   this.swipe=body.enabled;this.restoreSwipe=false;this.resetAudio();this.event('swipe',actorGuild);
  }else if(action==='suppress-caller')this.suppressCaller(actorGuild,body);
  else if(action==='settings' || action==='restore-defaults'){
   if(!own || !admin)throw fail('Insanity administrator required.',403);
   this.updateSettings(actorGuild,action,body);
  }else throw fail('Unknown bridge action.',400);
  this.reconcile();return this.snapshot(actorGuild,admin);
 }
 // Local conversations are still native Discord audio. Never ingest any bot identity as an original source.
 botSource(user){for(const s of this.attached){if(s.guild.client.user?.id===user || s.relays.some(r=>r.client.user?.id===user) || s.guild.members.cache.get(user)?.user?.bot)return true;}return false;}
 targets(sourceSession,sourceId,additional,user){
  if(!this.routingReady)return [];
  if(this.botSource(user))return [];
  if(this.isSuppressed(sourceSession.guild.id,user) || additional && !this.canUsePriority(sourceSession.guild.id))return [];
  const all=[];
  for(const id of this.guilds){const s=this.session(id);if(!s || s.paused || s.muted)continue;
   for(let i=0;i<s.relays.length;i++){const r=s.relays[i];if(r.connection?.state.status==='ready' && r.client.isReady?.()!==false && !(s===sourceSession && s.channels[i]?.id===sourceId))all.push({target:r,session:s,channel:s.channels[i]?.id});}
   if(s.followTarget && s.main?.state.status==='ready' && !(s===sourceSession && s.mainChannelId===sourceId))all.push({target:s.followTarget,session:s,channel:s.mainChannelId});
  }
  if(additional){const configured=this.guilds.some(id=>this.mainEnabled[id] && this.session(id)?.mainCaller.id);
   const mains=this.guilds.flatMap(id=>{const s=this.session(id),m=s?.mainCaller.snapshot();return this.mainEnabled[id] && s?.mainCaller.id && m?.available?[{guild:id,channel:m.channelId}]:[];});
   if(configured)return all.filter(t=>mains.some(m=>m.guild===t.session.guild.id && m.channel===t.channel)).map(t=>t.target);
  }
  return all.map(t=>t.target);
 }
 callersFor(guildId,session){
  if(!session)return [];
  const streams=[...(session.audio?.streams?.values() || [])];
  const callerIds=new Set([
   ...(session.dedicated || []),...(session.additionalCallers || []),...(session.priorityHeld?.keys() || []),
   ...streams.map(stream=>stream.userId)
  ]);
  return [...callerIds].map(userId=>{
   const main=session.dedicated?.has(userId) || false;
   const suppressed=!!this.isSuppressed(guildId,userId);
   const priorityAllowed=this.canUsePriority(guildId) && (session.canCallout?.(userId) ?? true);
   return {
    userId,displayName:session.guild.members.cache.get(userId)?.displayName || null,main,
    bridgeMain:main && !!this.mainEnabled[guildId],suppressed,priorityAllowed,
    speaking:!suppressed && streams.some(stream=>stream.userId===userId && stream.receivedAudio && stream.mixers.length>0),
    pttActive:!suppressed && priorityAllowed && !session.paused && !session.muted && session.priorityHeld?.get(userId)===true
   };
  });
 }
 snapshot(guildId,admin=false){
  const sharedControl=this.allowed(guildId,'sharedSpeakingControl');
  return {
   id:this.id,active:this.active,routingReady:this.routingReady,desired:this.desired,state:this.state,paused:this.paused,
   infrastructureState:this.infrastructureState,canPause:sharedControl,canRestart:this.desired && sharedControl,
   canEnd:this.allowed(guildId,'endBridge'),canControlSharedMusic:this.canControlSharedMusic(guildId),
   canSuppressCallers:this.allowed(guildId,'callerSuppression'),canUsePriority:this.canUsePriority(guildId),
   canEditPermissions:admin && guildId===this.guilds[0],
   partnerGuildId:this.guilds.find(id=>id!==guildId),mainEnabled:{...this.mainEnabled},swipe:this.swipe,
   canManageMains:this.allowed(guildId,'mainShotcaller'),canSwipe:guildId===this.guilds[0],
   permissions:{...this.permissions},events:this.events.slice(0,10),
   sessions:this.guilds.map(id=>{
    const s=this.session(id),health=this.health(id);
    return {
     guildId:id,ready:health.ready,transportFailure:health.failure,paused:!!s?.paused,callerId:s?.mainCaller.id || null,
     callerName:s?.guild.members.cache.get(s?.mainCaller.id)?.displayName || null,mainAvailable:!!s?.mainCaller.snapshot().available,
     callers:this.callersFor(id,s),relays:s?.relays.length || 0,
     readyRelays:s?.relays.filter(r=>r.connection?.state.status==='ready' && r.client.isReady?.()!==false).length || 0,
     relayHealth:s?.relays.map((r,i)=>({relay:i+1,channelId:s.channels[i]?.id,voiceState:r.connection?.state.status || 'disconnected',
      gatewayReady:r.client.isReady?.()!==false,reconnecting:!!(r.recovering || r.gatewayReconnecting),rejoinAttempts:r.rejoins || 0})) || [],
     warnings:s?.relays.flatMap((r,i)=>(r.recovering || r.gatewayReconnecting) && r.disconnectedSince &&
      Date.now()-r.disconnectedSince>=30000?[{relay:i+1,channelId:s.channels[i]?.id,since:r.disconnectedSince}]:[]) || []
    };
   }),
   ...(admin && guildId===this.guilds[0]?{
    audio:{bufferMs:this.bufferMs,endToEndLatencyMs:null,mixers:[...this.mixers.values()].map(m=>({...m.stats}))},
    allowAllianceManage:this.allowAllianceManage,permissionAudit:permissionAuditOf(this.permissionAudit,this.guilds[0])
   }:{})
  };
 }
}
module.exports={AllianceBridge,DEFAULT_PERMISSIONS,validHold};
