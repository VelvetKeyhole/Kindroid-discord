import {createHash,randomUUID} from "node:crypto";
import {sendProactivePart,splitProactive} from "./proactivePayload";
import {VoiceChannel,escapeMarkdown,ChannelType,ChatInputCommandInteraction,Client,MessageFlags,SlashCommandBuilder} from "discord.js";
import {AudioPlayerStatus,VoiceConnectionStatus as State,createAudioPlayer,createAudioResource,
  entersState,joinVoiceChannel,StreamType,VoiceConnection} from "@discordjs/voice";
import {listen} from "./listening";
import {Readable} from "node:stream";
import {callKindroidAI} from "./kindroidAPI";
import type {BotConfig,ConversationMessage} from "./types";

const guildId="1543388507756691548";
const pilot=process.env.VOICE_BOT_ID || "1549286701933789214";
const command=new SlashCommandBuilder().setName("voice").setDescription("Manage the Kin voice pilot")
  .setDefaultMemberPermissions(0)
  .addSubcommand(s=>s.setName("join").setDescription("Join your voice channel without listening"))
  .addSubcommand(s=>s.setName("leave").setDescription("Disconnect and forget this voice session"))
  .addSubcommand(s=>s.setName("status").setDescription("Check voice connection and speech setup"))
  .addSubcommand(s=>s.setName("listen").setDescription("Start paid transcription after informing everyone in your room"))
  .addSubcommand(s=>s.setName("stop").setDescription("Immediately stop listening and cancel the spoken turn"))
  .addSubcommand(s=>s.setName("ask").setDescription("Question and paid spoken answer are public in your voice channel chat")
    .addStringOption(o=>o.setName("question").setDescription("Question for this Kin").setRequired(true)));

async function display(room:VoiceChannel,name:string,text:string,valid:()=>boolean,turn:string=randomUUID()){
  const parts=splitProactive("**"+escapeMarkdown(name)+"**: "+text);
  for(const [index,part] of parts.entries()){
    if(!valid()) return;
    const nonce=createHash("sha256").update(turn+":"+index).digest("hex").slice(0,24);
    await sendProactivePart(room,pilot,part,nonce);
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

export function voicePilot(config:BotConfig,admins:Set<string>,voice:string|undefined,
  join=joinVoiceChannel,ask=callKindroidAI,speak=synthesize) {
  let connection:VoiceConnection|undefined;
  let busy=false;
  let abort=new AbortController();
  let turns:ConversationMessage[]=[];
  const player=createAudioPlayer();
  player.on("error",()=>console.warn("[voice] playback failed"));
  let lastSpeech="";
  let listening=false;
  let stopListening:(()=>void)|undefined;
  function stop(redeafen=true) {
    const end=stopListening;
    stopListening=undefined;
    listening=false;
    lastSpeech="";
    if(!end) return;
    end();
    const c=connection;
    if(redeafen && c?.state.status===State.Ready && c.joinConfig.channelId){
      if(!c.rejoin({channelId:c.joinConfig.channelId,selfDeaf:true,selfMute:false})) close(c);
    }
  }
  function close(c=connection) {
    if(!c || c!==connection) return;
    stop(false);
    connection=undefined;
    turns=[];
    abort.abort();
    player.stop(true);
    if(c.state.status!==State.Destroyed) c.destroy();
  }
  async function handle(i:ChatInputCommandInteraction) {
    if(i.applicationId!==pilot || i.client.user.id!==pilot || i.guildId!==guildId || !i.inCachedGuild()
      || !admins.has(i.user.id) || !i.memberPermissions?.has("Administrator")) return "Administrator access required.";
    const action=i.options.getSubcommand();
    const available=voice && process.env.ELEVENLABS_API_KEY;
    if(action==="stop"){ stop(); return "Listening off."; }
    if(action==="leave"){ close(); return "Disconnected."; }
    if(action==="status") return (connection?.state.status??"Offline")+(listening?". Listening active. ":stopListening?". Listening starting. ":". Listening off. ")+
      (available?"Speech configured.":"Speech needs ELEVENLABS_API_KEY and VOICE_IDS.")+(lastSpeech?" Last microphone result: "+lastSpeech:"");
    const channel=i.member.voice.channel;
    if(channel?.type!==ChannelType.GuildVoice || !channel.viewable || (action==="join" && !channel.joinable) || !channel.speakable || i.guild.members.me?.voice.serverMute)
      return "Join a regular voice channel where the bot can View, Connect and Speak. Check capacity and server mute.";
    if(action==="join"){
      if(connection) return "Already connected or connecting. Leave before switching rooms.";
      const c=connection=join({channelId:channel.id,guildId,group:pilot,
        adapterCreator:i.guild.voiceAdapterCreator,selfDeaf:true,selfMute:false});
      abort=new AbortController();
      c.on("error",()=>console.warn("[voice] connection error"));
      c.on(State.Destroyed,()=>close(c));
      c.on(State.Disconnected,()=>{
        stop(false);
        c.joinConfig.selfDeaf=true;
        // Let discord.js resume transient losses. Never force a rejoin after removal.
        void entersState(c,State.Ready,15000).catch(()=>close(c));
      });
      c.on("stateChange",()=>{ if(c.joinConfig.channelId!==channel.id) close(c); });
      c.subscribe(player);
      try { await entersState(c,State.Ready,15000); }
      catch { close(c); return "Connection failed. Check voice permissions, UDP and encryption support."; }
      return "Connected. Listening is off. No audio is recorded.";
    }
    const c=connection;
    if((action!=="ask" && action!=="listen") || !c || c.state.status!==State.Ready || channel.id!==c.joinConfig.channelId)
      return "Use /voice join in your voice channel first.";
    if(!voice || !available) return "Speech is not configured. No request made.";
    const current=()=>c===connection && c.state.status===State.Ready && i.member.voice.channelId===channel.id &&
      channel.speakable && channel.viewable && !i.guild.members.me?.voice.serverMute;
    if(action==="listen"){
      if(stopListening) return "Listening is already active or starting.";
      const noticeText="🎙️ Voice transcription ON. Speech goes to ElevenLabs and shared Kindroid. Speaker names, transcripts and replies are public in this chat.";
      let cancelled=false;
      stopListening=()=>{cancelled=true;};
      try {
        const notice=await channel.send({content:"🎙️ Preparing transcription. Speaker names, transcripts and replies will be public in this chat. Speech goes to ElevenLabs and shared Kindroid.",allowedMentions:{parse:[]}});
        const clear=()=>void notice.edit("Voice transcription OFF.").catch(()=>console.warn("[voice] notice update failed"));
        if(cancelled){clear();return "Listening cancelled.";}
        stopListening=clear;
        if(!current() || !c.rejoin({channelId:channel.id,selfDeaf:false,selfMute:false})){
          stop(); return "Unable to start listening.";
        }
        await notice.edit(noticeText);
        if(stopListening!==clear){ clear(); return "Listening cancelled."; }
        if(!current()){stop();return "Voice session changed.";}
        lastSpeech="Waiting for speech.";
        const release=listen({
          report:message=>{if(listening) lastSpeech=message;},
          transcript:(name,text)=>display(channel,name,text,()=>listening && current()),
          receiver:c.receiver,bot:pilot,
          member:id=>{
            const m=channel.members.get(id);
            return m && {name:m.displayName,bot:m.user.bot};
          },
          available:()=>current() && player.state.status===AudioPlayerStatus.Idle,
          reply:async(lines,signal)=>{
            const result=await respond(lines,signal,current,i.client.user.username,voice,channel);
            if(!signal.aborted && result!=="Playback started.") console.warn("[voice] spoken reply unavailable");
          }
        });
        const changed=(before:import("discord.js").VoiceState,after:import("discord.js").VoiceState)=>{
          if(after.guild.id!==guildId || before.channelId===after.channelId) return;
          if(after.id===i.user.id || after.id===pilot ||
            (after.channelId===channel.id && !after.member?.user.bot)) stop();
        };
        i.client.on("voiceStateUpdate",changed);
        stopListening=()=>{
          i.client.off("voiceStateUpdate",changed);
          release();
          player.stop(true);
          turns=[];
          clear();
        };
        listening=true;
        return "Listening active. Use /voice stop to disable. Restart listening after new participants join.";
      } catch {
        if(!cancelled) stop();
        return "Listening not started. Check Send Messages in the voice channel chat and voice access.";
      }
    }
    const question={username:i.member.displayName,text:i.options.getString("question",true)};
    return respond([question],abort.signal,current,i.client.user.username,voice,channel,i.id);
  }
  async function respond(lines:ConversationMessage[],signal:AbortSignal,valid:()=>boolean,name:string,voice:string,room:VoiceChannel,interactionId?:string) {
    if(busy || player.state.status!==AudioPlayerStatus.Idle) return "Already answering.";
    busy=true;
    const current=()=>!signal.aborted && valid();
    let displayFailed=false;
    try {
      if(interactionId){
        await display(room,lines[0].username,lines[0].text,current,interactionId).catch(()=>{displayFailed=true;});
        if(!current()) return "Voice session changed. Cancelled.";
      }
      const result=await ask(config.sharedAiCode,[...turns,...lines],config.enableFilter,true);
      if(result.type!=="success" || !result.reply.trim()) return "Kindroid did not return a reply.";
      if(!current()) return "Voice session changed. Cancelled.";
      const posted=display(room,room.guild.members.me?.displayName??name,result.reply,current,
        interactionId?interactionId+"-reply":undefined).catch(()=>{displayFailed=true;});
      const audio=await speak(voice,result.reply,signal);
      if(!current()){ audio.destroy(); return "Voice session changed. Cancelled."; }
      player.play(createAudioResource(audio,{inputType:StreamType.OggOpus}));
      await entersState(player,AudioPlayerStatus.Playing,15000);
      if(!current()) return "Session ended.";
      turns=[...turns,...lines,{username:name,text:result.reply}].slice(-30);
      await posted;
      if(displayFailed){
        if(listening) lastSpeech="Could not post voice chat text. Check Send Messages.";
        return "Playback started but chat delivery failed. Check Send Messages.";
      }
      return "Playback started.";
    } catch {
      player.stop(true);
      return "Voice reply failed. Check Kindroid, ElevenLabs voice access and audio transport. No automatic retry.";
    } finally { busy=false; }
  }
  return {handle,close};
}

export async function startVoice(bots:{client:Client;config:BotConfig}[]) {
  const bot=bots.find(b=>b.client.user?.id===pilot);
  if(!bot) throw Error("Unknown pilot");
  const admins=new Set((process.env.MEMORY_ADMIN_USER_IDS??"").split(",").map(x=>x.trim()).filter(Boolean));
  if(!admins.size) return;
  const id=JSON.parse(process.env.VOICE_IDS||"{}")?.[pilot];
  const session=voicePilot(bot.config,admins,typeof id==="string"?id:undefined);
  const guild=await bot.client.guilds.fetch(guildId);
  const registered=await guild.commands.create(command.toJSON());
  if(registered.applicationId!==pilot || registered.defaultMemberPermissions?.bitfield!==0n) return;
  if(!["join","leave","ask","status","listen","stop"].every(name=>registered.options.some(o=>o.name===name)))
    throw Error("Voice command registration incomplete");
  bot.client.on("interactionCreate",async i=>{
    if(!i.isChatInputCommand() || i.commandId!==registered.id) return;
    try {
      await i.deferReply({flags:MessageFlags.Ephemeral});
      const content=await session.handle(i).catch(()=>"Voice control failed. Check the bot permissions.");
      await i.editReply({content,allowedMentions:{parse:[]}});
    } catch { console.warn("[voice] interaction unavailable"); }
  });
  console.info("[voice] accessible rooms",guild.channels.cache.filter(c=>c.type===ChannelType.GuildVoice && c.viewable && c.joinable && c.speakable).size);
  console.info("[voice] admin pilot registered, listening off",pilot,registered.options.length);
}
