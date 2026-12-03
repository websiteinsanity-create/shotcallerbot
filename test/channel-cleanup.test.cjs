const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
test('occupied created channels survive cleanup and are removed only when the last human leaves',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'shotcaller-cleanup-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const module={exports:{}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/janitor.js'),'utf8'),{module,console,require:name=>name==='fs'?fs:name==='path'?path:name==='./config'?{dataDir:dir}:name==='discord.js'?{ChannelType:{}}:{}});
 let deleted=0;const channel={id:'created',name:'Party 2',guildId:'guild',members:new Map([['human',{user:{bot:false}}]]),fetch:async()=>channel,delete:async()=>deleted++};
 const janitor=module.exports;janitor.track(channel);await janitor.retire(channel);assert.equal(deleted,0);assert(janitor._watched.has(channel.id));channel.members.clear();await janitor.onVoiceUpdate({channelId:channel.id},{channelId:null});assert.equal(deleted,1);assert.equal(janitor._watched.has(channel.id),false);
});

test('cleanup trusts forced channel lookup and voice states rather than channel names or empty member caches',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'shotcaller-safe-cleanup-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const module={exports:{}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/janitor.js'),'utf8'),{module,console,require:name=>name==='fs'?fs:name==='path'?path:name==='./config'?{dataDir:dir}:name==='discord.js'?{ChannelType:{GuildVoice:2},PermissionFlagsBits:{}}:{}});
 const janitor=module.exports;
 let deleted=0;
 const guild={id:'guild',voiceStates:{cache:new Map()},channels:{fetch:async(id,options)=>{assert.equal(options.force,true);return channels.get(id);}}};
 const party={id:'managed',name:'Renamed',type:2,guild,members:new Map(),delete:async()=>{deleted++;}};
 const unrelated={id:'unrelated',name:'Party 2',type:2,guild,delete:async()=>{throw Error('unrelated channel deletion');}};
 const channels=new Map([[party.id,party],[unrelated.id,unrelated]]);
 guild.voiceStates.cache.set('unknown',{id:'unknown',channelId:party.id});
 janitor.track(party,'logical');
 await janitor.retire(party,'logical');
 assert.equal(deleted,0);
 guild.voiceStates.cache.clear();
 guild.available=false;
 await assert.rejects(janitor.sweep(guild),/unavailable/);
 assert.equal(deleted,0);
 guild.available=true;
 await janitor.sweep(guild);
 assert.equal(deleted,1);
});

test('a temporary lookup or null response cannot be interpreted as confirmed channel deletion',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'shotcaller-safe-lookup-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const module={exports:{}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/janitor.js'),'utf8'),{module,console,require:name=>name==='fs'?fs:name==='path'?path:name==='./config'?{dataDir:dir}:name==='discord.js'?{ChannelType:{GuildVoice:2}}:{}});
 const guild={id:'guild',channels:{fetch:async()=>null}};
 await assert.rejects(module.exports.findVoiceChannel(guild,'pending'),/identity and ownership/);
 guild.channels.fetch=async()=>{throw Object.assign(Error('Gateway timeout'),{status:504});};
 await assert.rejects(module.exports.findVoiceChannel(guild,'pending'),/Gateway timeout/);
 guild.channels.fetch=async()=>{throw Object.assign(Error('Unknown Channel'),{code:10003});};
 assert.equal(await module.exports.findVoiceChannel(guild,'deleted'),null);
});

test('an intentional Move awaits Gateway confirmation and a failed move never disconnects the participant',async t=>{
 const {EventEmitter}=require('node:events');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'shotcaller-move-proof-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const module={exports:{}};
 const config={dataDir:dir};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/janitor.js'),'utf8'),{
  module,console,setTimeout,clearTimeout,require:name=>name==='fs'?fs:name==='path'?path:
   name==='./config'?config:name==='discord.js'?{ChannelType:{GuildVoice:2},PermissionFlagsBits:{}}:{}
 });
 const janitor=module.exports;
 const client=new EventEmitter();
 client.isReady=()=>true;
 const guild={id:'guild',client,members:{me:{}},voiceStates:{cache:new Map()}};
 let deleted=0,fail=true;
 const party={id:'managed',guild,type:2,permissionsFor:()=>({has:()=>true}),delete:async()=>{deleted++;}};
 const dest={id:'waiting',guild,type:2,permissionsFor:()=>({has:()=>true})};
 const lookup=new Map([[party.id,party],[dest.id,dest]]);
 guild.channels={fetch:async id=>lookup.get(id)};
 const state={id:'user',channelId:party.id};
 const requested=[];
 state.member={user:{bot:false},voice:{setChannel:async to=>{
  requested.push(to?.id ?? null);
  if(fail)throw Error('simulated unsupported voice move');
  setImmediate(()=>{state.channelId=to.id;client.emit('voiceStateUpdate');});
 }}};
 guild.voiceStates.cache.set(state.id,state);
 const item={id:party.id,created:true};
 const options={mode:'move',destinationId:dest.id};
 await assert.rejects(janitor.cleanupOwned(guild,party.id,options,item),/pending confirmation for 1/);
 assert.equal(deleted,0);
 fail=false;
 await janitor.cleanupOwned(guild,party.id,options,item);
 assert.deepEqual(requested,[dest.id,dest.id]);
 assert.equal(deleted,1);
 assert.equal(client.listenerCount('voiceStateUpdate'),0);
});
