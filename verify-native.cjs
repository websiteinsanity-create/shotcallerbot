const assert = require('node:assert/strict');
for(const name of ['discord.js','@discordjs/voice','@discordjs/opus','@snazzah/davey','@snazzah/davey-linux-x64-gnu','prism-media','dotenv']){
  require(name); console.log('Loaded',name,require.resolve(name));
}
const {OpusEncoder} = require('@discordjs/opus');
const voice = require('@discordjs/voice');
const enc = new OpusEncoder(48000,2);
const pcm = Buffer.alloc(960*2*2);
for(let i=0;i<960;i++){const v=Math.round(8000*Math.sin(i*2*Math.PI*440/48000));pcm.writeInt16LE(v,i*4);pcm.writeInt16LE(v,i*4+2);}
const packet=enc.encode(pcm), decoded=enc.decode(packet);
assert(packet.length>0); assert.equal(decoded.length,pcm.length); assert(decoded.some(v=>v!==0));
console.log('Native Opus round trip PASS',packet.length,decoded.length);
console.log(voice.generateDependencyReport());
console.log(JSON.stringify({node:process.version,abi:process.versions.modules,napi:process.versions.napi,platform:process.platform,arch:process.arch}));
