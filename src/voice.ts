import {createHash,randomUUID} from "node:crypto";
import {ensureCommand} from "./discordTraffic";
import {sendProactivePart,splitProactive} from "./proactivePayload";
import {VoiceChannel,escapeMarkdown,ChannelType,ChatInputCommandInteraction,Client,MessageFlags,SlashCommandBuilder} from "discord.js";
import {AudioPlayerStatus,VoiceConnectionStatus as State,createAudioPlayer,createAudioResource,
  entersState,joinVoiceChannel,StreamType,VoiceConnection} from "@discordjs/voice";
import {voices,VoiceTurns} from "./voiceTurns";
import {listen,speakerName} from "./listening";
import {Readable} from "node:stream";
import {callKindroidAI} from "./kindroidAPI";
import type {BotConfig,ConversationMessage} from "./types";

const guildId="1543388507756691548";

const command=new SlashCommandBuilder().setName("voice").setDescription("Manage the Kin voice pilot")
  .setDefaultMemberPermissions(0)
  .addSubcommand(s=>s.setName("join").setDescription("Join your voice channel without listening"))
  .addSubcommand(s=>s.setName("leave").setDescription("Remove this Kin from the voice session"))
  .addSubcommand(s=>s.setName("status").setDescription("Check voice connection and speech setup"))
  .addSubcommand(s=>s.setName("listen").setDescription("Start paid transcription after informing everyone in your room"))
  .addSubcommand(s=>s.setName("stop").setDescription("Immediately stop listening and cancel the spoken turn"))
  .addSubcommand(s=>s.setName("ask").setDescription("Question and paid spoken answer are public in your voice channel chat")
    .addStringOption(o=>o.setName("question").setDescription("Question for this Kin").setRequired(true)));

async function display(room:VoiceChannel,bot:string,name:string,text:string,valid:()=>boolean,turn:string=randomUUID()){
  const parts=splitProactive("**"+escapeMarkdown(name)+"**: "+text);
  for(const [index,part] of parts.entries()){
    if(!valid()) return;
    const nonce=createHash("sha256").update(turn+":"+index).digest("hex").slice(0,24);
    await sendProactivePart(room,bot,part,nonce);
  }
}

async function synthesize(voice:string,text:string,signal:AbortSignal) {
  const {ElevenLabsClient}=await import("@elevenlabs/elevenlabs-js");
  signal.throwIfAborted();
  const client=new ElevenLabsClient({apiKey:process.env.ELEVENLABS_API_KEY});
  const stream=await client.textToSpeech.stream(voice,{
    text,modelId:"eleven_flash_v2_5",outputFormat:"opus_48000_64"
  },{maxRetries:0,abortSignal:signal,timeoutInSeconds:30});
  return Readable.fromWeb(stream as import("node:stream/web").ReadableStream<Uint8Array>,{signal});
}

type Seat={
  id:string;config:BotConfig;voice?:string;room:VoiceChannel;client:Client;
  connection:VoiceConnection;player:ReturnType<typeof createAudioPlayer>;abort:AbortController;
};
export function coordinator(admins:Set<string>,join=joinVoiceChannel,ask=callKindroidAI,speak=synthesize){
  const seats=new Map<string,Seat>();
  let turns=new VoiceTurns();
  let busy=false;
  let listener:Seat|undefined;
  let stopCapture:(()=>void)|undefined;
  let notice:Awaited<ReturnType<VoiceChannel["send"]>>|undefined;
  let owner:string|undefined;
  let lastSpeech="";
  let epoch=0;
  // Both clients see the same chat. Ignore bot transcript echoes and deduplicate by message ID.
  function chat(message:import("discord.js").Message){
    if(message.guildId!==guildId || message.author.bot || message.webhookId || message.system ||
      !message.content.trim() || ![...seats.values()].some(s=>s.room.id===message.channelId && ready(s)))return;
    turns.chat(message.id,{username:speakerName(message.member?.displayName??message.author.username,message.author.id),
      text:message.content});
  }
  function ready(s:Seat){
    return seats.get(s.id)===s && s.connection.state.status===State.Ready &&
      s.connection.joinConfig.channelId===s.room.id && s.room.speakable && s.room.viewable &&
      !s.room.guild?.members.me?.voice.serverMute;
  }
  const idle=()=>[...seats.values()].every(s=>s.player.state.status===AudioPlayerStatus.Idle);
  function stop(){
    epoch++;
    const old=listener;
    listener=undefined;
    owner=undefined;
    lastSpeech="";
    stopCapture?.();
    stopCapture=undefined;
    if(notice) void notice.edit("Voice transcription OFF.").catch(()=>console.warn("[voice] notice update failed"));
    notice=undefined;
    if(old && ready(old)) old.connection.rejoin({channelId:old.room.id,selfDeaf:true,selfMute:false});
    if(old){
      for(const seat of seats.values())seat.player.stop(true);
      turns=new VoiceTurns();
    }
  }
  function detach(s:Seat){
    if(listener!==s)return;
    stopCapture?.();stopCapture=undefined;
    const next=[...seats.values()].find(p=>p!==s && ready(p));
    if(next && notice && owner){
      try { if(capture(next,owner))return; } catch {console.warn("[voice] handoff failed");}
    }
    stop();
  }
  function close(s?:Seat){
    if(!s || seats.get(s.id)!==s)return;
    seats.delete(s.id);
    s.client.off("messageCreate",chat);
    s.abort.abort();s.player.stop(true);
    turns.remove(s.id);
    detach(s);
    if(s.connection.state.status!==State.Destroyed)s.connection.destroy();
    if(!seats.size)turns=new VoiceTurns();
  }
  function capture(s:Seat,admin:string){
    const {connection:c,room,client,id}=s;
    listener=s;
    if(!ready(s)||!c.rejoin({channelId:room.id,selfDeaf:false,selfMute:false}))return false;
    const current=()=>listener===s && ready(s) && room.members.has(admin);
    const release=listen({
      receiver:c.receiver,bot:id,
      report:message=>{if(current()) lastSpeech=message;},
      transcript:(name,text)=>display(room,id,name,text,current),
      member:user=>{
        const m=room.members.get(user);
        return m && !voices.has(user) ? {name:m.displayName,bot:m.user.bot}:undefined;
      },
      available:()=>current() && idle(),
      reply:async(lines,signal)=>{
        const result=await respond(lines,signal,current);
        if(!signal.aborted && result!=="Playback started.")lastSpeech=result;
      }
    });
    const changed=(before:import("discord.js").VoiceState,after:import("discord.js").VoiceState)=>{
      if(after.guild.id!==guildId || before.channelId===after.channelId)return;
      if(after.id===id && after.channelId!==room.id){close(s);return;}
      if(after.id===admin || (after.channelId===room.id && !voices.has(after.id) && !after.member?.user.bot)) stop();
    };
    client.on("voiceStateUpdate",changed);
    stopCapture=()=>{client.off("voiceStateUpdate",changed);release();};
    return true;
  }
  async function enable(s:Seat,admin:string){
    if(listener)return "Listening is already active or starting.";
    const version=++epoch;
    listener=s;owner=admin;
    try {
      const msg=await s.room.send({content:"🎙️ Preparing transcription. Speaker names, transcripts and replies will be public in this chat. Speech goes to ElevenLabs and shared Kindroid.",allowedMentions:{parse:[]}});
      if(epoch!==version || listener!==s){await msg.edit("Voice transcription OFF.");return "Listening cancelled.";}
      notice=msg;
      if(!capture(s,admin)){stop();return "Unable to start listening.";}
      lastSpeech="Waiting for speech.";
      await msg.edit("🎙️ Voice transcription ON. Speech goes to ElevenLabs and shared Kindroid. Speaker names, transcripts and replies are public in this chat.");
      if(epoch!==version){await msg.edit("Voice transcription OFF.");return "Listening cancelled.";}
      return "Listening active. Use /voice stop to disable. Restart listening after new human participants join.";
    } catch {
      if(version===epoch)stop();
      return "Listening not started. Check Send Messages in the voice channel chat and voice access.";
    }
  }
  async function respond(lines:ConversationMessage[],signal:AbortSignal,valid:()=>boolean,typed?:{seat:Seat;id:string;name:string}){
    const context=turns;
    if(!typed && valid() && !signal.aborted)context.remember(lines);
    if(busy || !idle())return "Already answering.";
    if(typed)context.remember(lines);
    const initial=[...context.history];
    const current=()=>context===turns && !signal.aborted && valid();
    const available=[...seats.values()].filter(s=>ready(s)&&s.voice).map(s=>s.id);
    const target=context.choose(lines,available,typed?.seat.id);
    if(!target)return "The addressed Kin is not available.";
    busy=true;
    let displayFailed=false;
    let playing:Seat|undefined;
    try {
      if(typed)await display(typed.seat.room,typed.seat.id,typed.name,lines[0].text,current,typed.id).catch(()=>{displayFailed=true;});
      // Only a human can open a turn. At most one directly invited Kin may answer the first Kin.
      let next:string|undefined=target;
      for(let round=0;round<2 && next;round++){
        const s:Seat|undefined=seats.get(next);
        if(!s || !s.voice || !ready(s) || !current())break;
        const active=()=>current() && ready(s);
        const input=round?[]:lines;
        const result=await ask(s.config.sharedAiCode,round?[...context.history]:initial,s.config.enableFilter,true);
        if(result.type!=="success" || !result.reply.trim())return "Kindroid did not return a reply.";
        if(!active())return "Voice session changed. Cancelled.";
        context.record(input,s.id,result.reply);
        const posted=display(s.room,s.id,voices.get(s.id)!,result.reply,active,
          typed?typed.id+"-reply-"+round:undefined).catch(()=>{displayFailed=true;});
        const audio=await speak(s.voice,result.reply,AbortSignal.any([signal,s.abort.signal]));
        if(!active()){audio.destroy();return "Voice session changed. Cancelled.";}
        playing=s;
        s.player.play(createAudioResource(audio,{inputType:StreamType.OggOpus}));
        await entersState(s.player,AudioPlayerStatus.Playing,15000);
        if(!active())return "Session ended.";
        await posted;
        next=round===0?context.banter(s.id,result.reply):undefined;
        if(next && seats.has(next))await entersState(s.player,AudioPlayerStatus.Idle,120000);
        else break;
      }
      if(!playing)return "Session ended.";
      return displayFailed?"Playback started but chat delivery failed. Check Send Messages.":"Playback started.";
    } catch {
      playing?.player.stop(true);
      return "Voice reply failed. Check Kindroid, ElevenLabs voice access and audio transport. No automatic retry.";
    } finally {busy=false;}
  }

  async function handle(i:ChatInputCommandInteraction,config:BotConfig,voice?:string){
    const id=i.client.user.id;
    if(!voices.has(id)||i.applicationId!==id||i.guildId!==guildId||!i.inCachedGuild()||
      !admins.has(i.user.id)||!i.memberPermissions?.has("Administrator"))return "Administrator access required.";
    const action=i.options.getSubcommand();
    const seat=seats.get(id);
    const available=voice && process.env.ELEVENLABS_API_KEY;
    if(action==="stop"){stop();return "Listening off.";}
    if(action==="leave"){close(seat);return "Disconnected.";}
    if(action==="status")return (seat?.connection.state.status??"Offline")+
      (stopCapture?". Listening active. ":listener?". Listening starting. ":". Listening off. ")+
      (listener?"Receiver: "+voices.get(listener.id)+". ":"")+
      (seat?"Self-deaf: "+(seat.room.guild?.members.me?.voice.selfDeaf??"unknown")+
        ". Server-deaf: "+(seat.room.guild?.members.me?.voice.serverDeaf??"unknown")+". ":"")+
      (available?"Speech configured.":"Speech needs ELEVENLABS_API_KEY and VOICE_IDS.")+
      " In room: "+([...seats.keys()].map(k=>voices.get(k)).join(", ")||"none")+
      (lastSpeech?". Last microphone result: "+lastSpeech:"");
    const room=i.member.voice.channel;
    if(room?.type!==ChannelType.GuildVoice||!room.viewable||!room.speakable||i.guild.members.me?.voice.serverMute||
      (action==="join"&&!room.joinable))return "Join a regular voice channel where the bot can View, Connect and Speak. Check capacity and server mute.";
    if(action==="join"){
      if(seat)return "Already connected or connecting. Leave before switching rooms.";
      if([...seats.values()].some(p=>p.room.id!==room.id))return "Join the same room as the other Kin first.";
      const c=join({channelId:room.id,guildId,group:id,adapterCreator:i.guild.voiceAdapterCreator,selfDeaf:true,selfMute:false});
      const player=createAudioPlayer();
      const s={id,room,config,voice,connection:c,client:i.client,player,abort:new AbortController()};
      seats.set(id,s);
      s.client.on("messageCreate",chat);
      player.on("error",()=>console.warn("[voice] playback failed"));
      c.on("error",()=>console.warn("[voice] connection error"));
      c.on(State.Destroyed,()=>close(s));
      c.on(State.Disconnected,()=>{
        detach(s);
        c.joinConfig.selfDeaf=true;
        void entersState(c,State.Ready,15000).catch(()=>close(s));
      });
      c.on("stateChange",()=>{if(c.joinConfig.channelId!==room.id)close(s);});
      c.subscribe(player);
      try {await entersState(c,State.Ready,15000);}
      catch {close(s);return "Connection failed. Check voice permissions, UDP and encryption support.";}
      return stopCapture?"Connected to the listening session.":"Connected. Listening is off.";
    }
    if(!seat||!ready(seat)||seat.room.id!==room.id)return "Use /voice join in your voice channel first.";
    if(!available)return "Speech is not configured. No request made.";
    if(action==="listen")return enable(seat,i.user.id);
    if(action!=="ask")return "Unknown voice command.";
    const name=i.member.displayName;
    return respond([{username:speakerName(name,i.user.id),text:i.options.getString("question",true)}],
      seat.abort.signal,()=>ready(seat)&&i.member.voice.channelId===room.id,{seat,id:i.id,name});
  }
  return {handle,close:()=>{stop();for(const s of seats.values())close(s);}};
}

export function voicePilot(config:BotConfig,admins:Set<string>,voice:string|undefined,
  join=joinVoiceChannel,ask=callKindroidAI,speak=synthesize) {
  const session=coordinator(admins,join,ask,speak);
  return {handle:(i:ChatInputCommandInteraction)=>session.handle(i,config,voice),close:session.close};
}

export async function startVoice(bots:{client:Client;config:BotConfig}[]) {
  const admins=new Set((process.env.MEMORY_ADMIN_USER_IDS??"").split(",").map(x=>x.trim()).filter(Boolean));
  if(!admins.size || process.env.KINDROID_INFER_URL!=="https://api.kindroid.ai/v1/discord-bot")return;
  const ids=JSON.parse(process.env.VOICE_IDS||"{}");
  const session=coordinator(admins);
  for(const bot of bots){
    const pilot=bot.client.user?.id;
    if(!pilot||!voices.has(pilot))continue;
    const voice=ids?.[pilot];
    try {
      const guild=await bot.client.guilds.fetch(guildId);
      const registered=await ensureCommand(guild,command.toJSON());
      if(registered.applicationId!==pilot || registered.defaultMemberPermissions?.bitfield!==0n) throw Error("Voice registration mismatch");
      if(!["join","leave","ask","status","listen","stop"].every(name=>registered.options.some(o=>o.name===name)))
        throw Error("Voice command registration incomplete");
      bot.client.on("interactionCreate",async i=>{
        if(!i.isChatInputCommand() || i.commandId!==registered.id) return;
        try {
          await i.deferReply({flags:MessageFlags.Ephemeral});
          const content=await session.handle(i,bot.config,typeof voice==="string"?voice:undefined).catch(()=>"Voice control failed. Check the bot permissions.");
          await i.editReply({content,allowedMentions:{parse:[]}});
        } catch { console.warn("[voice] interaction unavailable"); }
      });
      console.info("[voice] accessible rooms",guild.channels.cache.filter(c=>c.type===ChannelType.GuildVoice && c.viewable && c.joinable && c.speakable).size);
      console.info("[voice] admin pilot registered, listening off",pilot,registered.options.length);
    } catch {console.warn("[voice] registration failed",pilot);}
  }
}
