'use strict';

const fs=require('fs');
const path=require('path');
const {ChannelType,PermissionFlagsBits}=require('discord.js');
const config=require('./config');

const watched=new Map();
const deleting=new Map();
const registryFile=()=>path.join(config.dataDir,'party-channels.json');
const guildId=channel=>channel.guildId || channel.guild?.id;
const unknownChannel=error=>Number(error?.code)===10003;
const httpError=(message,status=409)=>Object.assign(Error(message),{status});

// SES-9: a truncated or otherwise unreadable registry must not block Add, cleanup and the startup sweep
// forever. Its bytes are preserved under a new name and an empty registry is used (loud log entry).
function loadRegistry(){
 let raw;
 try{raw=fs.readFileSync(registryFile(),'utf8');}
 catch(error){if(error.code==='ENOENT')return {};throw error;}
 try{
  const value=JSON.parse(raw);
  if(value && typeof value==='object' && !Array.isArray(value))return value;
 }catch{}
 const stamp=new Date().toISOString().replace(/[:.]/g,'-');
 let quarantine=`${registryFile()}.corrupt-${stamp}`,n=1;
 while(fs.existsSync(quarantine))quarantine=`${registryFile()}.corrupt-${stamp}-${n++}`;
 fs.renameSync(registryFile(),quarantine);
 console.error(`[cleanup] party-channels.json was unreadable and was preserved as ${path.basename(quarantine)}; previously retired channels must be checked by hand.`);
 return {};
}

function registryFor(registry,id){
 const value=registry[id];
 if(Array.isArray(value))return Object.fromEntries(value.map(channelId=>[channelId,{retired:false}]));
 return value || {};
}

// SES-9: atomic, fsynced write with a unique temp name (same discipline as runtime-state writeAtomic,
// implemented with fs/path only so this module keeps its minimal dependencies).
let tempCounter=0;
function writeAtomic(file,value){
 fs.mkdirSync(path.dirname(file),{recursive:true});
 const temp=`${file}.${Date.now()}-${++tempCounter}-${Math.random().toString(36).slice(2)}.tmp`;
 const handle=fs.openSync(temp,'wx',0o600);
 try{
  try{fs.writeFileSync(handle,JSON.stringify(value));fs.fsyncSync(handle);}
  finally{fs.closeSync(handle);}
  fs.renameSync(temp,file);
  try{const dir=fs.openSync(path.dirname(file),'r');try{fs.fsyncSync(dir);}finally{fs.closeSync(dir);}}catch{}
 }finally{
  try{fs.rmSync(temp,{force:true});}catch{}
 }
}
function saveRegistry(registry){
 writeAtomic(registryFile(),registry);
}

function track(channel,logicalSessionId,retired=false){
 const id=guildId(channel);
 if(!id)throw Error('Cannot register a party without its Discord server.');
 const registry=loadRegistry(),channels=registryFor(registry,id);
 channels[channel.id]={logicalSessionId,retired};
 registry[id]=channels;
 saveRegistry(registry);
}

function forget(channel){
 watched.delete(channel.id);
 const registry=loadRegistry(),id=guildId(channel);
 const channels=registryFor(registry,id);
 if(!Object.hasOwn(channels,channel.id))return;
 delete channels[channel.id];
 registry[id]=channels;
 saveRegistry(registry);
}

async function findVoiceChannel(guild,id){
 if(guild.available===false || guild.client?.isReady?.()===false)throw Error('Discord server is temporarily unavailable.');
 let channel;
 try{channel=await guild.channels.fetch(id,{force:true});}
 catch(error){if(unknownChannel(error))return null;throw error;}
 if(!channel || channel.id!==id || guildId(channel)!==guild.id || channel.type!==ChannelType.GuildVoice){
  throw Error('Discord channel lookup could not establish identity and ownership.');
 }
 return channel;
}

function occupants(channel){
 const guild=channel.guild;
 if(guild?.available===false || guild?.client?.isReady?.()===false)throw Error('Cannot validate channel occupancy without Discord gateway.');
 if(guild?.voiceStates?.cache){
  return [...guild.voiceStates.cache.values()].filter(voice=>voice.channelId===channel.id &&
   !(voice.member || guild.members?.cache?.get(voice.id))?.user?.bot)
   .map(voice=>({id:voice.id,member:voice.member || guild.members?.cache?.get(voice.id)}));
 }
 if(!channel.members || guild)throw Error('Discord voice occupancy is unavailable.');
 return [...channel.members.entries()].filter(([,member])=>!member.user?.bot).map(([id,member])=>({id,member}));
}

async function tryDeleteEmpty(channel){
 if(deleting.has(channel.id))return deleting.get(channel.id);
 async function remove(){
  if(occupants(channel).length)return false;
  try{await channel.delete('Shotcaller owned party channel cleanup');}
  catch(error){if(!unknownChannel(error))throw error;}
  forget(channel);
  return true;
 }
 const task=remove();
 deleting.set(channel.id,task);
 try{return await task;}
 finally{deleting.delete(channel.id);}
}

async function retire(channel,logicalSessionId){
 track(channel,logicalSessionId,true);
 watched.set(channel.id,channel);
 let fresh;
 try{
  fresh=channel.guild?await findVoiceChannel(channel.guild,channel.id):await channel.fetch();
 }catch(error){if(!unknownChannel(error))throw error;}
 if(!fresh){forget(channel);return;}
 await tryDeleteEmpty(fresh);
}

async function validateDestination(guild,destinationId,ownedIds){
 if(!destinationId || ownedIds.includes(destinationId))throw httpError('Choose a separate destination voice channel.',400);
 const destination=await findVoiceChannel(guild,destinationId);
 if(!destination)throw httpError('The destination voice channel is unavailable.');
 if(!destination.permissionsFor?.(guild.members.me)?.has([
  PermissionFlagsBits.ViewChannel,PermissionFlagsBits.Connect,PermissionFlagsBits.MoveMembers
 ]))throw httpError('The bot lacks permission to move users into the destination channel.',403);
 return destination;
}

async function validateCleanupSource(guild,id){
 const channel=await findVoiceChannel(guild,id);
 if(channel && !channel.permissionsFor?.(guild.members.me)?.has(PermissionFlagsBits.MoveMembers)){
  throw httpError('The bot lacks permission to move or disconnect users from the managed channel.',403);
 }
 return channel;
}

async function waitForVoiceMoves(guild,sourceId,moved){
 const stillHere=()=>moved.some(id=>guild.voiceStates.cache.get(id)?.channelId===sourceId);
 if(!stillHere() || !guild.client?.on || !guild.client.removeListener)return;
 // REST acknowledgement and the Gateway membership update can arrive in either order.
 await new Promise(resolve=>{
  let timer;
  const finish=()=>{
   clearTimeout(timer);
   guild.client.removeListener('voiceStateUpdate',changed);
   resolve();
  };
  const changed=()=>{if(!stillHere())finish();};
  timer=setTimeout(finish,1000);
  guild.client.on('voiceStateUpdate',changed);
  changed();
 });
}

async function cleanupOwned(guild,id,options,item){
 if(!item?.created || item.id!==id)throw Error('Channel ownership is unconfirmed.');
 const channel=options?await validateCleanupSource(guild,id):await findVoiceChannel(guild,id);
 if(!channel){forget({id,guild});return;}
 if(!options){await retire(channel,item.logicalSessionId);return;}
 const destination=options.mode==='move'?await validateDestination(guild,options.destinationId,[id]):null;
 if(!destination && options.mode!=='disconnect')throw Error('Select a valid session end mode.');
 const pending=occupants(channel);
 if(destination?.full && pending.length)throw httpError('The destination voice channel is full. The managed channel was preserved.');
 const moved=[];
 for(const occupant of pending){
  try{
   const member=occupant.member || await guild.members.fetch(occupant.id);
   // A voluntary move may have completed while a missing member was fetched.
   if(guild.voiceStates.cache.get(occupant.id)?.channelId!==id)continue;
   if(destination?.full)break;
   await member.voice.setChannel(destination,'Shotcaller managed party cleanup');
   moved.push(occupant.id);
  }catch{
   // Discord move failures do not identify the participant platform reliably. Never use
   // Disconnect as a fallback to a failed Move. Keep unresolved participants for a later retry.
  }
 }
 await waitForVoiceMoves(guild,id,moved);
 if(!await tryDeleteEmpty(channel)){
  const count=occupants(channel).length;
  throw httpError(`Managed channel was preserved. Cleanup is pending confirmation for ${count} participant(s).`);
 }
}

async function onVoiceUpdate(oldState,newState){
 for(const id of new Set([oldState?.channelId,newState?.channelId])){
  const channel=watched.get(id);
  if(!channel)continue;
  const fresh=channel.guild?await findVoiceChannel(channel.guild,id):await channel.fetch();
  if(fresh)await tryDeleteEmpty(fresh);
  else forget(channel);
 }
}

async function sweep(guild,exclude=[]){
 const retained=registryFor(loadRegistry(),guild.id);
 let count=0;
 for(const [id,entry] of Object.entries(retained)){
  if(!entry.retired || exclude.includes(id))continue;
  const channel=await findVoiceChannel(guild,id);
  if(channel)await retire(channel,entry.logicalSessionId);
  else forget({id,guild});
  count++;
 }
 return count;
}

module.exports={track,retire,cleanupOwned,validateCleanupSource,validateDestination,findVoiceChannel,onVoiceUpdate,forget,sweep,_watched:watched};
