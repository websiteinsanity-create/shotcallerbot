'use strict';

const fs=require('node:fs/promises');
const {constants}=require('node:fs');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {spawn}=require('node:child_process');
const {pcmFromWave}=require('./music-assets');

const LIMITS=Object.freeze({uploadBytes:9*1024*1024,pcmSeconds:240,guildBytes:192*1024*1024,
  trackCount:100,playlistCount:50,playlistTracks:100,queueTracks:100,manifestBytes:1024*1024});
const PCM_BYTES=192000*LIMITS.pcmSeconds;
const OPEN_READ=constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
const GUILD=/^\d{15,25}$/;
const ID=/^[a-f0-9-]{36}$/;

function fault(status,message){return Object.assign(Error(message),{status});}
// AUD-2: bytes already validated by uploadBytes() in the upload worker. A symbol key cannot be produced by JSON.
const UPLOAD_BYTES=Symbol('shotcaller.validatedUploadBytes');
function label(value){
  if(typeof value!=='string' || !value.trim() || value.trim().length>100 || /[\x00-\x1f\x7f]/.test(value))throw fault(400,'Enter a name of 1–100 characters.');
  return value.trim();
}
function uploadBytes(base64){
  if(typeof base64!=='string' || base64.length>Math.ceil(LIMITS.uploadBytes/3)*4 || base64.length%4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(base64))throw fault(400,'Provide a bounded base64 audio file.');
  const bytes=Buffer.from(base64,'base64');
  if(!bytes.length || bytes.length>LIMITS.uploadBytes || bytes.toString('base64')!==base64)throw fault(400,'Invalid or oversized audio file.');
  return bytes;
}
function detects(format,bytes){
  if(format==='wav')return bytes.toString('ascii',0,4)==='RIFF' && bytes.toString('ascii',8,12)==='WAVE';
  if(format==='ogg')return bytes.toString('ascii',0,4)==='OggS';
  return format==='mp3' && (bytes.toString('ascii',0,3)==='ID3' || (bytes[0]===0xff && (bytes[1]&0xe0)===0xe0));
}

function decodeWithFfmpeg(executable,format,bytes,{timeoutMs=15000}={}){
  if(!executable || !path.isAbsolute(executable) || executable.startsWith('\\\\') || executable.startsWith('//')){
    throw fault(503,'This audio format requires a validated local decoder.');
  }
  return new Promise((resolve,reject)=>{
    const child=spawn(executable,['-hide_banner','-loglevel','error','-xerror','-nostdin','-threads','1',
      '-protocol_whitelist','pipe','-f',format,'-i','pipe:0','-map','0:a:0','-vn','-sn','-dn','-ar','48000','-ac','2',
      '-c:a','pcm_s16le','-f','s16le','pipe:1'],{stdio:['pipe','pipe','ignore'],windowsHide:true,shell:false,
        env:process.platform==='win32' && process.env.SystemRoot ? {SystemRoot:process.env.SystemRoot} : {},
        // AUD-3: own process group, so a wrapper script and everything it started can be killed together.
        detached:process.platform!=='win32'});
    // AUD-2: keep the decoded PCM as chunks; it is written to storage without a 46 MB Buffer.concat.
    const chunks=[];
    let size=0,failed,settled=false,exitTimer;
    const killAll=()=>{
      try{if(process.platform!=='win32' && child.pid)process.kill(-child.pid,'SIGKILL');else child.kill('SIGKILL');}
      catch{try{child.kill('SIGKILL');}catch{}}
    };
    const finish=code=>{
      if(settled)return;settled=true;
      clearTimeout(timer);clearTimeout(exitTimer);
      if(failed || code!==0 || !size || size%4){reject(failed || fault(400,'The audio file could not be decoded.'));return;}
      resolve({chunks,length:size});
    };
    const timer=setTimeout(()=>{failed ||= fault(400,'Audio decoding exceeded its time budget.');killAll();
      // A grandchild may hold the pipes open after the group kill; never wait for it indefinitely.
      exitTimer=setTimeout(()=>{child.stdout.destroy();finish(null);},1000);exitTimer.unref?.();},timeoutMs);
    timer.unref?.();
    child.stdout.on('data',chunk=>{
      if(failed)return;
      size+=chunk.length;
      if(size>PCM_BYTES){failed=fault(413,'Decoded audio exceeds the current processing limit.');child.kill('SIGKILL');return;}
      chunks.push(chunk);
    });
    child.stdin.on('error',()=>{});
    child.on('error',()=>{failed ||= fault(503,'The local decoder could not be started.');});
    child.on('close',code=>finish(code));
    // AUD-3: the direct child exited but a descendant still holds stdout: kill the group and settle.
    child.on('exit',code=>{
      if(settled)return;
      exitTimer=setTimeout(()=>{if(settled)return;killAll();child.stdout.destroy();finish(code);},1000);
      exitTimer.unref?.();
    });
    child.stdin.end(bytes);
  });
}

async function readRegular(file,maxBytes,signal){
  const listed=await fs.lstat(file);
  if(!listed.isFile())throw fault(409,'Stored media is not a regular file.');
  const handle=await fs.open(file,OPEN_READ);
  try{
    const stat=await handle.stat();
    if(!stat.isFile() || stat.dev!==listed.dev || stat.ino!==listed.ino || stat.size>maxBytes || !stat.size){
      throw fault(409,'Stored media is invalid or too large.');
    }
    // Every byte is overwritten below before use (or the buffer is discarded); avoids a zero-fill of up to 46 MB.
    const bytes=Buffer.allocUnsafe(stat.size);
    let offset=0;
    while(offset<bytes.length){
      signal?.throwIfAborted();
      const {bytesRead}=await handle.read(bytes,offset,Math.min(65536,bytes.length-offset),offset);
      if(!bytesRead)throw fault(409,'Stored media changed during reading.');
      offset+=bytesRead;
    }
    if((await handle.stat()).size!==stat.size)throw fault(409,'Stored media changed during reading.');
    signal?.throwIfAborted();
    return bytes;
  }finally{await handle.close();}
}

// Writes chunks sequentially through the libuv pool (no main-thread copy), then flushes to disk.
async function writeParts(file,parts){
  const handle=await fs.open(file,'wx',0o600);
  let ok=false;
  try{
    for(const part of parts){
      let offset=0;
      while(offset<part.length){const {bytesWritten}=await handle.write(part,offset,part.length-offset);offset+=bytesWritten;}
    }
    await handle.sync();
    ok=true;
  }finally{
    await handle.close();
    if(!ok)await fs.unlink(file).catch(()=>{});
  }
}

class MusicLibrary{
  constructor({dataDir,decoderPath,decode=decodeWithFfmpeg,decodeTimeoutMs=15000}){
    this.root=path.join(dataDir,'music-library');
    this.decoderPath=decoderPath;
    this.decode=decode;
    this.decodeTimeoutMs=decodeTimeoutMs;
    this.writes=new Map();
    this.decoding=false;
  }
  dir(guildId){
    if(typeof guildId!=='string' || !GUILD.test(guildId))throw fault(400,'Choose a valid guild.');
    return path.join(this.root,guildId);
  }
  async checkedDir(guildId,create=false){
    const dir=this.dir(guildId);
    if(create)await fs.mkdir(dir,{recursive:true,mode:0o700});
    const [root,guild]=await Promise.all([fs.lstat(this.root),fs.lstat(dir)]);
    if(!root.isDirectory() || !guild.isDirectory())throw fault(409,'Music library directories must be local directories.');
    return dir;
  }
  async index(guildId){
    let raw;
    try{raw=await readRegular(path.join(await this.checkedDir(guildId),'library.json'),LIMITS.manifestBytes);}
    catch(error){if(error.code==='ENOENT')return{tracks:[],playlists:[],settings:{}};throw error;}
    let result;
    try{result=JSON.parse(raw.toString('utf8'));}catch{throw fault(409,'Stored music metadata is invalid.');}
    if(!result || typeof result!=='object')throw fault(409,'Stored music metadata is invalid.');
    if(!Array.isArray(result.tracks) || result.tracks.length>LIMITS.trackCount ||
        !Array.isArray(result.playlists) || result.playlists.length>LIMITS.playlistCount ||
        result.tracks.some(track=>!ID.test(track.id) || !Number.isSafeInteger(track.bytes) || track.bytes<4 || track.bytes>PCM_BYTES) ||
        result.playlists.some(list=>!ID.test(list.id) || !Array.isArray(list.trackIds) || list.trackIds.length>LIMITS.playlistTracks) ||
        !result.settings || typeof result.settings!=='object' || Array.isArray(result.settings)){
      throw fault(409,'Stored music metadata is invalid.');
    }
    return result;
  }
  async write(guildId,index){
    const dir=await this.checkedDir(guildId,true);
    const temp=path.join(dir,randomUUID()+'.tmp');
    try{
      await fs.writeFile(temp,JSON.stringify(index),{flag:'wx',mode:0o600,flush:true});
      await fs.rename(temp,path.join(dir,'library.json'));
    }finally{await fs.unlink(temp).catch(()=>{});}
  }
  async update(guildId,operation){
    this.dir(guildId);
    if(this.writes.has(guildId))throw fault(409,'A music library write is already in progress.');
    this.writes.set(guildId,true);
    try{return await operation(await this.index(guildId));}
    finally{this.writes.delete(guildId);}
  }
  upload(guildId,body){
    const {format}=body;
    let {name}=body;
    return this.update(guildId,async index=>{
      if(index.tracks.length>=LIMITS.trackCount)throw fault(409,'The music library is full.');
      name=label(name);
      const validated=body[UPLOAD_BYTES];
      const input=Buffer.isBuffer(validated) && validated.length && validated.length<=LIMITS.uploadBytes?validated:uploadBytes(body.base64);
      if(!detects(format,input))throw fault(400,'Audio content does not match the selected format.');
      let pcm;
      if(format==='wav'){
        try{pcm=pcmFromWave(input,LIMITS.pcmSeconds);}
        catch{pcm=null;}
      }
      if(!pcm){
        if(this.decoding)throw fault(409,'The audio decoder is busy.');
        this.decoding=true;
        try{pcm=await this.decode(this.decoderPath,format,input,{timeoutMs:this.decodeTimeoutMs});}
        finally{this.decoding=false;}
      }
      const parts=Buffer.isBuffer(pcm)?[pcm]:Array.isArray(pcm?.chunks) && pcm.chunks.every(Buffer.isBuffer)?pcm.chunks:null;
      const length=parts?parts.reduce((total,part)=>total+part.length,0):0;
      if(!parts || !length || length>PCM_BYTES || length%4 || (!Buffer.isBuffer(pcm) && length!==pcm.length))throw fault(400,'Decoded audio is invalid.');
      const dir=await this.checkedDir(guildId,true);
      let occupied=0;
      for(const entry of await fs.readdir(dir,{withFileTypes:true})){
        if(entry.isFile() && entry.name.endsWith('.pcm'))occupied+=(await fs.stat(path.join(dir,entry.name))).size;
      }
      if(length+occupied>LIMITS.guildBytes)throw fault(409,'The guild music storage limit has been reached.');
      const track={id:randomUUID(),name,format,bytes:length,durationMs:Math.ceil(length/192)};
      const asset=path.join(dir,track.id+'.pcm');
      await writeParts(asset,parts);
      try{index.tracks.push(track);await this.write(guildId,index);}
      catch(error){await fs.unlink(asset).catch(()=>{});throw error;}
      return track;
    });
  }
  remove(guildId,trackId){
    return this.update(guildId,async index=>{
      const track=index.tracks.find(item=>item.id===trackId);
      if(!track)throw fault(404,'Track not found in this guild.');
      index.tracks=index.tracks.filter(item=>item!==track);
      for(const list of index.playlists)list.trackIds=list.trackIds.filter(id=>id!==trackId);
      if(index.settings.entrance?.clips){
        for(const [callerId,id] of Object.entries(index.settings.entrance.clips))if(id===trackId)delete index.settings.entrance.clips[callerId];
        if(!Object.keys(index.settings.entrance.clips).length)index.settings.entrance.enabled=false;
      }
      await this.write(guildId,index);
      await fs.unlink(path.join(await this.checkedDir(guildId),track.id+'.pcm')).catch(error=>{if(error.code!=='ENOENT')throw error;});
      return {deleted:track.id};
    });
  }
  playlist(guildId,{name,trackIds,playlistId},remove=false){
    return this.update(guildId,async index=>{
      const previous=index.playlists.find(item=>item.id===playlistId);
      if(playlistId!==undefined && !previous)throw fault(404,'Playlist not found in this guild.');
      if(remove && !previous)throw fault(400,'Choose a playlist.');
      if(remove){index.playlists=index.playlists.filter(item=>item!==previous);await this.write(guildId,index);return {deleted:playlistId};}
      if(!previous && index.playlists.length>=LIMITS.playlistCount)throw fault(409,'The playlist limit has been reached.');
      if(!Array.isArray(trackIds) || !trackIds.length || trackIds.length>LIMITS.playlistTracks ||
          trackIds.some(id=>!index.tracks.some(track=>track.id===id)))throw fault(400,'Choose tracks from this guild.');
      const playlist={id:previous?.id || randomUUID(),name:label(name),trackIds:[...trackIds]};
      if(previous)Object.assign(previous,playlist);else index.playlists.push(playlist);
      await this.write(guildId,index);
      return playlist;
    });
  }
  settings(guildId,apply){
    return this.update(guildId,async index=>{
      index.settings=apply(index.settings,index.tracks);
      await this.write(guildId,index);
      return index.settings;
    });
  }
  async load(guildId,trackId,signal,maxSeconds=LIMITS.pcmSeconds){
    const {tracks}=await this.index(guildId);
    const track=tracks.find(item=>item.id===trackId);
    if(!track || track.durationMs>maxSeconds*1000)throw fault(404,'Audio is unavailable in this guild.');
    const bytes=await readRegular(path.join(await this.checkedDir(guildId),track.id+'.pcm'),Math.min(track.bytes,maxSeconds*192000),signal);
    if(bytes.length!==track.bytes || bytes.length%4)throw fault(409,'Stored media size does not match its record.');
    return bytes;
  }
}

module.exports={MusicLibrary,LIMITS,fault,uploadBytes,decodeWithFfmpeg,UPLOAD_BYTES};
