'use strict';
const {EndBehaviorType}=require('@discordjs/voice');
const {OpusEncoder}=require('@discordjs/opus');
const {VoiceMixer}=require('./mixer');

function currentVoiceChannel(session,userId){
 const gateway=session.guild?.voiceStates?.cache?.get(userId);
 if(gateway)return gateway.channelId ?? null;
 return session.guild?.members?.cache?.get(userId)?.voice?.channelId;
}

function prioritySourceIsCurrent(session,userId,source){
 if(!source || session.guild?.available===false || session.guild?.client?.isReady?.()===false)return false;
 const relayIndex=session.relays.indexOf(source);
 const relay=relayIndex>=0?source:null;
 const connection=relay?.connection || (session.main===source?source:null);
 if(!connection || connection.state.status!=='ready' || relay?.client?.isReady?.()===false || relay?.gatewayReconnecting)return false;
 const channelId=relay?session.channels[relayIndex]?.id:session.mainChannelId;
 return !!channelId && currentVoiceChannel(session,userId)===channelId;
}

class AudioRouter {
 constructor(session){this.s=session;this.streams=new Map();this.mixers=new Map();this.stats={started:0,packets:0,lastRoute:null,recentRoutes:[]};}
 authorised(userId,additional){
  if(this.s.bridge?.isSuppressed?.(this.s.guild.id,userId) ||
   additional && this.s.bridge?.canUsePriority?.(this.s.guild.id)===false)return false;
  const callout=this.s.additionalCallActive(userId);
  return additional?callout:this.s.dedicated.has(userId) && !callout;
 }
 mixer(target){
  const bridged=!!this.s.bridge?.routingReady;
  if(bridged){this.mixers=this.s.bridge.mixers;}
  const bufferMs=bridged?this.s.bridge.bufferMs:0;
  if(!this.mixers.has(target))this.mixers.set(target,new VoiceMixer({bufferMs,encoder:new OpusEncoder(48000,2),play:stream=>target.playOpus(stream)}));
  const mixer=this.mixers.get(target);
  mixer.setBufferMs?.(bufferMs); // AUD-4: a retained bridge mixer must not add latency to local speech (and vice versa)
  return mixer;
 }
 route(userId,sourceIndex,receiver,additional){
 if(this.s.muted || this.s.paused || !receiver || !userId || this.s.guild?.members?.cache.get(userId)?.user?.bot || this.s.relays.some(r=>r.client?.user?.id===userId) || this.s.guild?.client?.user?.id===userId)return;
 const source=sourceIndex<0?this.s.main:this.s.relays[sourceIndex]?.connection;
 if(!source || source.state.status!=='ready' || source.receiver!==receiver || (sourceIndex>=0 && this.s.relays[sourceIndex]?.client?.isReady?.()===false))return;
 if(!this.authorised(userId,additional))return;
 const sourceId=sourceIndex<0?this.s.mainChannelId:this.s.channels[sourceIndex]?.id;
 const currentChannel=currentVoiceChannel(this.s,userId);
 if(currentChannel!==undefined && currentChannel!==sourceId)return;
 const key=(this.s.bridge?.routingReady?this.s.guild.id+':':'')+(additional?'extra:':'main:')+userId;if(this.streams.get(key)?.receiver===receiver)return;
 if(this.streams.has(key))this.stopKey(key);
 const targets=this.targets(sourceId,additional,userId);
 if(!targets.length)return;
 let stream=receiver.subscribe(userId,{end:{behavior:EndBehaviorType.AfterSilence,duration:this.s.config.whisperSilenceMs}});
 if(stream.destroyed){receiver.subscriptions?.delete(userId);stream=receiver.subscribe(userId,{end:{behavior:EndBehaviorType.AfterSilence,duration:this.s.config.whisperSilenceMs}});}
 const decoder=new OpusEncoder(48000,2),mixers=targets.map(t=>this.mixer(t));let ended=false;
 const sourceStream={stream,mixers,receiver,sourceId,additional,userId,receivedAudio:false};
 this.streams.set(key,sourceStream);mixers.forEach(m=>m.add(key));this.stats.started++;this.stats.lastRoute={at:Date.now(),kind:additional?'callout':'main',sourceChannelId:sourceId,sourceGuildId:this.s.guild?.id || null,targetChannelIds:targets.map(t=>{for(const s of this.s.bridge?.routingReady?this.s.bridge.attached:[this.s]){if(t===s.followTarget)return s.mainChannelId;const i=s.relays.indexOf(t);if(i>=0)return s.channels[i]?.id;}return null;})};
 this.stats.recentRoutes.unshift(this.stats.lastRoute);this.stats.recentRoutes=this.stats.recentRoutes.slice(0,20);
 const end=()=>{if(ended)return;ended=true;if(this.streams.get(key)?.stream!==stream)return;this.streams.delete(key);mixers.forEach(m=>m.end(key));};
 stream.on('data',packet=>{
  if(this.s.muted || this.s.paused)return;
  const currentChannel=currentVoiceChannel(this.s,userId);
  if(!this.authorised(userId,additional) || currentChannel!==undefined && currentChannel!==sourceId){this.stopKey(key);return;}
  try{const pcm=decoder.decode(packet);sourceStream.receivedAudio=true;this.stats.packets++;mixers.forEach(m=>m.push(key,pcm));}catch(error){console.error('[audio] decode failed:',error.message);}
 });
 stream.once('end',end);stream.once('close',end);stream.once('error',error=>{console.error('[audio] receive error:',error.message);end();});
 }
 targets(sourceId,additional,userId){
  if(this.s.bridge?.routingReady)return this.s.bridge.targets(this.s,sourceId,additional,userId);
  // Bridge requested (not paused) but not routing yet: callouts still reach this guild's own available
  // main caller, but never fall back to an all-party broadcast. While paused, normal internal rules apply.
  if(additional && this.s.bridge?.desired && !this.s.bridge.paused && !this.s.mainCaller.snapshot().available)return [];
  let targets=this.s.relays.filter((r,i)=>this.s.channels[i]?.id!==sourceId && r.connection?.state.status==='ready' && r.client?.isReady?.()!==false);
  const main=this.s.mainCaller.snapshot();
  if(additional && main.available)targets=targets.filter(r=>this.s.channels[this.s.relays.indexOf(r)]?.id===main.channelId);
  if(this.s.followTarget && this.s.main?.state.status==='ready' && this.s.mainChannelId!==sourceId && (!additional || !main.available || main.channelId===this.s.mainChannelId))targets.push(this.s.followTarget);
  return targets;
 }
 dropTarget(target){const mixer=this.mixers.get(target);if(!mixer)return;for(const item of this.streams.values()){const index=item.mixers.indexOf(mixer);if(index>=0)item.mixers.splice(index,1);}mixer.stop();this.mixers.delete(target);}
 dropReceiver(receiver){for(const [key,item] of [...this.streams])if(item.receiver===receiver)this.stopKey(key);}
 dropUserSource(userId,channelId){for(const [key,item] of this.streams)if(item.userId===userId && item.sourceId===channelId)this.stopKey(key);}
 refreshTargets(){if(this.s.paused || this.s.muted)return;for(const [key,item] of this.streams){
  if(!this.authorised(item.userId,item.additional)){this.stopKey(key);continue;}
  const wanted=this.targets(item.sourceId,item.additional,item.userId).map(target=>this.mixer(target));for(const mixer of [...item.mixers])if(!wanted.includes(mixer)){mixer.remove(key);item.mixers.splice(item.mixers.indexOf(mixer),1);}for(const mixer of wanted)if(!item.mixers.includes(mixer)){item.mixers.push(mixer);mixer.add(key);}
 }}
 broadcast(user,index=0,receiver){this.route(user,index,receiver,false);}
 additionalBroadcast(index,user,receiver){this.route(user,index,receiver,true);}
 stopKey(key){const item=this.streams.get(key);if(!item)return;this.streams.delete(key);item.mixers.forEach(m=>m.remove(key));item.stream.destroy();}
 stopBroadcast(){for(const key of [...this.streams.keys()])if(key.includes('main:'))this.stopKey(key);}
 stopUser(id){for(const [key,item] of [...this.streams])if(item.userId===id)this.stopKey(key);}
 stopAdditionalFor(id){for(const [key,item] of this.streams)if(item.additional && item.userId===id)this.stopKey(key);}
 stopAdditional(){for(const key of [...this.streams.keys()])if(key.includes('extra:'))this.stopKey(key);}
 stop({preserveMusic=false}={}){
  for(const key of [...this.streams.keys()])this.stopKey(key);
  const retained=new Map();
  if(this.mixers!==this.s.bridge?.mixers){
   for(const [target,mixer] of this.mixers){
    if(preserveMusic && mixer.optional)retained.set(target,mixer);
    else mixer.stop();
   }
   this.mixers.clear();
  }
  this.mixers=retained;
 }
}
module.exports={AudioRouter,prioritySourceIsCurrent};
