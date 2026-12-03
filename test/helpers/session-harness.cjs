'use strict';
// Fake-Discord harness for the real src/session.js (adapted from test/party-management.test.cjs and the
// audit 2026-11-26 session probes). session.js runs in a vm context with fake relay, janitor and guild.
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {EventEmitter}=require('node:events');
function harness(relayTokens=['relay-0','relay-1','relay-2']){
 const module={exports:{}}, voiceCalls=[], checkpoints=[], channels=new Map(), transports=[];
 const config={relayTokens,mainToken:'main',calloutAutoOffMs:20000,partyPlacement:'inplace',partyCloseDestinations:new Map([['guild','waiting']])};
 const toggles={createError:null,createSideEffect:true,connectError:null,cleanupError:null,lookupError:null,releaseConnect:null,loggedAudits:[]};
 const client=new EventEmitter(); client.user={id:'main'};
 const guild={id:'guild',client,members:{me:{},cache:new Map()},voiceStates:{cache:new Map()}};
 function channel(id,name){const item={id,name,type:2,guild,send:async()=>{}};channels.set(id,item);return item;}
 guild.channels={create:async options=>{
  voiceCalls.push(['create',options.name,options.reason]);
  if(toggles.createError)throw toggles.createError;
  return channel('created-'+voiceCalls.filter(x=>x[0]==='create').length,options.name);
 }};
 guild.fetchAuditLogs=async()=>({entries:toggles.loggedAudits});
 const janitor={
  track(item,owner){voiceCalls.push(['track',item.id,owner]);},
  retire:async item=>{voiceCalls.push(['retire',item.id]);},
  findVoiceChannel:async (server,id)=>{if(toggles.lookupError)throw toggles.lookupError;return channels.get(id) || null;},
  validateDestination:async (server,id,owned)=>{if(!id || owned.includes(id) || !channels.has(id))throw Error('Invalid destination');},
  validateCleanupSource:async()=>{if(toggles.validateHold)await toggles.validateHold;if(toggles.validateFail)throw Object.assign(Error('simulated 403 Missing Permissions on cleanup source'),{status:403});},
  cleanupOwned:async (server,id,options)=>{voiceCalls.push(['cleanup',id,options?.mode,options?.destinationId]);if(toggles.cleanupError)throw toggles.cleanupError;channels.delete(id);}
 };
 class Relay {
  constructor(token,slot,options){Object.assign(this,{token,slot,options,client:{user:{id:token},isReady:()=>true}});transports.push(this);}
  async login(){}
  async connect(id){if(toggles.releaseConnect)await toggles.releaseConnect;if(toggles.connectError)throw toggles.connectError;
   const speaking=Object.assign(new EventEmitter(),{users:new Map()});this.connection={state:{status:'ready'},receiver:{speaking}};this.channelId=id;}
  async destroy(){this.destroyed=true;}
 }
 const modules={'./config':config,'./relay':{Relay},'./janitor':janitor,'./main-caller':require('../../src/main-caller'),
  './audio':{},'node:crypto':require('node:crypto'),'discord.js':{ChannelType:{GuildVoice:2}},'@discordjs/voice':{VoiceConnectionStatus:{Ready:'ready'}}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../../src/session.js'),'utf8'),{module,console,setTimeout,clearTimeout,setInterval,clearInterval,require:name=>modules[name] || {}});
 const anchor=channel('anchor','Permanent anchor'); channel('waiting','Waiting Room'); channel('other','Alternate destination');
 const session=new module.exports.Session(guild,anchor,'main-caller',1);
 const firstRelay={channelId:anchor.id,destroy:async()=>{}};
 Object.assign(session,{sessionId:'session',logicalSessionId:'logical',channels:[anchor],relays:[firstRelay],
  voiceListener:()=>{},syncMainCaller:()=>{},postCallout:async()=>{},
  checkpoint(){checkpoints.push(JSON.parse(JSON.stringify({pendingPartyAdd:this.pendingPartyAdd,pendingPartyClose:this.pendingPartyClose,pendingCreate:this.pendingCreate,count:this.count,relaySlots:this.relaySlots,channels:this.channels.map(i=>i.id)})));},
  audio:{refreshTargets(){},dropTarget(){},dropReceiver(){},stop(){}}});
 const sessions=new Map([[guild.id,session]]);
 return {session,sessions,guild,channels,voiceCalls,checkpoints,transports,toggles,firstRelay,channel,janitor};
}

function runtimeFixture(dir,record,extra={}){
 const {Runtime}=require('../../src/runtime');
 fs.writeFileSync(path.join(dir,'runtime.json'),JSON.stringify({version:1,sessions:{'111111111111111111':record},bridge:{}}));
 const guild={id:'111111111111111111',available:true,client:{isReady:()=>true},channels:{fetch:async()=>{throw Object.assign(Error('should not be reached'),{})}},members:{me:{}}};
 const client={guilds:{cache:new Map([[guild.id,guild]])}};
 const sessions=new Map();
 const logs=[];const origErr=console.error;
 const r=new Runtime(sessions,client,{dataDir:dir,relayTokens:['a','b','c'],...extra});
 return {r,sessions,guild,logs};
}


const msg=async fn=>{try{await fn();return 'OK';}catch(e){return `${e.status||''} ${e.message}`;}};
module.exports={harness,runtimeFixture,msg};
