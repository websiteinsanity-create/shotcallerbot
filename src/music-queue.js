'use strict';

const {fault,LIMITS}=require('./music-library');
const silent=Buffer.alloc(3840);

class MusicQueue{
  constructor(music,library,guildId){
    this.music=music;
    this.library=library;
    this.guildId=guildId;
    this.items=[];
    this.repeat='off';
    this.current=null;
    this.paused=false;
    this.channelId=null;
    this.generation=0;
  }
  snapshot(){
    return {tracks:[...this.items],current:this.current,repeat:this.repeat,paused:this.paused,channelId:this.channelId};
  }
  enqueue(ids){
    if(this.items.length+ids.length>LIMITS.queueTracks)throw fault(409,'The queue is full.');
    this.items.push(...ids);
  }
  shuffle(random=Math.random){
    for(let index=this.items.length-1;index>0;index--){
      const other=Math.floor(random()*(index+1));
      [this.items[index],this.items[other]]=[this.items[other],this.items[index]];
    }
  }
  stop(){
    this.generation++;
    this.current=null;
    this.paused=false;
    if(this.music.active?.trigger==='manual' || this.music.active?.trigger==='pause')this.music.stop('operator-stop');
  }
  pause(){
    if(!this.current || this.music.active?.trigger!=='manual')throw fault(409,'No manually started track is playing.');
    this.paused=true;
  }
  async skip(){
    if(!this.current)throw fault(409,'No current track to skip.');
    const channelId=this.channelId,trigger=this.music.active?.trigger || 'manual';
    this.stop();
    return this.play(channelId,undefined,trigger);
  }
  async play(channelId,trackId,trigger='manual'){
    if(this.music.active){
      if(this.current && this.paused && !trackId && channelId===this.channelId && trigger==='manual'){
        this.paused=false;
        return true;
      }
      return false;
    }
    const selected=trackId || this.items.shift();
    if(!selected)return false;
    const generation=++this.generation;
    this.current=selected;
    this.channelId=channelId;
    this.paused=false;
    const started=await this.music.start({channelId,volume:1},undefined,undefined,{
      trigger,
      load:signal=>this.library.load(this.guildId,selected,signal),
      filter:nextFrame=>this.paused?silent:nextFrame(),
      finished:reason=>{
        if(generation!==this.generation)return;
        this.current=null;
        this.paused=false;
        if(reason!=='finished' || trigger!=='manual')return;
        if(this.repeat==='all' && this.items.length<LIMITS.queueTracks)this.items.push(selected);
        void this.play(channelId,this.repeat==='one'?selected:undefined).catch(()=>{});
      }
    });
    if(!started && generation===this.generation){
      this.current=null;
      if(!trackId && this.items.length<LIMITS.queueTracks)this.items.unshift(selected);
    }
    return started;
  }
}

module.exports={MusicQueue};
