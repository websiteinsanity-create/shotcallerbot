'use strict';
// AUD-2 (audit 2026-11-26): with music enabled, an upload must not block the 20 ms voice clock with
// large synchronous work on the main thread (JSON parse, base64 validation/decoding, PCM concatenation).
// Music stays disabled in production (config.musicEnabled is hard-coded false); this tests the code path.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {execFileSync}=require('node:child_process');
const FFMPEG='/usr/local/bin/ffmpeg';

function wav(seconds){
  const data=48000*4*seconds,bytes=Buffer.alloc(44+data);
  bytes.write('RIFF',0);bytes.writeUInt32LE(bytes.length-8,4);bytes.write('WAVEfmt ',8);
  bytes.writeUInt32LE(16,16);bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(2,22);
  bytes.writeUInt32LE(48000,24);bytes.writeUInt32LE(192000,28);bytes.writeUInt16LE(4,32);bytes.writeUInt16LE(16,34);
  bytes.write('data',36);bytes.writeUInt32LE(data,40);
  for(let o=44;o<bytes.length;o+=2)bytes.writeInt16LE((o*7)%2000-1000,o);
  return bytes;
}
// Records the largest input each hot synchronous primitive sees on the main thread.
function spy(t){
  const seen={parse:0,concat:0,base64:0};
  const parse=JSON.parse,concat=Buffer.concat,from=Buffer.from;
  JSON.parse=function(text,...rest){seen.parse=Math.max(seen.parse,String(text).length);return parse.call(this,text,...rest);};
  Buffer.concat=function(list,length){const total=length ?? list.reduce((n,b)=>n+b.length,0);seen.concat=Math.max(seen.concat,total);return concat.call(this,list,length);};
  Buffer.from=function(value,encoding,...rest){if(encoding==='base64')seen.base64=Math.max(seen.base64,String(value).length);return from.call(this,value,encoding,...rest);};
  const restore=()=>{JSON.parse=parse;Buffer.concat=concat;Buffer.from=from;};
  t.after(restore);
  return {seen,restore};
}

test('AUD-2: a large music upload body is parsed and its base64 decoded off the main thread',async t=>{
  const {parseMusicBody}=require('../src/api');
  assert.equal(typeof parseMusicBody,'function');
  const bytes=wav(20);
  const raw=Buffer.from(JSON.stringify({action:'upload',name:'Long',format:'wav',base64:bytes.toString('base64')}));
  const {seen,restore}=spy(t);
  const body=await parseMusicBody(raw);
  restore();
  assert.equal(body.action,'upload');assert.equal(body.base64,undefined);
  const {UPLOAD_BYTES}=require('../src/music-library');
  assert.ok(Buffer.isBuffer(body[UPLOAD_BYTES]) && body[UPLOAD_BYTES].equals(bytes));
  assert.ok(seen.parse<65536,`main thread parsed ${seen.parse} characters`);
  assert.ok(seen.base64<65536,`main thread decoded ${seen.base64} base64 characters`);
  await assert.rejects(parseMusicBody(Buffer.from(JSON.stringify({action:'upload',base64:'@'.repeat(70000)}))),{status:400});
  await assert.rejects(parseMusicBody(Buffer.from('['+' '.repeat(70000)+']')),{status:400});
});

test('AUD-2: the decoder streams PCM to storage without concatenating it on the main thread',{skip:!fs.existsSync(FFMPEG)},async t=>{
  const {MusicLibrary,UPLOAD_BYTES}=require('../src/music-library');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'audit-aud2-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const source=path.join(dir,'in.wav');fs.writeFileSync(source,wav(30));
  const ogg=path.join(dir,'in.ogg');
  execFileSync(FFMPEG,['-hide_banner','-loglevel','error','-i',source,'-c:a','libvorbis','-q:a','2',ogg]);
  const input=fs.readFileSync(ogg);
  const library=new MusicLibrary({dataDir:dir,decoderPath:FFMPEG});
  const {seen,restore}=spy(t);
  const track=await library.upload('111111111111111111',{name:'Ogg',format:'ogg',[UPLOAD_BYTES]:input});
  restore();
  assert.ok(track.bytes>48000*4*29,`decoded ${track.bytes} bytes`);
  assert.ok(seen.concat<1024*1024,`main thread concatenated ${seen.concat} bytes`);
  const stored=fs.statSync(path.join(dir,'music-library','111111111111111111',track.id+'.pcm')).size;
  assert.equal(stored,track.bytes);
  // A base64 body still works and is validated exactly as before.
  await assert.rejects(library.upload('111111111111111111',{name:'Bad',format:'ogg',base64:'%%%%'}),{status:400});
});
