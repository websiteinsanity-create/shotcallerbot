const {
  Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder,
  ActionRowBuilder, StringSelectMenuBuilder, ModalBuilder,
  TextInputBuilder, TextInputStyle, ButtonBuilder, ButtonStyle, PermissionFlagsBits
} = require("discord.js");
const http=require("http");
const config=require("./config");
const {Session,MAX_ADDITIONAL_CALLERS}=require("./session");
const {preflight}=require("./preflight");
const {createOperation}=require("./operations");
const janitor=require("./janitor");
const {canUse,canBridge}=require("./permissions");
const {handleApi}=require("./api");
const lastchannel=require("./lastchannel");
const {activeSession,reserveStart,completeStart,stopSession,restartSession,queuePartyRecovery}=require("./lifecycle");
const {createMusicControl}=require("./optional-playback");

if(!config.mainToken||!config.clientId) throw new Error("Set MAIN_BOT_TOKEN and CLIENT_ID in .env");

// Safety net: a Discord API hiccup (rate limit, expired interaction token, network blip) must never
// take down the whole bot and every active session with it. Log it and keep running.
process.on("unhandledRejection",e=>console.error("Unhandled rejection (bot kept running):",e));
process.on("uncaughtException",e=>console.error("Uncaught exception (bot kept running):",e));

const client=new Client({intents:[
  GatewayIntentBits.Guilds,GatewayIntentBits.GuildMembers,GatewayIntentBits.GuildVoiceStates
]});
const sessions=new Map();
const {Runtime}=require('./runtime');
const runtime=new Runtime(sessions,client,{...config,forwardRuntime:true});
const musicConfigs=new Map(); // Do not activate older autoplay or entrance configurations in this release.
const music=createMusicControl(sessions,musicConfigs,console.warn,{
  dataDir:config.dataDir,enabled:config.musicEnabled,decoderPath:config.musicDecoderPath,guildScope:config.musicGuildId,manualOnly:true
});
sessions.music=music;

const command=new SlashCommandBuilder()
  .setName("shotcaller").setDescription("Shotcaller control")
  .addSubcommand(s=>s.setName("start").setDescription("Start a Shotcaller session"))
  .addSubcommand(s=>s.setName("restart").setDescription("Reconnect the active session while keeping its channels"))
  .addSubcommand(s=>s.setName("stop").setDescription("Stop the active Shotcaller session and clean up party channels"));
if (config.musicEnabled && [...musicConfigs.values()].some(value=>value.waitingRoom)) {
  command.addSubcommand(s=>s.setName("music-start").setDescription("Play the configured waiting-room clip"));
  command.addSubcommand(s=>s.setName("music-stop").setDescription("Stop waiting-room playback"));
}

function stopChoices(s){return {content:'Stop this internal session:',ephemeral:true,components:[new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId('bridge-stop:keep:'+s.sessionId).setLabel('Keep Bridge Waiting').setStyle(ButtonStyle.Secondary),
  new ButtonBuilder().setCustomId('bridge-stop:end:'+s.sessionId).setLabel('End Alliance Bridge').setStyle(ButtonStyle.Danger))]};}
async function register(){
  const rest=new REST({version:"10"}).setToken(config.mainToken);
  const route=config.devGuildId?Routes.applicationGuildCommands(config.clientId,config.devGuildId):Routes.applicationCommands(config.clientId);
  await rest.put(route,{body:[command.toJSON()]});
}

client.once("ready",async()=>{
  console.log(`Shotcaller ${require("../package.json").version} online as ${client.user.tag}; Node ${process.version}`);
  await register().catch(()=>console.warn("[commands] Discord command registration failed."));
  await runtime.start();
  // Tidy up after any earlier run that stopped or restarted before it could clean its channels.
  for(const guild of client.guilds.cache.values()) {
    // A quarantined (invalid) saved session cannot prove which channels it owns: leave that guild untouched.
    if (runtime.quarantined(guild.id)) { console.warn(`[cleanup] ${guild.id}: saved session is quarantined; startup sweep skipped.`); continue; }
    const saved = runtime.saved.sessions[guild.id];
    const protectedIds=saved?.channels?.flatMap(channel=>channel ? [channel.id] : []) || [];
    if (saved?.pendingPartyAdd?.channelId) protectedIds.push(saved.pendingPartyAdd.channelId);
    await janitor.sweep(guild,protectedIds).catch(e=>console.warn("[cleanup] startup sweep failed:",e.message));
  }
});
// After a session stops, occupied party channels are deleted the moment the last person leaves.
client.on("voiceStateUpdate",(o,n)=>{ janitor.onVoiceUpdate(o,n).catch(e=>console.error("[cleanup]",e)); });
if (config.musicEnabled) {
  client.on("voiceStateUpdate",(o,n)=>{ Promise.resolve(music.onVoiceState(o,n)).catch(()=>console.warn("[music] Voice update failed.")); });
  client.on("shardDisconnect",(_event,id)=>music.shardInterrupted(id));
  client.on("shardReconnecting",id=>music.shardInterrupted(id));
  client.on("shardResume",id=>music.shardReady(id));
  client.on("shardReady",id=>music.shardReady(id));
}
client.on("channelDelete",ch=>{
  if(ch.guild?.id)queuePartyRecovery(sessions,ch.guild.id,ch.id);
  janitor.forget(ch);
});

client.on("interactionCreate",async i=>{
  try{
    if(i.isChatInputCommand()){
      const sub=i.options.getSubcommand();

      if (sub === "music-start" || sub === "music-stop") {
        if (!canUse(i.member)) return i.reply({ content: "You need Shotcaller permissions.", ephemeral: true });
        await i.deferReply({ ephemeral: true });
        const started = sub === "music-start";
        const ok = await music.waiting(i.guildId, started);
        return i.editReply({ content: ok ? (started ? "Waiting-room clip started." : "Waiting-room playback stopped.")
          : "Waiting-room playback is unavailable in the current session." });
      }

      if (sub === "restart") {
        if (!canUse(i.member)) return i.reply({ content: "You need Shotcaller permissions.", ephemeral: true });
        const session = activeSession(sessions, i.guildId);
        if (!session) return i.reply({ content: "No session is ready to restart.", ephemeral: true });
        await i.deferReply({ ephemeral: true });
        await restartSession(sessions, i.guildId, session.sessionId);
        const current = activeSession(sessions, i.guildId);
        return i.editReply({ content: current?.degraded
          ? "The session's channels were kept. Some connections still need recovery."
          : "Shotcaller restart completed. The session's channels were kept." });
      }

      if(sub==="stop"){
        const s=sessions.get(i.guildId);
        if(!s) return i.reply({content:"No active Shotcaller session to stop.",ephemeral:true}).catch(e=>console.error(e));
        if(!canUse(i.member)) return i.reply({content:"You need the Shotcaller, Officer, Leader or Administrator permission.",ephemeral:true}).catch(e=>console.error(e));
        if(runtime.bridge?.desired && runtime.bridge.belongs(i.guildId))return i.reply(stopChoices(s));
        stopSession(sessions,i.guildId,s.sessionId);
        await i.reply({content:"Stopping Shotcaller. Empty party channels are deleted now; any with people still in them are deleted as soon as they empty.",ephemeral:true}).catch(e=>console.error(e));
        try{ await s.panelMessage?.edit({content:"Shotcaller stopped.",embeds:[],components:[]}); }catch{}
        return;
      }

      if(!canUse(i.member)) return i.reply({content:"You need the Shotcaller, Officer, Leader or Administrator permission.",ephemeral:true}).catch(e=>console.error(e));
      if(!i.member.voice.channel) return i.reply({content:"Join a voice channel first.",ephemeral:true}).catch(e=>console.error(e));
      if(sessions.has(i.guildId)) return i.reply({content:"A Shotcaller session is already active.",ephemeral:true}).catch(e=>console.error(e));
      const menu=new StringSelectMenuBuilder().setCustomId("mode").setPlaceholder("Choose a mode").addOptions(
        {label:"GvG — 8 parties",value:"8"},
        {label:"Full Guild — 12 parties",value:"12"},
        {label:"Bridge — 8 parties",value:"bridge"},
        {label:"Custom — 1 to 12",value:"custom"}
      );
      return i.reply({content:"Choose a mode:",components:[new ActionRowBuilder().addComponents(menu)],ephemeral:true}).catch(e=>console.error(e));
    }

    if(i.isStringSelectMenu() && i.customId==="mode"){
      if(i.values[0]==="custom"){
        const modal=new ModalBuilder().setCustomId("custom_count").setTitle("Custom Shotcaller");
        const input=new TextInputBuilder().setCustomId("count").setLabel("Number of parties (1–12)").setStyle(TextInputStyle.Short).setRequired(true).setMinLength(1).setMaxLength(2).setPlaceholder("8");
        return i.showModal(modal.addComponents(new ActionRowBuilder().addComponents(input))).catch(e=>console.error(e));
      }
      const count=i.values[0]==="bridge"?8:Number(i.values[0]);
      return startSession(i,count,i.values[0]==="bridge");
    }

    if(i.isModalSubmit() && i.customId==="custom_count"){
      const n=Number(i.fields.getTextInputValue("count"));
      if(!Number.isInteger(n)||n<1||n>12) return i.reply({content:"Enter a whole number from 1 to 12.",ephemeral:true}).catch(e=>console.error(e));
      return startSession(i,n,false);
    }

    if(i.isButton() && i.customId.startsWith('bridge-stop:')){
      if(!canUse(i.member))throw Error('No permission.');
      const [,choice,id]=i.customId.split(':');stopSession(sessions,i.guildId,id,choice);
      return i.update({content:'Shotcaller stopping.',components:[]});
    }
    const s=activeSession(sessions,i.guildId);
    if(!s) return;

    if(i.isButton() && i.customId==="callout_toggle"){
      if(!s.canCallout(i.user.id)) return i.reply({content:`You need the ${config.additionalCallerRoleName} role to make callouts.`,ephemeral:true}).catch(e=>console.error(e));
      const on=s.toggleCallout(i.user.id);
      const secs=Math.round(config.calloutAutoOffMs/1000);
      return i.reply({content:on?`📢 Callout is open for ${secs}s. During an Alliance Bridge it reaches configured Bridge Mains; only with no configured Bridge Main does it reach all other parties. Without a bridge it follows the internal session routing. It closes itself automatically, or click again to close it early.`:"🔇 Callout closed.",ephemeral:true}).catch(e=>console.error(e));
    }

    if(!canUse(i.member)) return i.reply({content:"No permission.",ephemeral:true}).catch(e=>console.error(e));

    if(i.isButton()){
      if(i.customId==="mute"){s.muted=!s.muted;if(s.muted)s.audio?.stop();}
      if(i.customId==="dedicated") return i.reply({content:"Choose the dedicated caller(s):",components:[s.dedicatedMenu()],ephemeral:true}).catch(e=>console.error(e));
      if(i.customId==="additional_setup") return i.reply({content:`Optional: add up to ${MAX_ADDITIONAL_CALLERS} extra callers for this game, on top of everyone with the ${config.additionalCallerRoleName} role. (Choosing here replaces the extras list; pick none to clear it.)`,components:[s.additionalMenu()],ephemeral:true}).catch(e=>console.error(e));
      if(i.customId==="bridge"){
        if(!canBridge(i.member)) return i.reply({content:"Officer/Leader/Admin required.",ephemeral:true}).catch(e=>console.error(e));
        if(!runtime.bridge?.belongs(i.guildId))throw Error('Configure INSANITY_GUILD_ID and ALLIANCE_GUILD_ID.');
        runtime.bridge.configure(i.guildId,runtime.bridge.desired?'end':'start');
      }
      if(i.customId==="stop"){
        if(runtime.bridge?.desired && runtime.bridge.belongs(i.guildId))return i.reply(stopChoices(s));
        stopSession(sessions,i.guildId,s.sessionId);
        await i.update({content:"Shotcaller stopped. Empty party channels are deleted now; any with people still in them go as soon as they empty.",embeds:[],components:[]}).catch(e=>console.error(e));
        return;
      }
    }

    if(i.isUserSelectMenu() && i.customId==="dedicated_select"){
      s.setDedicated(i.values);
      const msg=s.dedicated.size?`Dedicated caller(s) set to ${[...s.dedicated].map(id=>`<@${id}>`).join(", ")}.`:"Main caller cleared — authorised PTT-Prio callouts go to all other parties.";
      await i.update({content:msg,components:[]}).catch(e=>console.error(e));
      await s.panelMessage?.edit(s.panel());
      return;
    }

    if(i.isUserSelectMenu() && i.customId==="additional_select"){
      const previous=s.additionalCallers;s.additionalCallers=new Set(i.values);
      try{runtime.remember(s);}catch(error){s.additionalCallers=previous;throw error;}
      const msg=s.additionalCallers.size?`Extra callers set to ${[...s.additionalCallers].map(id=>`<@${id}>`).join(", ")}.`:"Extra callers cleared.";
      await i.update({content:msg,components:[]}).catch(e=>console.error(e));
      await s.panelMessage?.edit(s.panel());
      return;
    }

    runtime.remember(s);
    await s.panelMessage?.edit(s.panel());
    if(!i.replied&&!i.deferred) await i.reply({content:"Updated.",ephemeral:true}).catch(e=>console.error(e));
  }catch(e){
    console.error(e);
    if(!i.replied&&!i.deferred) await i.reply({content:`Error: ${e.message}`,ephemeral:true}).catch(err=>console.error(err));
  }
});

// Acknowledges the interaction FIRST (deferUpdate, must happen within Discord's 3-second window),
// then does the slow work (creating channels, logging in every relay bot one at a time — this alone
// can easily take longer than 3 seconds with several relays). This function is never allowed to
// reject: every Discord API call inside it is individually caught, so it's always safe for a caller
// to do `return startSession(...)` without awaiting it.
async function startSession(i,count,bridge){
  let reservation;
  try{
    if(!canUse(i.member) || !i.member.voice.channel)throw Error('Join a voice channel with Shotcaller permission first.');
    reservation=reserveStart(sessions,i.guildId);
    const s=await completeStart(sessions,i.guildId,reservation,async()=>{
      await i.deferUpdate();
      const operation=createOperation({id:reservation.sessionId,guildId:i.guildId,sessionId:reservation.sessionId,secrets:[config.mainToken,config.controlApiKey,...config.relayTokens]});
      await preflight({guild:i.guild,channel:i.member.voice.channel,count,config,client,operation});
      const session=new Session(i.guild,i.member.voice.channel,i.member.id,count);session.operation=operation;session.operationId=operation.id;return session;
    });
    if(bridge && runtime.bridge?.belongs(i.guildId))runtime.bridge.start(i.guildId);
    lastchannel.remember(i.guildId,i.member.voice.channel);
    try{s.panelMessage=await i.channel.send(s.panel());}catch(e){console.warn('Could not post Shotcaller panel:',e.message);}
    if(activeSession(sessions,i.guildId)!==s){try{await s.panelMessage?.edit({content:'Shotcaller stopped.',embeds:[],components:[]});}catch{}return;}
    await i.editReply({content:'Shotcaller started.',components:[]}).catch(()=>{});
  }catch(e){
    console.error('Shotcaller start failed:',e);
    try{if(i.deferred || i.replied)await i.editReply({content:`Could not start Shotcaller: ${e.message}`,components:[]});else await i.reply({content:e.message,ephemeral:true});}catch{}
  }
}

const httpServer=http.createServer((req,res)=>{
  if(req.method==="GET" && (req.url==="/" || req.url==="/health")){
    res.writeHead(200,{"content-type":"text/plain"});
    return res.end("Shotcaller OK\n");
  }
  handleApi(req,res,sessions,client).then(handled=>{
    if(handled) return;
    res.writeHead(404);res.end();
  }).catch(e=>{
    console.error("[api] unhandled error:",e);
    if(!res.headersSent) res.writeHead(500);
    res.end();
  });
});
const listening=()=>console.log(`Health endpoint on ${config.bindAddress || ''}:${config.port}${config.controlApiKey?" (control API enabled)":" (control API disabled - set CONTROL_API_KEY to enable)"}`);
if(config.bindAddress)httpServer.listen(config.port,config.bindAddress,listening);else httpServer.listen(config.port,listening);

for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>{runtime.shutdown().finally(()=>client.destroy()).finally(()=>process.exit(0));});
client.login(config.mainToken);
