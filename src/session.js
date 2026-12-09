const {
  ChannelType, PermissionFlagsBits, EmbedBuilder,
  ActionRowBuilder, ButtonBuilder, ButtonStyle,
  UserSelectMenuBuilder
} = require("discord.js");
const { joinVoiceChannel, entersState, VoiceConnectionStatus, createAudioPlayer, createAudioResource, StreamType } = require("@discordjs/voice");
const {MainCaller}=require("./main-caller");
const config = require("./config");
const { Relay } = require("./relay");
const { AudioRouter, prioritySourceIsCurrent } = require("./audio");
const { watchSpeakingFlags } = require("./speakingflags");
const janitor = require("./janitor");
const { randomUUID } = require("node:crypto");

// Discord's user-select menu allows at most 25 choices, so this can go up to 25.
const MAX_ADDITIONAL_CALLERS=16;
const definitiveRejection=error=>[400,401,403,404,429].includes(Number(error.status));
// Discord's audit log can lag behind a channel creation; an operator may only confirm that an
// unconfirmed creation produced nothing after this waiting period.
const PENDING_CONFIRM_MS=60000;
// AUD-1: a relay's voice socket can deliver the PTT key-down before the main client's gateway reports the
// user's move into that relay's channel. Such a hold is kept briefly and applied when the move arrives.
const PENDING_PRIORITY_MS=1500;
const operationConflict=message=>Object.assign(Error(message),{status:409});

class Session {
  // channel: the voice channel that becomes Party 1 ("commandVoice") - the Discord command passes whoever ran
  // it is already standing in (i.member.voice.channel); the HTTP control API passes one picked explicitly,
  // since nobody is "standing" anywhere when a session is started from a web panel instead of Discord.
  // callerId: the dedicated caller to start with, or null/undefined for none. The Discord command passes
  // whoever ran it (unchanged behaviour); the HTTP API passes whatever Guild Hall's own "Shotcaller" picker
  // was explicitly set to - a caller is never inferred, only ever asked for.
  constructor(guild, channel, callerId, count) {
    this.guild=guild; this.commandVoice=channel; this.count=Math.min(12,count);
    // channels[0] is the shotcaller's own channel ("Party 1") — never created or deleted by the bot.
    // createdChannels holds the bot-made Party 2..N channels, deleted on stop if empty.
    // relays[j] is the relay bot sitting in channels[j] — one per party, Party 1 included.
    this.channels=[]; this.createdChannels=[]; this.relays=[]; this.muted=false;
    this.relaySlots=Array.from({length:this.count},(_,index)=>index);
    this.pendingPartyRecoveries=new Map();
    this.dedicated=callerId?new Set([callerId]):new Set();
    this.mainCaller=new MainCaller(callerId);this.paused=false;this.followGeneration=0;this.followSignature=null;this.followRetryAt=0;
    // Additional callers (up to MAX_ADDITIONAL_CALLERS): can push a time-limited callout from ANY party out to every other party.
    // Anyone with the configured role is an additional caller automatically (see isAdditionalCaller);
    // this set is just optional per-game extras on top of that.
    this.additionalCallers=new Set();
    this.callerRoleId=null; this.fetchingMembers=new Set();
    this.calloutOpen=new Map(); this.calloutTimers=new Map();   // button window: userId -> bool / timer
    this.priorityHeld=new Map(); this.priorityTimers=new Map(); // held Push to Talk (Priority) key
    this.pendingPriority=new Map(); // AUD-1: early key-down awaiting the gateway move (userId -> {source,flags,at})
    this.prioritySources=new Map();
    this.bridge=null; this.panelMessage=null; this.main=null;
    this.config=config; this.audio=null;
  }

  cancelStart(){this.startCancelled=true;}
  ensureStarting(){if(this.startCancelled)throw Error("Session start cancelled.");}
  async start({reuseChannels=false}={}){
    this.ensureStarting();
    if(!Number.isInteger(this.count) || this.count<1)throw Error("Choose a positive whole party count.");
    // One relay bot per party, including the shotcaller's own. Check BEFORE creating anything so a
    // shortage of tokens can't leave half-built channels behind.
    if(this.relaySlots.some(slot=>!config.relayTokens[slot])){
      throw new Error(`Need one relay bot per party (including your own): ${this.count} parties but only ${config.relayTokens.length} relay token(s) configured.`);
    }

    const tokens=this.relaySlots.map(slot=>config.relayTokens[slot]);
    if(new Set(tokens).size!==tokens.length || tokens.includes(config.mainToken))throw Error("Main and relay bots must use distinct tokens.");
    const perms=this.commandVoice.permissionsFor?.(this.guild.members.me);
    if(perms && !perms.has(PermissionFlagsBits.ViewChannel))throw Error("Main control bot cannot view the selected voice channel.");
    await this.loadCallers();
    this.ensureStarting();

    if(!reuseChannels){
      this.channels=[this.commandVoice];
      this.createdChannels=[];
      if(this.restoreSpec?.channels?.length){
        for(let index=1;index<this.count;index++){
          const item=this.restoreSpec.channels[index];
          if(!item)continue;
          const channel=await janitor.findVoiceChannel(this.guild,item.id);
          if(!channel && !item.created)throw Error('The original party channel was deleted and cannot be safely replaced.');
          if(channel){
            this.channels[index]=channel;
            if(item.created)this.createdChannels.push(channel);
          }
        }
      }
      if(this.count>1)await this.createPartyChannels();
      this.checkpoint?.();
    }
    this.ensureStarting();

    // Post the callout button in every party's chat (the shotcaller's own channel too — best effort,
    // since that's an existing channel the bot may not be allowed to post in).
    for(const c of reuseChannels || this.restoreSpec?[]:this.channels){
      this.ensureStarting();
      await this.postCallout(c);
    }

    this.ensureStarting();
    for(let j=0;j<this.channels.length;j++){
      const relay=this.createRelay(this.relaySlots[j]);
      this.relays.push(relay); // registered first, so destroy() cleans it up even if login/connect fails
      await this.loginRelay(relay);
      this.ensureStarting();
      await relay.connect(this.channels[j].id,this.guild.id);
      this.ensureStarting();
    }

    await Promise.all(this.relays.map(r=>entersState(r.connection,VoiceConnectionStatus.Ready,20000)));
    this.ensureStarting();
    if(this.relays.some(r=>r.client.isReady?.()===false || r.connection?.state.status!==VoiceConnectionStatus.Ready))throw Error("Not all relays are ready.");
    this.audio=new AudioRouter(this);
    this.wireReceivers();
    this.voiceListener=(before,after)=>this.onVoiceStateUpdate(before,after);
    this.guild.client.on("voiceStateUpdate",this.voiceListener);
    this.followTimer=setInterval(()=>this.syncMainCaller(),1000);this.followTimer.unref?.();
    this.syncMainCaller();
    if(!reuseChannels && this.restoreSpec && this.pendingPartyAdd?.channelId){
      try{await this.addParty();}
      catch(error){
        this.operation?.event('party.recovery.pending',{error,status:'pending'});
        console.warn('[restore] Dynamic party remains pending; existing parties were restored.');
      }
    }
  }

  async postCallout(channel){
    const secs=Math.round(config.calloutAutoOffMs/1000);
    try{
      await channel.send({
        content:`🎙️ Talk normally with your party here.\nAdditional callers (**${config.additionalCallerRoleName}** role): press the button for a ${secs}-second callout to the main caller, or all other parties when no main caller is available. With an Alliance Bridge, only configured Bridge Mains receive callouts unless no Bridge Main is configured.`,
        components:[this.calloutRow()]
      });
    }catch{}
  }

  createRelay(slot){
    return new Relay(config.relayTokens[slot],slot,{
      onFlags:(user,flags,source)=>this.onSpeakingFlags(user,flags,source),
      onPriorityReset:source=>this.clearPrioritySource(source),
      operation:this.operation,
      onVoiceState:(_slot,status,relay)=>this.onRelayState(this.relays.indexOf(relay),status,relay)
    });
  }

  async loginRelay(relay,replacing){
    await relay.login();
    this.ensureStarting();
    if(!relay.client.user?.id || relay.client.user.id===this.guild.client.user.id ||
      this.relays.some(r=>r!==relay && r!==replacing && r.client?.user?.id===relay.client.user.id)){
      throw Error("Each relay must have a distinct bot identity.");
    }
  }

  queuePartyRecovery(channelId){
    const index=this.channels.findIndex(channel=>channel.id===channelId);
    if(index<1 || !this.createdChannels.includes(this.channels[index]) ||
      this.pendingPartyClose?.channelId===channelId)return false;
    const slot=this.relaySlots[index];
    if(!this.pendingPartyRecoveries.has(slot))this.pendingPartyRecoveries.set(slot,{slot,channelId});
    return true;
  }

  async recoverOwnedParty(job){
    const index=this.relaySlots.indexOf(job.slot);
    const previousChannel=this.channels[index];
    if(index<1 || previousChannel?.id!==job.channelId || !this.createdChannels.includes(previousChannel))return;
    if(this.pendingPartyAdd || this.pendingPartyClose ||
      (this.pendingCreate!=null && !(job.reattach && this.pendingCreate===index))){
      throw operationConflict('Complete the pending channel operation before recovering this party.');
    }
    let channel=await janitor.findVoiceChannel(this.guild,job.channelId);
    if(channel && !job.reattach)return; // A stale channel-delete event must never create a replacement.
    if(!channel){
      if(this.pendingCreate!=null)throw operationConflict('The prior channel creation must be reconciled first.');
      const {parentId,overwrites}=await this.partyLayout();
      channel=await this.createWithCheckpoint(index,reason=>this.makePartyChannel(previousChannel.name,parentId,overwrites,reason),replacement=>{
        this.channels[index]=replacement;
        this.createdChannels=this.createdChannels.map(owned=>owned===previousChannel?replacement:owned);
        job.channelId=replacement.id;
        job.reattach=true;
      });
    }else if(this.pendingCreate===index){
      // Discord returned the new ID in this process but checkpointing it failed. Persist that exact ID before reattaching.
      const operation=this.pendingCreateOperation;
      this.pendingCreate=null;this.pendingCreateOperation=null;
      try{this.checkpoint?.();}
      catch(error){this.pendingCreate=index;this.pendingCreateOperation=operation;throw error;}
    }
    janitor.track(channel,this.logicalSessionId);
    // A failed full transport restart has no active transport to preserve. Leave reattachment
    // to its normal retry after this targeted repair restores the durable channel mapping.
    if(this.degraded && this.startCancelled)return {channelId:channel.id,name:channel.name};
    const previousRelay=this.relays[index];
    this.audio?.dropTarget(previousRelay);
    this.audio?.dropReceiver(previousRelay?.connection?.receiver);
    if(previousRelay)this.clearPrioritySource(previousRelay);
    await previousRelay?.destroy();
    const relay=this.createRelay(job.slot);
    try{
      await this.loginRelay(relay,previousRelay);
      await relay.connect(channel.id,this.guild.id);
      if(relay.client.isReady?.()===false || relay.connection?.state.status!==VoiceConnectionStatus.Ready){
        throw Error('The replacement relay is not ready.');
      }
    }catch(error){
      await relay.destroy().catch(cleanup=>{
        this.operation?.event('party.relay.cleanup.failed',{error:cleanup,status:'failed'});
      });
      throw error;
    }
    this.relays[index]=relay;
    this.wireReceiver(index);
    this.followSignature=null;
    this.syncMainCaller();
    this.bridge?.reconcile();
    this.audio?.refreshTargets();
    this.resumeSpeaking();
    await this.postCallout(channel);
    return {channelId:channel.id,name:channel.name};
  }

  onVoiceStateUpdate(before,after){
    if(after?.guild?.id===this.guild.id && before?.channelId!==after.channelId && after.id){
      const userId=after.id;
      const source=this.prioritySources.get(userId);
      // The destination relay may get the first key frame before the main client sees this event.
      // Preserve a hold already tied to the destination, and discard buffered routes from the old source.
      const sourceChannel=source===this.main?this.mainChannelId:source?.channelId;
      if(this.priorityHeld.has(userId) && sourceChannel!==after.channelId)this.clearPriorityUser(userId);
      if(before?.channelId)this.audio?.dropUserSource?.(userId,before.channelId);
      const pending=this.pendingPriority?.get(userId);
      if(pending){
        this.pendingPriority.delete(userId);
        if(Date.now()-pending.at<=PENDING_PRIORITY_MS)this.onSpeakingFlags(userId,pending.flags,pending.source,{deferred:true});
      }
    }
    this.syncMainCaller();
  }

  async restart(){
    if(this.guild.available===false || this.guild.client.isReady?.()===false)throw Error('Discord server is temporarily unavailable.');
    // Resolve every existing slot before shutting audio down. An uncertain or missing ID never causes creation.
    const channels=[];
    for(const channel of this.channels){
      const current=await janitor.findVoiceChannel(this.guild,channel.id);
      if(!current)throw Error('A managed channel is missing. Reconcile the channel before restarting.');
      channels.push(current);
    }
    const createdIds=new Set(this.createdChannels.map(channel=>channel.id));
    try{
      this.music?.stop('restart');
      await this.disconnectTransport();
      this.commandVoice=channels[0];
      this.channels=channels;
      this.createdChannels=channels.filter(channel=>createdIds.has(channel.id));
      this.startCancelled=false;
      await this.start({reuseChannels:true});
      this.degraded=false;
    }catch(error){
      this.degraded=true;
      await this.disconnectTransport().catch(()=>{});
      throw error;
    }
  }

  async addParty(){
    if(this.pendingPartyClose || this.pendingCreate!=null)throw operationConflict('Complete the pending channel operation before creating a party.');
    if(this.guild.available===false || this.guild.client.isReady?.()===false)throw Error('Discord server is temporarily unavailable.');
    const current=this.pendingPartyAdd;
    if(current && !current.channelId){
      throw operationConflict('The previous Discord channel creation is unconfirmed. Reconcile it before creating another party.');
    }
    const usedSlots=new Set(this.relaySlots);
    const usedTokens=new Set(this.relaySlots.map(slot=>config.relayTokens[slot]));
    const slot=current?.slot ?? config.relayTokens.findIndex((token,index)=>
      index<12 && token && token!==config.mainToken && !usedSlots.has(index) && !usedTokens.has(token));
    if(this.count>=12 || slot<0 || usedSlots.has(slot) || !config.relayTokens[slot] ||
      usedTokens.has(config.relayTokens[slot]) || config.relayTokens[slot]===config.mainToken){
      throw operationConflict('No available relay bot can be allocated to another party.');
    }
    if(current && current.index!==this.count)throw operationConflict('The pending party no longer matches this session.');
    const relay=this.createRelay(slot);
    let channel;
    try{
      await this.loginRelay(relay);
      if(current){
        if(this.channels.some(item=>item.id===current.channelId))throw operationConflict('The pending channel already belongs to this session.');
        channel=await janitor.findVoiceChannel(this.guild,current.channelId);
      }
      if(!channel){
        const {parentId,overwrites}=await this.partyLayout();
        const occupiedNames=new Set(this.channels.map(item=>item.name));
        let number=2;
        while(occupiedNames.has(`Party ${number}`))number++;
        const pending={index:this.count,slot,name:current?.name || `Party ${number}`,
          operationId:randomUUID(),channelId:null,requestedAt:Date.now()};
        this.pendingPartyAdd=pending;
        try{this.checkpoint?.();}
        catch(error){this.pendingPartyAdd=current;throw error;}
        try{
          channel=await this.makePartyChannel(pending.name,parentId,overwrites,this.partyCreationReason(pending));
        }catch(error){
          if(definitiveRejection(error)){
            this.pendingPartyAdd=null;
            try{this.checkpoint?.();}
            catch(writeError){this.pendingPartyAdd=pending;throw writeError;}
          }
          throw error;
        }
        this.pendingPartyAdd={...pending,channelId:channel.id};
        this.checkpoint?.();
      }
      janitor.track(channel,this.logicalSessionId);
      await relay.connect(channel.id,this.guild.id);
      if(relay.client.isReady?.()===false || relay.connection?.state.status!==VoiceConnectionStatus.Ready){
        throw Error('The new party relay is not ready.');
      }
      const pending=this.pendingPartyAdd;
      this.channels.push(channel);
      this.createdChannels.push(channel);
      this.relaySlots.push(slot);
      this.relays.push(relay);
      this.count++;
      this.pendingPartyAdd=null;
      try{this.checkpoint?.();}
      catch(error){
        this.channels.pop();
        this.createdChannels.pop();
        this.relaySlots.pop();
        this.relays.pop();
        this.count--;
        this.pendingPartyAdd=pending;
        throw error;
      }
    }catch(error){
      await relay.destroy().catch(cleanup=>{
        this.operation?.event('party.relay.cleanup.failed',{error:cleanup,status:'failed'});
      });
      throw error;
    }
    this.wireReceiver(this.count-1);
    this.followSignature=null;
    this.syncMainCaller();
    this.bridge?.reconcile();
    this.audio?.refreshTargets();
    this.resumeSpeaking();
    await this.postCallout(channel);
    return {channelId:channel.id,name:channel.name};
  }

  partyCreationReason(pending){
    return `Shotcaller party creation ${this.logicalSessionId} / ${pending.operationId}`;
  }

  async reconcilePartyAdd(channelId){
    const pending=this.pendingPartyAdd;
    if(!pending || pending.channelId)throw operationConflict('This party creation does not need channel reconciliation.');
    if(this.channels.some(item=>item.id===channelId))throw operationConflict('The channel already belongs to the session.');
    if(!this.guild.fetchAuditLogs)throw operationConflict('Discord does not expose channel creation ownership for this server.');
    const logs=await this.guild.fetchAuditLogs({type:10,limit:100,user:this.guild.client.user.id});
    const expected=this.partyCreationReason(pending);
    const owned=logs.entries.some(entry=>entry.targetId===channelId && entry.executorId===this.guild.client.user.id && entry.reason===expected);
    if(!owned)throw operationConflict('Discord audit evidence does not confirm ownership of that channel.');
    const channel=await janitor.findVoiceChannel(this.guild,channelId);
    if(!channel)throw operationConflict('The verified channel has already been deleted. Reconcile the pending request with the operator.');
    this.pendingPartyAdd={...pending,channelId};
    this.checkpoint?.();
    return this.addParty();
  }

  // SES-2: resolve an unconfirmed dynamic add whose Discord channel ID is unknown. Audit evidence for the
  // recorded operation reason adopts the channel; without evidence the operator may confirm absence after
  // PENDING_CONFIRM_MS. Nothing is ever deleted here and no second channel is created.
  async auditedChannel(reason){
    if(!this.guild.fetchAuditLogs)return {available:false,channelId:null};
    let logs;
    try{logs=await this.guild.fetchAuditLogs({type:10,limit:100,user:this.guild.client.user.id});}
    catch{return {available:false,channelId:null};}
    const entry=logs.entries.find?.(item=>item.executorId===this.guild.client.user.id && item.reason===reason) ||
      [...(logs.entries.values?.() || [])].find(item=>item.executorId===this.guild.client.user.id && item.reason===reason);
    return {available:true,channelId:entry?.targetId || null};
  }

  async resolvePendingPartyAdd({confirmAbsent=false}={}){
    const pending=this.pendingPartyAdd;
    if(!pending || pending.channelId)throw operationConflict('There is no unconfirmed party creation to resolve.');
    const reason=this.partyCreationReason(pending);
    const evidence=await this.auditedChannel(reason);
    if(evidence.channelId){
      if(this.channels.some(item=>item.id===evidence.channelId))throw operationConflict('The audited channel already belongs to the session.');
      const channel=await janitor.findVoiceChannel(this.guild,evidence.channelId);
      if(channel){
        this.pendingPartyAdd={...pending,channelId:channel.id};
        try{this.checkpoint?.();}catch(error){this.pendingPartyAdd=pending;throw error;}
        return {...await this.addParty(),resolution:'adopted'};
      }
    }else{
      if(confirmAbsent!==true)throw operationConflict(evidence.available
        ?'Discord shows no channel for this operation yet. Confirm absence to abandon it.'
        :'Discord audit evidence is unavailable. Confirm absence to abandon this operation.');
      if(Date.now()-(Number(pending.requestedAt) || 0)<PENDING_CONFIRM_MS){
        throw operationConflict('Wait at least 60 seconds after the failed creation before confirming that no channel exists.');
      }
    }
    this.pendingPartyAdd=null;
    try{this.checkpoint?.();}catch(error){this.pendingPartyAdd=pending;throw error;}
    this.operation?.event('party.add.abandoned',{status:'abandoned',reason,channelId:evidence.channelId});
    console.warn(`[party] Unconfirmed party creation abandoned (${evidence.channelId?'audited channel already deleted':'operator confirmed absence'}): "${reason}".`);
    return {channelId:null,name:pending.name,resolution:evidence.channelId?'deleted':'abandoned'};
  }

  // Ambiguous creations that End cannot clean up (unknown channel ID). They are logged with their audit
  // reason so an operator can find a channel Discord may still have created.
  orphanCandidates(){
    const items=[];
    if(this.pendingPartyAdd && !this.pendingPartyAdd.channelId)items.push({kind:'party-add',name:this.pendingPartyAdd.name,reason:this.partyCreationReason(this.pendingPartyAdd)});
    if(this.pendingCreate!=null)items.push({kind:'channel-create',slot:this.pendingCreate,reason:this.pendingCreateOperation?.reason || null});
    return items;
  }

  // Session controls 2026-12-03 (item 3): an explicit operator action that moves the given users from one staging
  // voice channel into their assigned party channels of THIS session. The assignments come from GuildHub's party
  // plan; this method only executes them, under the same rules as party cleanup (janitor): both ends are verified
  // channels of this guild with the bot's permissions, every user is re-checked right before the move, bots are
  // never moved, nobody outside the staging channel is touched, and a failed move is reported, never replaced by a
  // disconnect. Nothing here runs automatically (not on start, pause, resume or restart).
  async distributePlayers({sourceChannelId,assignments}){
    if(this.pendingPartyAdd || this.pendingPartyClose || this.pendingCreate!=null)throw operationConflict('Complete the pending party operation before moving players.');
    const sessionIds=new Set(this.channels.map(channel=>channel.id));
    let source;
    try{source=await janitor.validateCleanupSource(this.guild,sourceChannelId);}
    catch(error){
      if(error.status)throw error;   // 403: the bot may not move users out of the staging channel
      source=null;                   // not a voice channel of this guild (e.g. a partner guild's channel)
    }
    if(!source)throw Object.assign(Error('The staging voice channel is not available in this server.'),{status:409});
    const plan=new Map();
    for(const item of assignments){
      if(plan.has(item.userId) && plan.get(item.userId)!==item.channelId)plan.set(item.userId,null);   // conflicting entries: never guess
      else plan.set(item.userId,item.channelId);
    }
    const targets=new Map();
    for(const channelId of new Set([...plan.values()].filter(Boolean))){
      if(!sessionIds.has(channelId)){targets.set(channelId,null);continue;}
      try{targets.set(channelId,await janitor.validateDestination(this.guild,channelId,[]));}
      catch(error){targets.set(channelId,{error});}
    }
    const moved=[],skipped=[];
    let unassigned=0;
    const voiceStates=[...(this.guild.voiceStates?.cache?.values?.() || [])].filter(voice=>voice.channelId===source.id);
    for(const voice of voiceStates){
      const member=voice.member || this.guild.members?.cache?.get(voice.id);
      if(member?.user?.bot)continue;                                   // bots are not players and are never counted or moved
      if(!plan.has(voice.id)){unassigned++;continue;}                  // unassigned users stay where they are
    }
    for(const [userId,channelId] of plan){
      const skip=reason=>skipped.push({userId,reason});
      const voice=this.guild.voiceStates?.cache?.get(userId);
      if(!voice || voice.channelId!==source.id){skip('not-in-staging');continue;}
      let member=voice.member || this.guild.members?.cache?.get(userId);
      if(member?.user?.bot){skip('bot');continue;}
      if(!channelId){skip('conflicting-assignment');continue;}
      if(channelId===source.id){skip('already-in-party');continue;}
      const target=targets.get(channelId);
      if(!target){skip('not-in-session');continue;}
      if(target.error){skip(target.error.status===403?'missing-permission':'target-unavailable');continue;}
      if(target.full){skip('target-full');continue;}
      try{
        member=member || await this.guild.members.fetch(userId);
        if(member?.user?.bot){skip('bot');continue;}
        // A user may have left or moved on their own while the plan was being executed.
        if(this.guild.voiceStates?.cache?.get(userId)?.channelId!==source.id){skip('not-in-staging');continue;}
        await member.voice.setChannel(target,'Shotcaller: operator distributed players to their party channels');
        moved.push({userId,channelId});
      }catch{skip('move-failed');}
    }
    return{sourceChannelId:source.id,moved,skipped,unassigned};
  }

  async closeParty(channelId,options){
    if(this.pendingPartyAdd || this.pendingCreate!=null)throw operationConflict('Resolve pending party creation before closing another party.');
    const index=this.channels.findIndex(channel=>channel.id===channelId);
    if(index<1 || !this.createdChannels.includes(this.channels[index]))throw operationConflict('The channel is not a bot-managed party of this session.');
    const requested=typeof options==='string'?{mode:'move',destinationId:options}:options;
    if(!requested || !['move','disconnect'].includes(requested.mode))throw Object.assign(Error('Choose Move Players or Disconnect Players.'),{status:400});
    const {mode}=requested;
    const destinationId=mode==='move'?requested.destinationId || config.partyCloseDestinations?.get(this.guild.id):undefined;
    const existing=this.pendingPartyClose;
    // A pending close for the same channel may be retried with a newly chosen, validated action (SES-7, as SES-6).
    if(existing && existing.channelId!==channelId){
      throw operationConflict('Complete the existing party cleanup before closing another party.');
    }
    if(mode==='move')await janitor.validateDestination(this.guild,destinationId,this.createdChannels.map(channel=>channel.id));
    await janitor.validateCleanupSource(this.guild,channelId);
    this.pendingPartyClose={channelId,mode,...(destinationId?{destinationId}:{})};
    try{this.checkpoint?.();}
    catch(error){this.pendingPartyClose=existing ?? null;throw error;}
    await janitor.cleanupOwned(this.guild,channelId,{mode,destinationId},{id:channelId,created:true});
    const relay=this.relays[index];
    this.audio?.dropTarget(relay);
    this.audio?.dropReceiver(relay?.connection?.receiver);
    await relay?.destroy();
    this.relays.splice(index,1);
    this.channels.splice(index,1);
    this.pendingPartyRecoveries.delete(this.relaySlots[index]);
    this.relaySlots.splice(index,1);
    this.createdChannels=this.createdChannels.filter(channel=>channel.id!==channelId);
    this.count--;
    this.pendingPartyClose=null;
    this.checkpoint?.();
    this.followSignature=null;
    this.syncMainCaller();
    this.bridge?.reconcile();
    this.audio?.refreshTargets();
    return {channelId,mode};
  }

  resumeSpeaking(){
    if(this.startCancelled || !this.audio || this.paused || this.muted)return;
    for(let i=-1;i<this.relays.length;i++){const receiver=i<0?this.main?.receiver:this.relays[i]?.connection?.receiver;
      for(const user of receiver?.speaking?.users?.keys?.() || []){
        if(this.dedicated.has(user) && !this.additionalCallActive(user))this.audio.broadcast(user,i,receiver);
        else if(this.additionalCallActive(user))this.audio.additionalBroadcast(i,user,receiver);
      }
    }
  }
  // Who is listened to where:
  //  - the main bot listens to the shotcaller's own channel (party 1) and relays the dedicated caller from there;
  //  - every relay listens to its own party, so a dedicated caller who has been moved to another party is still
  //    heard by everyone else, and an additional caller's callout is picked up wherever they stand.
  wireReceiver(index){
    const relay=this.relays[index];
    const receiver=relay?.connection?.receiver;
    if(!receiver || this.wiredReceivers?.has(receiver))return;
    this.wiredReceivers ||= new WeakSet();this.wiredReceivers.add(receiver);
    receiver.speaking.on('start',userId=>{
      const currentIndex=this.relays.indexOf(relay);
      if(currentIndex<0 || relay.connection?.receiver!==receiver || relay.connection.state.status!=='ready' || relay.client?.isReady?.()===false)return;
      if(this.dedicated.has(userId) && !this.additionalCallActive(userId))return this.audio.broadcast(userId,currentIndex,receiver);
      if(this.additionalCallActive(userId))this.audio.additionalBroadcast(currentIndex,userId,receiver);
    });
  }
  wireReceivers(){for(let index=0;index<this.relays.length;index++)this.wireReceiver(index);}
  onRelayState(index,status,relay){
    if(index<0 || !this.audio || this.startCancelled)return;
    if(status!=='ready'){
      this.audio.dropTarget(relay);this.audio.dropReceiver(relay.connection?.receiver);
      this.syncMainCaller();this.bridge?.reconcile();this.audio.refreshTargets();return;
    }
    this.wireReceiver(index);this.syncMainCaller();this.audio.refreshTargets();
    const receiver=relay.connection?.receiver;
    for(const user of receiver?.speaking?.users?.keys?.() || []){
      if(this.dedicated.has(user) && !this.additionalCallActive(user))this.audio.broadcast(user,index,receiver);
      else if(this.additionalCallActive(user))this.audio.additionalBroadcast(index,user,receiver);
    }
  }

  setDedicated(ids){
    this.mainCaller.select(ids);this.dedicated=new Set(ids);this.audio?.stopBroadcast();
    for(const id of ids)this.audio?.stopAdditionalFor(id);
    this.followSignature=null;this.syncMainCaller();this.onChanged?.();
  }
  setPaused(value){
    const prior=this.paused;
    this.paused=!!value;
    try{this.onChanged?.();}catch(error){this.paused=prior;throw error;}
    this.mainCaller.pause(this.paused);this.audio?.stop({preserveMusic:true});
    if(this.paused)this.music?.onPaused?.();
    this.clearSpeechWindows();
    this.bridge?.reconcile();
    if(!this.paused){
      this.syncMainCaller();
      const user=this.mainCaller.id;
      for(let i=0;i<this.relays.length;i++){const receiver=this.relays[i].connection?.receiver;if(user && receiver?.speaking?.users?.has(user))this.audio?.broadcast(user,i,receiver);}
      if(user && this.main?.receiver?.speaking?.users?.has(user))this.audio?.broadcast(user,-1,this.main.receiver);
    }
  }
  clearSpeechWindows(){
    for(const map of [this.calloutTimers,this.priorityTimers]){
      for(const timer of map.values())clearTimeout(timer);
      map.clear();
    }
    this.calloutOpen?.clear();
    this.pendingPriority?.clear();
    this.priorityHeld?.clear();
    this.prioritySources?.clear();
  }
  syncMainCaller(){
    if(this.startCancelled || this.paused)return;
    const id=this.mainCaller.id;
    const voice=id?(this.guild.voiceStates?.cache.get(id) || this.guild.members.cache.get(id)?.voice):null;
    const channelId=voice?.channelId || null;
    const index=this.channels.findIndex(c=>c.id===channelId);
    const managed=index>=0;
    const signature=(id || '')+':'+(channelId || '');
    const ready=managed?(this.relays[index]?.connection?.state.status==='ready' && this.relays[index]?.client?.isReady?.()!==false):this.mainChannelId===channelId && this.main?.state.status==='ready';
    this.mainCaller.observe(channelId,!!ready,this.followError || null);
    this.bridge?.reconcile();
    if(signature===this.followSignature && (managed || !channelId || ready || this.followPending || Date.now()<this.followRetryAt))return;
    this.followSignature=signature;this.followRetryAt=Date.now()+5000;
    const generation=++this.followGeneration;this.followPending=false;
    this.audio?.stopBroadcast();this.audio?.dropTarget(this.followTarget);this.followPlayer?.stop(true);const previousMain=this.main;this.main=null;
    this.stopFollowFlags?.();this.stopFollowFlags=null;try{previousMain?.destroy();}catch{}
    this.main=null;this.mainChannelId=null;this.followTarget=null;this.followError=null;
    this.audio?.refreshTargets();
    if(!id || !channelId || managed)return;
    this.followPending=true;
    this.followMain(channelId,generation).catch(error=>{
      if(generation!==this.followGeneration || this.startCancelled)return;
      this.followError=error.message;this.mainCaller.observe(channelId,false,error.message);
      try{this.main?.destroy();}catch{}this.main=null;this.mainChannelId=null;this.followTarget=null;
      console.warn('[main-follow] failed:',error.message);
    }).finally(()=>{if(generation===this.followGeneration)this.followPending=false;});
  }
  async followMain(channelId,generation){
    let timer;let channel;
    try{channel=this.guild.channels.cache.get(channelId) || await Promise.race([this.guild.channels.fetch(channelId),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("Main caller channel lookup timed out.")),3000);})]);}finally{clearTimeout(timer);}
    if(generation!==this.followGeneration || this.startCancelled || this.paused)return;
    if(!channel || channel.type!==ChannelType.GuildVoice)throw Error('Main caller is not in an accessible voice channel.');
    const permissions=channel.permissionsFor?.(this.guild.members.me);
    if(permissions && !permissions.has([PermissionFlagsBits.ViewChannel,PermissionFlagsBits.Connect,PermissionFlagsBits.Speak]))throw Error('Main bot cannot view, connect or speak in the main caller channel.');
    const conn=joinVoiceChannel({channelId,guildId:this.guild.id,adapterCreator:this.guild.voiceAdapterCreator,selfDeaf:false,selfMute:false,group:'shotcaller-main'});
    this.main=conn;this.mainChannelId=channelId;
    conn.on('error',error=>this.operation?.event('main.follow.error',{channelId,error}));
    conn.on('stateChange',(_old,next)=>{if(this.startCancelled || this.main!==conn)return;this.operation?.event('main.follow.state',{channelId,from:_old.status,to:next.status});if(next.status!=='ready'){this.followPlayer?.stop(true);this.audio?.dropTarget(this.followTarget);this.audio?.dropReceiver(conn.receiver);this.mainCaller.observe(channelId,false);this.audio?.refreshTargets();}});
    if(!this.followPlayer){this.followPlayer=createAudioPlayer();this.followPlayer.on('error',error=>console.error('[main-follow] audio:',error.message));}
    conn.subscribe(this.followPlayer);
    await entersState(conn,VoiceConnectionStatus.Ready,20000);
    if(generation!==this.followGeneration || this.startCancelled){try{conn.destroy();}catch{}return;}
    this.followTarget={playOpus:stream=>{if(this.paused || this.main!==conn || conn.state.status!=='ready'){stream.destroy();return;}this.followPlayer.play(createAudioResource(stream,{inputType:StreamType.Opus}));}};
    const stopFlags=watchSpeakingFlags(conn,'main follow '+this.guild.id,
      (user,flags)=>{if(this.main===conn)this.onSpeakingFlags(user,flags,conn);},
      ()=>this.clearPrioritySource(conn));
    this.stopFollowFlags=typeof stopFlags==='function'?stopFlags:null;
    conn.receiver.speaking.on('start',user=>{if(this.main!==conn || conn.state.status!=='ready')return;if(this.additionalCallActive(user))this.audio.additionalBroadcast(-1,user,conn.receiver);else if(this.dedicated.has(user))this.audio.broadcast(user,-1,conn.receiver);});
    this.mainCaller.observe(channelId,true);this.bridge?.reconcile();this.audio?.refreshTargets();
  }

  // Creates Party 2..N. Where they go depends on PARTY_PLACEMENT:
  //  "inplace"  — in the same category as the shotcaller's own channel, with that channel's permissions copied
  //               across, so exactly the people who can see and join the shotcaller's channel can see and join
  //               the parties (and nothing is accidentally opened up to the whole server).
  //  "category" — the old behaviour: a separate "Shotcaller Parties" category, open to everyone.
  async partyLayout(){
    let parentId=null, overwrites;
    if(config.partyPlacement==="category"){
      let cat=this.guild.channels.cache.find(c=>c.type===ChannelType.GuildCategory && c.name===config.partyCategoryName);
      const wantPos=config.partyCategoryPosition;
      if(!cat){
        const channels=await this.guild.channels.fetch();
        cat=channels.find(channel=>channel.type===ChannelType.GuildCategory && channel.name===config.partyCategoryName);
        if(!cat){
          const options={name:config.partyCategoryName,type:ChannelType.GuildCategory,...(wantPos!==null?{position:wantPos}:{})};
          cat=await this.createWithCheckpoint(0,reason=>this.guild.channels.create({...options,reason}));
        }
      }
      parentId=cat.id;
      overwrites=[{id:this.guild.roles.everyone.id,allow:[PermissionFlagsBits.ViewChannel,PermissionFlagsBits.Connect,PermissionFlagsBits.Speak]}];
    }else{
      parentId=this.commandVoice.parentId||null;
      overwrites=[...(this.commandVoice.permissionOverwrites?.cache?.values?.()||[])].map(o=>({id:o.id,type:o.type,allow:o.allow.bitfield,deny:o.deny.bitfield}));
    }

    return {parentId,overwrites};
  }

  async createPartyChannels(){
    if(Array.from({length:this.count-1},(_,index)=>this.channels[index+1]).every(Boolean))return;
    const {parentId,overwrites}=await this.partyLayout();
    for(let i=1;i<this.count;i++){
      if(this.channels[i])continue;
      this.ensureStarting();
      const began=Date.now();
      const c=await this.createWithCheckpoint(i,reason=>this.makePartyChannel(`Party ${i+1}`,parentId,overwrites,reason),channel=>{
        this.channels[i]=channel;
        this.createdChannels.push(channel);
      });
      this.operation?.event("channel.created",{channelId:c.id,relay:i+1,durationMs:Date.now()-began});
      janitor.track(c,this.logicalSessionId);
      this.ensureStarting();
    }
  }

  channelCreationReason(operationId){
    return `Shotcaller channel creation ${this.logicalSessionId} / ${operationId}`;
  }

  // SES-1: every creation records an operation reason before Discord is called, so an ambiguous result can
  // later be matched against the audit log (or consciously abandoned by an operator).
  async createWithCheckpoint(index,create,remember=()=>{}){
    const operationId=randomUUID();
    const operation={operationId,reason:this.channelCreationReason(operationId),requestedAt:Date.now()};
    this.pendingCreate=index;
    this.pendingCreateOperation=operation;
    try{this.checkpoint?.();}
    catch(error){this.pendingCreate=null;this.pendingCreateOperation=null;throw error;}
    let channel;
    try{channel=await create(operation.reason);}
    catch(error){
      // A definitive rejection is safe to retry. A timeout or upstream failure could have created the channel.
      if(definitiveRejection(error)){
        this.pendingCreate=null;this.pendingCreateOperation=null;
        this.checkpoint?.();
      }
      throw error;
    }
    remember(channel);
    this.pendingCreate=null;this.pendingCreateOperation=null;
    try{this.checkpoint?.();}
    catch(error){this.pendingCreate=index;this.pendingCreateOperation=operation;throw error;}
    return channel;
  }

  async resolvePendingCreate({confirmAbsent=false}={}){
    const index=this.pendingCreate,operation=this.pendingCreateOperation;
    if(index==null)throw operationConflict('There is no unconfirmed channel creation to resolve.');
    const evidence=operation?.reason?await this.auditedChannel(operation.reason):{available:false,channelId:null};
    const job=[...this.pendingPartyRecoveries.values()].find(item=>this.relaySlots.indexOf(item.slot)===index);
    const restore=()=>{this.pendingCreate=index;this.pendingCreateOperation=operation;};
    if(evidence.channelId){
      const channel=index>0?await janitor.findVoiceChannel(this.guild,evidence.channelId):null;
      if(channel){
        if(!job || this.channels.some(item=>item.id===channel.id))throw operationConflict('The audited channel cannot be matched to a pending party repair.');
        const previous=this.channels[index];
        this.channels[index]=channel;
        this.createdChannels=this.createdChannels.map(owned=>owned===previous?channel:owned);
        this.pendingCreate=null;this.pendingCreateOperation=null;
        try{this.checkpoint?.();}
        catch(error){restore();this.channels[index]=previous;this.createdChannels=this.createdChannels.map(owned=>owned===channel?previous:owned);throw error;}
        job.channelId=channel.id;job.reattach=true;job.retryAt=0;
        janitor.track(channel,this.logicalSessionId);
        return {channelId:channel.id,name:channel.name,resolution:'adopted'};
      }
    }else{
      if(confirmAbsent!==true)throw operationConflict(evidence.available
        ?'Discord shows no channel for this operation yet. Confirm absence to abandon it.'
        :'Discord audit evidence is unavailable. Confirm absence to abandon this operation.');
      if(Date.now()-(Number(operation?.requestedAt) || 0)<PENDING_CONFIRM_MS){
        throw operationConflict('Wait at least 60 seconds after the failed creation before confirming that no channel exists.');
      }
    }
    this.pendingCreate=null;this.pendingCreateOperation=null;
    try{this.checkpoint?.();}catch(error){restore();throw error;}
    if(job)job.retryAt=0;
    this.operation?.event('channel.create.abandoned',{status:'abandoned',reason:operation?.reason || null,channelId:evidence.channelId});
    console.warn(`[party] Unconfirmed channel creation for slot ${index} abandoned: "${operation?.reason || 'reason not recorded'}".`);
    return {channelId:null,resolution:evidence.channelId?'deleted':'abandoned'};
  }

  async makePartyChannel(name,parentId,overwrites,reason){
    return this.guild.channels.create({name,type:ChannelType.GuildVoice,permissionOverwrites:overwrites,
      ...(parentId?{parent:parentId}:{}),...(reason?{reason}:{})});
  }

  // ---- Additional callers ----

  // Find the caller role and warm the member cache so role checks can be answered instantly while audio is flowing.
  async loadCallers(){
    const want=config.additionalCallerRoleName.toLowerCase();
    const role=this.guild.roles?.cache?.find(r=>r.name.toLowerCase()===want);
    this.callerRoleId=role?.id||null;
    if(!role){
      console.warn(`[callers] no role named "${config.additionalCallerRoleName}" found — only extra callers added by hand will work`);
      return;
    }
    try{ await this.guild.members.fetch(); }
    catch(e){ console.warn(`[callers] couldn't load the full member list (${e.message}) — members are picked up as they speak`); }
    console.log(`[callers] role "${role.name}": ${role.members?.size ?? "?"} member(s) can call out`);
  }

  hasCallerRole(userId){
    if(!this.callerRoleId) return false;
    const member=this.guild.members.cache.get(userId);
    if(!member){
      // Not in the cache yet (e.g. a very large server): fetch them once in the background so the next try works.
      if(!this.fetchingMembers.has(userId)){
        this.fetchingMembers.add(userId);
        this.guild.members.fetch(userId).catch(()=>{}).finally(()=>this.fetchingMembers.delete(userId));
      }
      return false;
    }
    return member.roles.cache.has(this.callerRoleId);
  }

  canCallout(userId){return this.dedicated.has(userId) || this.isAdditionalCaller(userId);}

  // Role holders are additional callers automatically; the manual picker only adds extras on top.
  isAdditionalCaller(userId){
    return this.additionalCallers.has(userId) || this.hasCallerRole(userId);
  }

  // Is this person allowed to be heard by everyone right now? (button window open, or priority key held)
  additionalCallActive(userId){
    if(this.paused || !this.canCallout(userId)) return false;
    if(this.dedicated.has(userId) && (!this.bridge?.desired || this.bridge.paused)) return false; // the primary caller is already handled by the main broadcast
    if(this.bridge?.canUsePriority?.(this.guild.id)===false)return false;
    return this.calloutOpen.get(userId)===true || this.priorityHeld.get(userId)===true;
  }

  stopIfIdle(userId){
    if(!this.additionalCallActive(userId)) {this.audio?.stopAdditionalFor(userId);this.resumeSpeaking();}
  }

  // If someone opens their window while already mid-sentence, start relaying straight away
  // instead of waiting for their next pause.
  startIfSpeaking(userId){
    if(!this.audio || !this.additionalCallActive(userId)) return;
    for(let j=0;j<this.relays.length;j++){
      const receiver=this.relays[j].connection?.receiver;
      if(receiver?.speaking?.users?.has?.(userId)){ this.audio.additionalBroadcast(j,userId,receiver); return; }
    }
    const receiver=this.main?.receiver;
    if(receiver?.speaking?.users?.has?.(userId))this.audio.additionalBroadcast(-1,userId,receiver);
  }

  // Button: opens a window of calloutAutoOffMs, closes itself, or click again to close early.
  toggleCallout(userId){
    if(this.paused || !this.canCallout(userId) || this.bridge?.canUsePriority?.(this.guild.id)===false)return null;
    clearTimeout(this.calloutTimers.get(userId));
    const next=!(this.calloutOpen.get(userId)===true);
    this.calloutOpen.set(userId,next);
    if(next){
      this.music?.onPriority?.();
      if(this.dedicated.has(userId) && this.bridge?.desired)this.audio?.stopBroadcast();
      this.calloutTimers.set(userId,setTimeout(()=>{
        this.calloutOpen.set(userId,false); this.calloutTimers.delete(userId); this.stopIfIdle(userId);
      },this.config.calloutAutoOffMs));
      this.startIfSpeaking(userId);
    }else{
      this.calloutTimers.delete(userId);
      this.stopIfIdle(userId);
    }
    return next;
  }

  // Raw speaking flags from any voice connection. Bit 4 is "priority speaker", which is what Discord's
  // "Push to Talk (Priority)" keybind should set — held key = open line, released = closed.
  // (Unverified until the [flags] log lines have been checked against a real key press.)
  onSpeakingFlags(userId,flags,source,{deferred=false}={}){
    this.lastPrioritySignal={at:Date.now(),userId,flags:Number(flags),authorised:this.canCallout(userId),paused:this.paused};
    if(this.paused || !this.canCallout(userId)) return;
    const held=(Number(flags)&4)!==0;
    const currentSource=this.prioritySources.get(userId);
    if(!held && this.pendingPriority?.get(userId)?.source===source)this.pendingPriority.delete(userId);
    if(held && this.bridge?.canUsePriority?.(this.guild.id)===false)return;
    if(held && prioritySourceIsCurrent && !prioritySourceIsCurrent(this,userId,source)){
      // Only a ready relay or the main follow connection may hold a pending key-down; it is re-checked in full
      // when the gateway move arrives.
      if(!deferred && (this.relays.includes(source) || (source && source===this.main)))this.pendingPriority?.set(userId,{source,flags,at:Date.now()});
      return;
    }
    if(!held && source!==currentSource)return;
    if(held===(this.priorityHeld.get(userId)===true) && (!held || source===currentSource)) return;
    clearTimeout(this.priorityTimers.get(userId));
    this.priorityHeld.set(userId,held);
    console.log(`[callout] ${userId} priority key ${held?"held":"released"}`);
    if(held){
      this.music?.onPriority?.();
      this.prioritySources.set(userId,source);
      if(this.dedicated.has(userId) && this.bridge?.desired)this.audio?.stopBroadcast();
      // Safety net: a lost "released" message must never leave a line stuck open.
      this.priorityTimers.set(userId,setTimeout(()=>{
        this.clearPriorityUser(userId);
      },this.config.calloutAutoOffMs));
      this.startIfSpeaking(userId);
    }else{
      this.clearPriorityUser(userId);
    }
  }

  clearPriorityUser(userId){
    clearTimeout(this.priorityTimers.get(userId));
    this.priorityTimers.delete(userId);
    this.priorityHeld.delete(userId);
    this.prioritySources.delete(userId);
    this.stopIfIdle(userId);
  }

  clearPrioritySource(source){
    for(const [userId,pending] of this.pendingPriority || [])if(pending.source===source)this.pendingPriority.delete(userId);
    for(const [userId,heldSource] of this.prioritySources){
      if(source===heldSource)this.clearPriorityUser(userId);
    }
  }

  calloutRow(){
    const secs=Math.round(this.config.calloutAutoOffMs/1000);
    return new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("callout_toggle").setLabel(`📢 Callout (${secs}s)`).setStyle(ButtonStyle.Success)
    );
  }

  additionalMenu(){
    return new ActionRowBuilder().addComponents(
      new UserSelectMenuBuilder().setCustomId("additional_select").setPlaceholder(`Extra callers for this game, on top of the role (up to ${MAX_ADDITIONAL_CALLERS}) — none to clear`).setMinValues(0).setMaxValues(MAX_ADDITIONAL_CALLERS)
    );
  }

  dedicatedMenu(){
    return new ActionRowBuilder().addComponents(
      new UserSelectMenuBuilder().setCustomId("dedicated_select").setPlaceholder("Pick one main caller — select none to clear").setMinValues(0).setMaxValues(1)
    );
  }

  async disconnectTransport(){
    this.startCancelled=true;this.bridge?.reconcile();
    clearInterval(this.followTimer);if(this.voiceListener)this.guild.client.removeListener("voiceStateUpdate",this.voiceListener);this.followGeneration++;
    this.followPlayer?.stop(true);
    this.stopFollowFlags?.();this.stopFollowFlags=null;
    this.clearSpeechWindows();
    const errors=[],pending=[];
    try{this.audio?.stop();}catch(e){errors.push(e);}
    // Invoke every relay immediately: no slow gateway request delays the next voice disconnect.
    for(const r of this.relays)try{pending.push(Promise.resolve(r.destroy()));}catch(e){errors.push(e);}
    try{if(this.main?.state?.status!=='destroyed')this.main?.destroy();this.main=null;}catch(e){errors.push(e);}
    for(const result of await Promise.allSettled(pending))if(result.status==='rejected')errors.push(result.reason);
    if(errors.length)throw new AggregateError(errors,'Session cleanup failed; retry Stop.');
    this.relays=[];
    this.audio=null;
    this.followTarget=null;
    this.mainChannelId=null;
    this.followSignature=null;
    this.followPending=false;
    this.wiredReceivers=null;
  }

  // A confirmed dynamic-add channel that was never attached is still owned and cleaned up on End.
  pendingOwnedChannelId(){
    const id=this.pendingPartyAdd?.channelId;
    return id && !this.channels.some(channel=>channel.id===id)?id:null;
  }

  async validateEndOptions(options){
    if(!['move','disconnect'].includes(options.mode))throw Object.assign(Error('Choose a valid end mode.'),{status:400});
    const pendingId=this.pendingOwnedChannelId();
    const owned=[...this.createdChannels.map(channel=>channel.id),...(pendingId?[pendingId]:[])];
    if(options.mode==='move'){
      await janitor.validateDestination(this.guild,options.destinationId,owned);
    }
    for(const id of owned){
      await janitor.validateCleanupSource(this.guild,id);
    }
  }

  async destroy({preserveChannels=false,endOptions=null}={}){
    if(endOptions)await this.validateEndOptions(endOptions);
    this.music?.stop('destroy');
    await this.disconnectTransport();
    if(preserveChannels)return;
    for(const channel of this.createdChannels){
      if(endOptions)await janitor.cleanupOwned(this.guild,channel.id,endOptions,{id:channel.id,created:true});
      else await janitor.retire(channel,this.logicalSessionId);
    }
    const pendingId=this.pendingOwnedChannelId();
    if(pendingId){
      if(endOptions)await janitor.cleanupOwned(this.guild,pendingId,endOptions,{id:pendingId,created:true});
      else{const channel=await janitor.findVoiceChannel(this.guild,pendingId);if(channel)await janitor.retire(channel,this.logicalSessionId);}
    }
    this.channels=[];
    this.createdChannels=[];
  }

  panel(){
    const secs=Math.round(config.calloutAutoOffMs/1000);
    const parties=this.channels.map((c,i)=>{
      const humans=c.members ? [...c.members.values()].filter(m=>!m.user?.bot).length : 0;
      return `**Party ${i+1}**${i===0?" (you)":""} <#${c.id}> — ${humans} connected`;
    }).join("\n");
    const names=set=>[...set].map(id=>`<@${id}>`).join(", ");
    const e=new EmbedBuilder().setTitle("📣 Shotcaller Panel")
      .setDescription(`${parties}\n\nThe main caller is heard by every other party. Anyone with the **${config.additionalCallerRoleName}** role can call out to the main caller, or all other parties when the main caller is unavailable (button in each party's chat, ${secs}s).`)
      .addFields(
        {name:"Audio",value:this.muted?"🔇 Muted":"🔊 Active",inline:true},
        {name:"Dedicated",value:this.dedicated.size?names(this.dedicated):"None (PTT-Prio to all parties)",inline:true},
        {name:"Additional callers",value:[this.callerRoleId?`<@&${this.callerRoleId}> role`:`⚠️ role "${config.additionalCallerRoleName}" not found`,...(this.additionalCallers.size?[`+ extras: ${names(this.additionalCallers)}`]:[])].join("\n"),inline:true},
        {name:"Bridge",value:this.bridge?.desired?this.bridge.state:"Off",inline:true}
      );
    const buttons=new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("mute").setLabel(this.muted?"Unmute":"Mute").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("dedicated").setLabel("Dedicated").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("additional_setup").setLabel("Extra Callers").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("bridge").setLabel(this.bridge?.desired?"End Bridge":"Bridge").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("stop").setLabel("Stop").setStyle(ButtonStyle.Danger)
    );
    return {embeds:[e],components:[buttons]};
  }
}
module.exports={Session,MAX_ADDITIONAL_CALLERS};
