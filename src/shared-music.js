'use strict';

const {musicFrames}=require('./music-assets');

// The Bridge owns authority, and each local Session owns its existing player.
// Shared music only fans a bounded local asset out to those two mixer targets.
class SharedMusic {
  constructor({getTargets,allowed,ducking,onFailure}){
    this.getTargets=getTargets;
    this.allowed=allowed;
    this.ducking=ducking;
    this.onFailure=onFailure;
    this.active=null;
  }
  stop(reason='stopped'){
    const operation=this.active;
    if(!operation)return;
    this.active=null;
    operation.abort.abort();
    for(const {cut} of operation.outputs)cut?.(reason);
    operation.finished?.(reason);
  }
  onPriority(){
    for(const {mixer} of this.active?.outputs || [])mixer.flushOptionalForPriority?.();
  }
  async start(_feature,_entrant,_isCurrent,{trigger,load,finished,filter}={}){
    if(this.active || trigger!=='manual' || typeof load!=='function' || !this.allowed())return false;
    const operation={trigger,abort:new AbortController(),outputs:[],finished};
    this.active=operation;
    try{
      const pcm=await load(operation.abort.signal);
      if(this.active!==operation || !this.allowed())return false;
      const targets=this.getTargets();
      if(!targets || targets.length!==2 || targets[0].mixer===targets[1].mixer)return false;
      let remaining=targets.length;
      for(const output of targets){
        const nextFrame=musicFrames(pcm,1);
        output.cut=output.mixer.playOptional({
          nextFrame:()=>{
            if(!this.allowed() || !output.current()){this.stop('shared-route-lost');return null;}
            return filter?filter(nextFrame):nextFrame();
          },
          ducking:voiced=>this.ducking(voiced),
          cutOutput:output.cutOutput,
          onStop:reason=>{
            if(this.active!==operation)return;
            if(reason!=='finished'){this.stop(reason);return;}
            if(--remaining===0){this.active=null;finished?.('finished');}
          }
        });
        if(!output.cut)return false;
        operation.outputs.push(output);
      }
      return true;
    }catch{
      if(this.active===operation && !operation.abort.signal.aborted)this.onFailure?.();
      return false;
    }finally{
      if(this.active===operation && operation.outputs.length!==2)this.stop('shared-playback-unavailable');
    }
  }
}

module.exports={SharedMusic};
