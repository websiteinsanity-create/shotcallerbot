'use strict';
const {PassThrough}=require('node:stream');
// 48 kHz stereo, 20ms frames. Bounded queues drop old speech instead of adding latency.
class VoiceMixer {
 constructor({encoder,play,setIntervalFn=setInterval,clearIntervalFn=clearInterval,bufferMs=0}){this.bufferFrames=Math.round(bufferMs/20);this.maxQueue=Math.max(3,this.bufferFrames+1);this.stats={frames:0,droppedFrames:0,underruns:0,maxQueueFrames:0,bufferMs};this.encoder=encoder;this.play=play;this.sources=new Map();this.optional=null;this.timer=null;this.output=null;this.setInterval=setIntervalFn;this.clearInterval=clearIntervalFn;}
 // AUD-4: a mixer can change owner (bridge <-> local router). The jitter buffer follows the current owner;
 // sources already queued keep their frames but are trimmed to the new bound.
 setBufferMs(bufferMs){
   const frames=Math.round(bufferMs/20);
   if(frames===this.bufferFrames)return;
   this.bufferFrames=frames;this.maxQueue=Math.max(3,frames+1);this.stats.bufferMs=bufferMs;
   for(const source of this.sources.values()){
     while(source.queue.length>this.maxQueue){source.queue.shift();this.stats.droppedFrames++;}
     if(frames===0)source.primed=true;
   }
 }
 add(id){
   if(this.sources.has(id) && !this.sources.get(id).ended)return;
   if(this.optional && !this.optional.ducking)this.stop('speech');
   if(this.optional?.ducking && !this.sources.size){
     // Only music has been queued at this point. Voice can use the next slot.
     while(this.output?.readableLength && this.output.read()!==null){}
   }
   this.sources.set(id,{queue:[],ended:false,primed:this.bufferFrames===0});
   if(!this.timer)this.startOutput();
 }
 startOutput(){
   const output=new PassThrough({objectMode:true});
   this.output=output;
   output.on('error',()=>{if(this.output===output)this.stop('output-error');});
   output.on('close',()=>{if(this.output===output && this.optional)this.stop('output-closed');});
   this.play(output);
   this.timer=this.setInterval(()=>{try{this.tick();}catch(error){
     if(!this.optional)console.error('[audio] mix failed:',error.message);
     this.stop('encode-failed');
   }},20);
 }
 playOptional({nextFrame,onStop,cutOutput,ducking}){
   if((this.sources.size && !ducking) || this.optional)return null;
   const optional={nextFrame,onStop,cutOutput,ducking,drainTicks:0,gain:1};
   this.optional=optional;
   if(!this.timer){
     try{this.startOutput();}catch{this.stopOptional('output-failed');return null;}
   }
   if(this.output?.destroyed){this.stopOptional('output-failed');return null;}
   return reason=>{if(this.optional===optional)this.stopOptional(reason);};
 }
 stopOptional(reason){
   const optional=this.optional;
   if(!optional)return;
   if(!this.sources.size){this.stop(reason);return;}
   this.optional=null;
   try{optional.onStop?.(reason);}catch{}
 }
 flushOptionalForPriority(){
   if(this.optional?.ducking && !this.sources.size){
     while(this.output?.readableLength && this.output.read()!==null){}
   }
 }
 push(id,pcm){const s=this.sources.get(id);if(!s)return;for(let offset=0;offset+3840<=pcm.length;offset+=3840){s.queue.push(pcm.subarray(offset,offset+3840));if(s.queue.length>this.maxQueue){s.queue.shift();this.stats.droppedFrames++;}this.stats.maxQueueFrames=Math.max(this.stats.maxQueueFrames,s.queue.length);}}
 end(id){const s=this.sources.get(id);if(s)s.ended=true;}
 remove(id){this.sources.delete(id);if(!this.sources.size && !this.optional)this.stop();}
 tick(){
 if(this.optional && !this.optional.ducking){
   const optional=this.optional;
   const frame=optional.nextFrame();
   if(this.optional!==optional)return;
   if(!frame){
     if(this.output.readableLength && optional.drainTicks++<3)return;
     this.stop('finished');
     return;
   }
   if(frame.length!==3840){this.stop('invalid-frame');return;}
   if(this.output && !this.output.destroyed && this.output.readableLength<3 && this.output.writableLength<3)this.output.write(this.encoder.encode(frame));
   return;
 }
 const frames=[];for(const [id,s] of this.sources){if(!s.primed && (s.queue.length>=this.bufferFrames || s.ended))s.primed=true;if(s.primed && s.queue.length)frames.push(s.queue.shift());else if(s.ended)this.sources.delete(id);else if(s.primed)this.stats.underruns++;}
 let music, gain=0;
 const optional=this.optional;
 if(optional){
   try{
     music=optional.nextFrame();
     if(this.optional!==optional)music=null;
     else if(!music || music.length!==3840){
       if(!music && !this.sources.size && this.output?.readableLength && optional.drainTicks++<3)return;
       this.stopOptional(music?'invalid-frame':'finished');
       music=null;
     }else{
       const target=Math.min(1,Math.max(0,optional.ducking(frames.length>0 || this.sources.size>0)));
       optional.gain=target<optional.gain ? target : Math.min(target,optional.gain+0.08);
       gain=optional.gain;
     }
   }catch{
     this.stopOptional('music-failed');
     music=null;
   }
 }
 if(!this.sources.size && !frames.length && !music){if(this.timer)this.stop();return;}
 this.stats.frames++;const mixed=Buffer.alloc(3840);for(let i=0;i<3840;i+=2){
   let voice=0;for(const frame of frames)voice+=frame.readInt16LE(i);
   voice=Math.max(-32768,Math.min(32767,voice));
   const sample=music && gain?Math.round(music.readInt16LE(i)*gain):0;
   const musicHeadroom=voice>0?32767-voice:voice<0?32768+voice:32767;
   // Mixed audio can consume spare headroom without reducing voice gain.
   mixed.writeInt16LE(voice+Math.max(-musicHeadroom,Math.min(musicHeadroom,sample)),i);
 }
 if(this.output && !this.output.destroyed && this.output.writableLength<3)this.output.write(this.encoder.encode(mixed));
 }
 stop(reason='stopped'){
   if(this.timer)this.clearInterval(this.timer);
   this.timer=null;this.sources.clear();
   const output=this.output, optional=this.optional;
   this.output=null;this.optional=null;
   if(optional && reason!=='finished'){
     try{optional.cutOutput?.(output);}catch{}
   }
   output?.destroy();
   try{optional?.onStop?.(reason);}catch{}
 }
}
module.exports={VoiceMixer};
