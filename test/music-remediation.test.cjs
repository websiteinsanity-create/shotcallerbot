'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {MusicLibrary}=require('../src/music-library');
const {VoiceMixer}=require('../src/mixer');
const {createMusicControl}=require('../src/optional-playback');

const guildId='111111111111111111',partnerId='222222222222222222';
const channelId='333333333333333333',caller='444444444444444444';

function pcm(sample=900){
  const bytes=Buffer.alloc(3840);
  for(let offset=0;offset<bytes.length;offset+=2)bytes.writeInt16LE(sample,offset);
  return bytes;
}
function upload(sample,name='Clip'){
  const bytes=Buffer.alloc(3884);
  bytes.write('RIFF',0);bytes.writeUInt32LE(bytes.length-8,4);bytes.write('WAVEfmt ',8);
  bytes.writeUInt32LE(16,16);bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(2,22);
  bytes.writeUInt32LE(48000,24);bytes.writeUInt32LE(192000,28);bytes.writeUInt16LE(4,32);bytes.writeUInt16LE(16,34);
  bytes.write('data',36);bytes.writeUInt32LE(3840,40);pcm(sample).copy(bytes,44);
  return {name,format:'wav',base64:bytes.toString('base64')};
}
async function scratch(t){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'shotcaller-music-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  return dir;
}
function mixerFixture(){
  const frames=[];
  const mixer=new VoiceMixer({encoder:{encode(data){frames.push(data.readInt16LE(0));return data;}},
    play(stream){stream.resume();},setIntervalFn:()=>({}),clearIntervalFn(){}});
  return { mixer,frames };
}

test('guild library keeps uploaded assets and playlists isolated and persists across reopening',async t=>{
  const dataDir=await scratch(t);
  const library=new MusicLibrary({dataDir});
  const first=await library.upload(guildId,upload(800,'First'));
  const second=await library.upload(guildId,upload(1200,'Second'));
  await assert.rejects(library.load(partnerId,first.id),{status:404});
  await assert.rejects(library.playlist(partnerId,{name:'wrong',trackIds:[first.id]}),{status:400});
  const list=await library.playlist(guildId,{name:'Pair',trackIds:[first.id,second.id]});
  const reopened=new MusicLibrary({dataDir});
  assert.deepEqual((await reopened.index(guildId)).playlists,[list]);
  await reopened.remove(guildId,first.id);
  assert.deepEqual((await reopened.index(guildId)).playlists[0].trackIds,[second.id]);
  await assert.rejects(reopened.upload(guildId,{...upload(1),format:'ogg'}),{status:400});
});

test('compressed content delegates only recognized bounded media to the configured decoder',async t=>{
  const dataDir=await scratch(t);
  const input=[];
  const library=new MusicLibrary({dataDir,decode:async (_path,format,bytes)=>{
    input.push([format,bytes.toString('ascii',0,4)]);return pcm(10);
  }});
  const mp3=await library.upload(guildId,{name:'MP3',format:'mp3',base64:Buffer.from('ID3bounded media').toString('base64')});
  const ogg=await library.upload(guildId,{name:'OGG',format:'ogg',base64:Buffer.from('OggSbounded media').toString('base64')});
  assert.equal(mp3.format,'mp3');
  assert.equal(ogg.format,'ogg');
  assert.deepEqual(input,[['mp3','ID3b'],['ogg','OggS']]);
});

test('100% silent priority ducking drops music, voice is unchanged and release is smooth',()=>{
  const {mixer,frames}=mixerFixture();
  let held=true;
  const cut=mixer.playOptional({nextFrame:()=>pcm(10000),ducking:voiced=>held||voiced?0:1});
  mixer.tick();assert.equal(frames.at(-1),0);
  mixer.add('voice');mixer.push('voice',pcm(31000));mixer.tick();assert.equal(frames.at(-1),31000);
  cut('operator-stop');
  mixer.push('voice',pcm(31000));mixer.tick();assert.equal(frames.at(-1),31000);
  mixer.remove('voice');
  mixer.playOptional({nextFrame:()=>pcm(10000),ducking:()=>held?0:1});
  mixer.tick();held=false;mixer.tick();assert.equal(frames.at(-1),800);
  mixer.tick();assert.equal(frames.at(-1),1600);
  mixer.stop();
});

test('invalid optional audio fails without clearing queued voice',()=>{
  const {mixer,frames}=mixerFixture();
  mixer.add('voice');
  mixer.playOptional({nextFrame(){throw Error('optional decoder failed');},ducking:()=>0});
  mixer.push('voice',pcm(1500));
  mixer.tick();
  assert.equal(frames.at(-1),1500);
  assert.equal(mixer.sources.size,1);
  assert.equal(mixer.optional,null);
  mixer.stop();
});

test('feature gate, local queue, silent held priority and individual Resume remain distinct',async t=>{
  const dataDir=await scratch(t);
  const {mixer,frames}=mixerFixture();
  const member={user:{bot:false}};
  const guild={id:guildId,available:true,shardId:0,client:{isReady:()=>true},members:{cache:new Map([[caller,member]])},
    voiceStates:{cache:new Map([[caller,{channelId}]])}};
  const relay={channelId,guildId,client:{isReady:()=>true},connection:{state:{status:'ready'}}};
  const session={guild,channels:[{id:channelId}],relays:[relay],audio:{streams:new Map(),mixer:()=>mixer},
    priorityHeld:new Map(),calloutOpen:new Map(),mainCaller:{id:caller},canCallout:id=>id===caller};
  const sessions=new Map([[guildId,session]]);
  const off=createMusicControl(sessions,new Map(),undefined,{enabled:false,dataDir});
  assert.deepEqual(await off.command(guildId,'state'),{enabled:false});
  await assert.rejects(off.command(guildId,'upload',upload(1)),{status:503});
  const music=createMusicControl(sessions,new Map(),undefined,{enabled:true,dataDir});
  const normal=await music.command(guildId,'upload',upload(10000));
  const entrance=await music.command(guildId,'upload',upload(8000,'Entrance'));
  const prefs=await music.command(guildId,'settings',{channelId,pauseAutoplay:true,entrance:{enabled:true,channelId,clips:{[caller]:entrance.id}}});
  assert.deepEqual([prefs.entrance.maxSeconds,prefs.entrance.cooldownSeconds,prefs.entrance.volume,prefs.entrance.onResume],[10,60,50,true]);
  await music.command(guildId,'enqueue',{trackId:normal.id});
  session.priorityHeld.set(caller,true);
  await music.command(guildId,'play',{});
  mixer.tick();assert.equal(frames.at(-1),0);
  await music.command(guildId,'stop');
  session.priorityHeld.clear();
  await music.command(guildId,'enqueue',{trackId:normal.id});
  session.paused=true;
  assert.equal(await music.sessionPaused(session),true);
  assert.equal(session.music.active.trigger,'pause');
  session.paused=false;
  assert.equal(await music.sessionResumed(session),true);
  assert.equal(session.music.active.entrant,caller);
  mixer.tick();assert.equal(frames.at(-1),4000);
  mixer.stop();
});

test('shared playback is separately gated and stops both exact outputs when delegation expires',async t=>{
  const dataDir=await scratch(t);
  const channels=[channelId,'555555555555555555'];
  const mixers=[mixerFixture(),mixerFixture()];
  const ids=[guildId,partnerId];
  const sessions=new Map(ids.map((id,index)=>{
    const selected=channels[index];
    const guild={id,available:true,shardId:0,client:{isReady:()=>true}};
    const relay={channelId:selected,guildId:id,client:{isReady:()=>true},connection:{state:{status:'ready'}}};
    return [id,{guild,channels:[{id:selected}],commandVoice:{id:selected},relays:[relay],
      audio:{streams:new Map(),mixer:target=>{assert.equal(target,relay);return mixers[index].mixer;}},
      priorityHeld:new Map(),calloutOpen:new Map(),canCallout:()=>true}];
  }));
  const bridge={id:'bridge',guilds:ids,active:true,routingReady:true,desired:true,belongs:id=>ids.includes(id),
    canControlSharedMusic:id=>id===guildId};
  sessions.runtime={bridge};
  const off=createMusicControl(sessions,new Map(),undefined,{enabled:true,dataDir});
  await assert.rejects(off.command(guildId,'play',{mode:'alliance-shared'}),{status:503});
  const control=createMusicControl(sessions,new Map(),undefined,{enabled:true,sharedEnabled:true,dataDir});
  const track=await control.command(partnerId,'upload',upload(10000));
  const body={mode:'alliance-shared',trackId:track.id};
  await assert.rejects(control.command(partnerId,'play',body),{status:403});
  bridge.canControlSharedMusic=()=>true;
  await control.command(partnerId,'play',body);
  for(const item of mixers){item.mixer.tick();assert.equal(item.frames.at(-1),5000);}
  const parentLibrary=await control.command(guildId,'state');
  assert.deepEqual(parentLibrary.tracks,[]);
  assert.deepEqual(parentLibrary.shared,{playing:true});
  bridge.canControlSharedMusic=id=>id===guildId;
  mixers[0].mixer.tick();
  assert.deepEqual(mixers.map(item=>item.mixer.optional),[null,null]);
});


test('hotfix scope: full upload/play/PTT/stop with active session binding and no autoplay',async t=>{
  const dataDir=await scratch(t);
  const {mixer,frames}=mixerFixture();
  t.after(()=>mixer.stop());
  const guild={id:guildId,available:true,shardId:0,client:{isReady:()=>true}};
  const relay={channelId,guildId,client:{isReady:()=>true},connection:{state:{status:'ready'}}};
  const session={sessionId:'current',guild,channels:[{id:channelId}],relays:[relay],
    audio:{streams:new Map(),mixer:()=>mixer},priorityHeld:new Map(),calloutOpen:new Map(),canCallout:()=>true};
  const sessions=new Map([[guildId,session]]);
  const music=createMusicControl(sessions,new Map(),undefined,{enabled:true,dataDir,guildScope:guildId,manualOnly:true});
  await assert.rejects(music.command(partnerId,'upload',upload(10000)),{status:403});
  const fixture = upload(10000);
  const old = Buffer.from(fixture.base64, 'base64');
  const media = Buffer.concat([old, pcm(10000), pcm(10000), pcm(10000)]);
  media.writeUInt32LE(media.length - 8, 4);
  media.writeUInt32LE(media.length - 44, 40);
  fixture.base64 = media.toString('base64');
  const track=await music.command(guildId,'upload',fixture);
  const reopened=createMusicControl(new Map(),new Map(),undefined,{enabled:true,dataDir,guildScope:guildId,manualOnly:true});
  assert.equal((await reopened.command(guildId,'state')).tracks[0].id,track.id);
  await assert.rejects(music.command(guildId,'play',{sessionId:'stale',channelId,trackId:track.id}),{status:409});
  const current=await music.command(guildId,'play',{sessionId:'current',channelId,trackId:track.id});
  assert.equal(current.current,track.id);
  mixer.tick();assert.equal(frames.at(-1),5000);
  session.priorityHeld.set(caller,true);
  session.music.onPriority();
  mixer.tick();assert.equal(frames.at(-1),0);
  mixer.add('voice');mixer.push('voice',pcm(31000));mixer.tick();assert.equal(frames.at(-1),31000);
  assert.equal((await music.command(guildId,'stop',{sessionId:'current'})).current,null);
  assert.equal(await music.sessionPaused(session),false);
  assert.equal(await music.sessionResumed(session),false);
});
