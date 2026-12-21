import {ActionRowBuilder,ButtonBuilder,ButtonStyle,ComponentType,ChatInputCommandInteraction, Client, Events, MessageFlags, SlashCommandBuilder} from "discord.js";
import {readFile} from "node:fs/promises";
import {createHmac} from "node:crypto";
import {createDatabase} from "../database";
import {check} from "./registry";
import {selfieRoster} from "./roster";
import type {Pool} from "pg";
import {generateSelfie, ImageFailure, perspectives, ReservationDenied, SelfieRequest} from "./generation";
import {galleryId,registerGallery} from "./gallery";
import {startPhotos} from "./initiated";
import type {BotConfig} from "../types";
import {spendingReport} from "./accounting";

import {profileConsent,memberProfile,finishDelivery,grant,communityMembers} from "./members";

const profileCommand=new SlashCommandBuilder().setName("selfie-profile")
  .setDescription("Manage your own private reference photos for requested images")
  .addStringOption(o=>o.setName("action").setDescription("Your consent").setRequired(true).addChoices(
    {name:"Register or review my profile",value:"register"},
    {name:"Acknowledge public photos (no change to references)",value:"acknowledge"},
    {name:"Allow Kin-initiated social photos",value:"social"},
    {name:"Allow social photos in Beyond the Villa",value:"gallery"},
    {name:"Stop Kin-initiated social photos",value:"unsocial"},
    {name:"Withdraw permission for future use",value:"withdraw"}));

const server="1543388507756691548";
const costCommand=new SlashCommandBuilder().setName("selfie-cost")
  .setDescription("View private pilot estimates and remaining reservations").setDefaultMemberPermissions(0);
const grantCommand=new SlashCommandBuilder().setName("selfie-grant")
  .setDescription("Grant extra photos for today (Chicago time)").setDefaultMemberPermissions(0)
  .addUserOption(o=>o.setName("member").setDescription("Recipient").setRequired(true))
  .addIntegerOption(o=>o.setName("amount").setDescription("Extra successful photos (default 1)").setMinValue(1).setMaxValue(2147483647));

export function choices(bot:string,query:string,members:{bot_id:string;member_name:string}[],selected:string[]){
  const items=[{name:"Me",value:"me"},
    ...[...selfieRoster].filter(([id])=>id!==bot).map(([value,{name}])=>({name,value})),
    ...members.map(m=>({name:"Member: "+m.member_name.replace(/[\p{Cc}\p{Cf}]/gu,"").slice(0,64)+" · "+m.bot_id.slice(-6),
      value:"member:"+m.bot_id}))];
  const clean=(s:string)=>s.normalize("NFD").replace(/\p{M}/gu,"").toLowerCase();
  return items.filter(c=>!selected.includes(c.value)&&clean(c.name).includes(clean(query))).slice(0,25);
}

const selections=["with","with2","with3"];
export const selfieCommand = (bot:string) => {
  const command=new SlashCommandBuilder().setName("selfie")
  .setDescription("Request a photo of this Kin. Member photos are posted publicly here.").setDefaultMemberPermissions(null)
  .addStringOption(o=>o.setName("perspective").setDescription("Camera perspective (default: selfie)").addChoices(
    ...Object.keys(perspectives).map(value=>({name:value,value}))))
  .addStringOption(o=>o.setName("details").setDescription("Describe the image in your own words (sent to OpenAI)"));
  for(const name of selections) command.addStringOption(o=>o.setName(name).setDescription("Search for a Kin, Me or a registered member").setAutocomplete(true));
  return command.addStringOption(o=>o.setName("visibility").setDescription("Administrator only. Default private for admins. Member photos are always public.").setAutocomplete(true));
};

const posting=["ViewChannel","SendMessages","AttachFiles"] as const;
const publicNotice="Original reference files stay private. Finished photos requested by regular members are posted publicly in the approved channel. "+
  "Admins may choose private delivery. AI images may contain mistakes or be rejected. "+
  "Use /selfie-profile → Withdraw to stop future use of your likeness. Existing posts remain visible.";
const communityNotice="Other registered community members and administrators can select you by name and use your approved references with OpenAI for group photos without asking you each time. ";

function manualChannel(home:string,channel:string,admin:boolean){
  return channel===home || (admin && channel===galleryId());
}

export async function handleSelfie(i:ChatInputCommandInteraction, pool:Pool, key:Buffer,
  admins:ReadonlySet<string>) {
  const bot=i.client.user.id;
  const kin=selfieRoster.get(bot);
  if (!["selfie","selfie-cost","selfie-profile","selfie-grant"].includes(i.commandName) || !kin || i.applicationId!==bot) return;
  const admin=admins.has(i.user.id) && !!i.memberPermissions?.has("Administrator");
  const manual=i.commandName==="selfie";
  if (i.guildId!==server || !(manual?manualChannel(kin.channel,i.channelId,admin):i.channelId===kin.channel) || !i.appPermissions?.has("ViewChannel") ||
      (["selfie-cost","selfie-grant"].includes(i.commandName) && !admin) || i.user.bot) {
    console.warn("[selfie]",bot,"authorization_denied");
    await i.reply({content:i.channelId===galleryId()?"Only authorized administrators can use /selfie here. Check View Channel access.":"Use this Kin's approved channel with bot channel access. Costs are administrator-only.",flags:MessageFlags.Ephemeral});
    return;
  }
  await i.deferReply({flags:MessageFlags.Ephemeral});
  if(manual)console.info("[selfie] acknowledged",bot,i.channelId,Date.now()-i.createdTimestamp);
  if(i.commandName==="selfie-grant"){
    const target=i.options.getUser("member",true);
    const amount=i.options.getInteger("amount")??1;
    let content="Choose a human member of this server.";
    if(!target.bot && i.options.getMember("member")){
      try {
        const db=await pool.connect();
        try {
          const day=await grant({query:db.query.bind(db)},i.id,i.user.id,target.id,amount);
          content=(day.added?"Granted "+amount:"Already processed")+" for <@"+target.id+">. "+
            day.remaining+" remaining today (Chicago time)."+(day.pending?" One photo is pending.":"");
        } finally { db.release(); }
      } catch {content="Grant not confirmed. Check the grant log before retrying.";}
    }
    await i.editReply({content,allowedMentions:{parse:[]}});
    return;
  }
  if(i.commandName==="selfie-profile"){
    const action=i.options.getString("action",true);
    const gallery=galleryId();
    const update=(value:string)=>memberProfile(pool,i.user,i.inCachedGuild()?i.member.displayName:i.user.displayName,value,gallery);
    let operation=action;
    if(action!=="withdraw" && action!=="unsocial"){
      const state=await profileConsent(pool,i.user.id).catch(()=>null);
      if(!state){
        await i.editReply({content:"Could not check your profile. Please try again."});
        return;
      }
      const register=action==="register";
      if(action==="social" && (!state.registered || state.social)){
        await i.editReply({content:state.social?"Social photos already enabled.":"Register your profile first."});
        return;
      }
      if(action==="gallery" && (!gallery || !state.social)){
        await i.editReply({content:gallery?"Enable Kin-initiated social photos first.":"Gallery unavailable."});
        return;
      }
      if(action!=="social" && action!=="gallery" && (register?state.community:state.published)){
        await i.editReply({content:register?"Already registered for personal and community photos. No further consent is needed.":"Public visibility already acknowledged."});
        return;
      }
      if(register && state.registered) operation="extend";
      const intro=action==="gallery"?
        `I also allow eliminated Islanders I directly chat with to use my approved references with OpenAI to post photos of us and optional captions inspired by our conversation in <#${gallery}>, visible outside the original chat. Stop Kin-initiated social photos to revoke both permissions. `:
        action==="social"?"When you directly chat with a Kin, it may use your approved references with OpenAI to create and publicly post a photo of you together in that channel without a request. Choose Stop Kin-initiated social photos to opt out. ":operation==="extend"?"Your existing profile and reference approvals stay unchanged. "+communityNotice
        : register?"I agree to private storage and use of my approved references with OpenAI for my own photos. "+communityNotice
        : "This only acknowledges public delivery. It does not authorize other people to use your likeness. ";
      const button=new ButtonBuilder().setCustomId(i.id).setStyle(ButtonStyle.Primary)
        .setLabel(action==="gallery"?"Allow public gallery photos":action==="social"?"Allow Kin-initiated public photos":operation==="extend"?"Allow community photos":register?"Agree to personal and community photos":"I acknowledge public photos");
      const message=await i.editReply({content:intro+publicNotice,
        components:[new ActionRowBuilder<ButtonBuilder>().addComponents(button)]});
      const click=await message.awaitMessageComponent({componentType:ComponentType.Button,time:120000,
        filter:b=>b.user.id===i.user.id && b.customId===i.id}).catch(()=>null);
      if(!click){
        await i.editReply({content:"No changes made. Run /selfie-profile to try again.",components:[]});
        return;
      }
      await click.deferUpdate();
    }
    const content=await update(operation).catch(()=>"Profile update not confirmed. Please retry or contact your administrator.");
    await i.editReply({content,components:[],allowedMentions:{parse:[]}});
    return;
  }
  if(i.commandName==="selfie-cost"){
    const content=await spendingReport(pool).catch(()=>"Accounting unavailable. No image requested.");
    await i.editReply({content,allowedMentions:{parse:[]}});
    return;
  }
  let delivering=false;
  try {
    const visibility=i.options.getString("visibility")?.toLowerCase()??null;
    if(visibility!==null && (visibility!=="public" && (visibility!=="private" || !admin)))
      throw new ReservationDenied(admin?"Choose Private or Public.":"Member photos are public. Leave visibility blank.");
    const publish=!admin || visibility==="public";
    const room=i.channel;
    if(publish && (!room || room.id!==i.channelId || !room.isSendable() ||
      !posting.every(p=>i.appPermissions?.has(p))))
      throw new ReservationDenied("I need View Channel, Send Messages and Attach Files here to post photos.");
    const db=await pool.connect();
    let file;
    try {
      const ids=new Set([bot]);
      const companions=[];
      for(const field of selections){
        const value=i.options.getString(field);
        if(value===null) continue;
        const member=/^member:([1-9]\d{16,19})$/.exec(value)?.[1];
        if(value!=="me" && !selfieRoster.has(value) && (!member || member===i.user.id || selfieRoster.has(member)))
          throw new ReservationDenied("Choose an eligible person from the search results.");
        const id=value==="me"?i.user.id:member??value;
        if(ids.has(id)) throw new ReservationDenied("Each person can appear only once, including Me and the primary Kin.");
        ids.add(id);
      }
      const revision=async(id:string)=>(await db.query(
        "SELECT revision FROM selfie_private.identities WHERE bot_id=$1",[id])).rows[0]?.revision??0;
      for(const id of ids) if(id!==bot) companions.push({bot:id,revision:await revision(id)});
      file=await generateSelfie({query:db.query.bind(db)},key,bot,{
        kind:"explicit",bot,requester:i.user.id,admin,revision:await revision(bot),requestId:i.id,
        companions,
        perspective:(i.options.getString("perspective")??"selfie") as SelfieRequest["perspective"],
        details:i.options.getString("details")??undefined,
      });
    } finally { db.release(); }
    delivering=true;
    if(!publish){
      await i.editReply({files:[file],allowedMentions:{parse:[]}});
      console.info("[selfie] private delivered",bot,i.channelId);
      return;
    }
    check(room && room.id===i.channelId && room.isSendable());
    const post=await room.send({files:[file],allowedMentions:{parse:[]},nonce:i.id,enforceNonce:true});
    console.info("[selfie] public delivered",bot,i.channelId);
    // A failed ephemeral receipt must never release a successfully posted allowance.
    if(!admin) await finishDelivery(pool,i.id,true,post.createdAt).catch(()=>console.warn("[selfie] delivered, allowance pending",i.id));
    await i.editReply({content:"Photo posted publicly in this channel."}).catch(()=>console.warn("[selfie] receipt failed"));
  } catch (error) {
    if(delivering && !admin) await finishDelivery(pool,i.id,false).catch(()=>console.warn("[selfie] failed, allowance pending",i.id));
    const content=error instanceof ReservationDenied ? "No image requested. "+error.message
      : error instanceof ImageFailure ? error.message+" No automatic retry."
      : delivering ? "Image generated but Discord delivery was not confirmed. Check /selfie-cost before retrying."
      : "Could not validate the request or access the registry. Check /selfie-cost before retrying.";
    console.warn("[selfie]",bot,i.channelId,error instanceof ReservationDenied?"request denied":
      error instanceof ImageFailure?"generation failed "+(error.message.match(/^HTTP \d+/)?.[0]??"unconfirmed"):
      delivering?"delivery failed":"validation failed");
    const message=admin ? content : delivering ? "Public delivery failed. No daily photo used."
      : error instanceof ReservationDenied || error instanceof ImageFailure ? content
      : "Photo unavailable. Please contact an administrator.";
    await i.editReply({content:message,allowedMentions:{parse:[]}});
  }
}

type Runtime={pool:Pool;key:Buffer;admins:ReadonlySet<string>};
const runtimes=new WeakMap<Client,Runtime>();

// Persisted Discord commands can arrive while other bots or the database are starting.
export function attachSelfieHandler(client:Client,getRuntime=()=>runtimes.get(client)){
  client.rest.on("rateLimited",info=>{
    if(info.route.startsWith("/interactions/"))console.warn("[selfie] callback rate limited",client.user?.id,info.retryAfter);
  });
  client.on("interactionCreate",async i=>{
    if(!i.isChatInputCommand() && !i.isAutocomplete())return;
    if(!["selfie","selfie-profile","selfie-cost","selfie-grant"].includes(i.commandName))return;
    const bot=client.user?.id;
    if(!bot || i.applicationId!==bot || i.guildId!==server)return;
    const kin=selfieRoster.get(bot);
    if(!kin)return;
    const age=()=>Date.now()-i.createdTimestamp;
    const runtime=getRuntime();
    const auto=i.isAutocomplete();
    console.info("[selfie] received",bot,i.channelId,auto?"autocomplete":i.commandName,age());
    try{
      if(i.isAutocomplete()){
        const admin=!!runtime?.admins.has(i.user.id) && !!i.memberPermissions?.has("Administrator");
        if(!runtime || !manualChannel(kin.channel,i.channelId,admin) || i.user.bot || !i.appPermissions?.has("ViewChannel"))
          return await i.respond([]);
        const field=i.options.getFocused(true);
        if(field.name==="visibility")return await i.respond(admin?[{name:"Private",value:"private"},{name:"Public",value:"public"}]:[]);
        if(!selections.includes(field.name))return await i.respond([]);
        const selected=selections.filter(n=>n!==field.name).map(n=>i.options.getString(n)??"");
        // Never let a waiting pool connection consume Discord's entire callback window.
        const rows=await Promise.race([communityMembers(runtime.pool,i.user.id,admin).catch(()=>[]),
          new Promise<never[]>(resolve=>setTimeout(()=>resolve([]),Math.max(0,1200-age())).unref())]);
        const members=rows.map(m=>({...m,member_name:i.guild?.members.cache.get(m.bot_id)?.displayName??m.member_name}));
        return await i.respond(choices(bot,String(field.value),members,selected));
      }
      if(!runtime){
        await i.reply({flags:MessageFlags.Ephemeral,content:"Photo service is not ready. No image requested. Please try again later."});
        return;
      }
      await handleSelfie(i,runtime.pool,runtime.key,runtime.admins);
    }catch(error){
      const code=(error as {code?:unknown})?.code;
      console.warn("[selfie] interaction failed",bot,i.channelId,typeof code==="number"?code:"unknown",age());
      if(code===10062 || code===40060)return;
      if(i.isAutocomplete()){
        if(!i.responded && age()<2500)await i.respond([]).catch(()=>{});
        return;
      }
      if(i.deferred && !i.replied)await i.editReply({content:"Could not confirm the photo request. Check /selfie-cost before retrying."}).catch(()=>{});
      else if(!i.replied && age()<2500)await i.reply({content:"Could not acknowledge the command. No image requested.",flags:MessageFlags.Ephemeral}).catch(()=>{});
    }
  });
}

// Registration does not authorize a paid call. Fail closed independently of chat.
export async function startSelfiePilot(clients:Client[],accounts:{client:Client;config:BotConfig}[]) {
  const path=process.env.SELFIE_REFERENCE_KEY_FILE;
  if (!path) return;
  const admins=new Set((process.env.MEMORY_ADMIN_USER_IDS??"").split(",").map(s=>s.trim()).filter(Boolean));
  check(admins.size>0);
  const key=await readFile(path);
  check(key.length===32);
  const pool=createDatabase();
  try {
    const proof=createHmac("sha256",key).update("selfie-registry-v1").digest("hex");
    const result=await pool.query("SELECT singleton FROM selfie_private.control WHERE singleton AND key_check=$1",[proof]);
    check(result.rowCount===1);
  } catch {
    key.fill(0);
    await pool.end();
    throw Error("Registry key verification failed");
  }
  startPhotos(accounts,pool,key);
  void registerGallery(clients,pool,admins).catch(()=>console.warn("[gallery] registration failed"));
  for(const client of clients){
    runtimes.set(client,{pool,key,admins});
    const register=()=>void registerKin(client).catch(()=>
      console.warn("[selfie] registration unavailable",client.user?.id));
    if(client.isReady()) register();
    else client.once(Events.ClientReady,register);
  }
}

async function registerKin(client:Client){
    const bot=client.user?.id;
    if(!bot) return;
    const kin=selfieRoster.get(bot);
    if(!kin) return;
    const guild=await client.guilds.fetch(server);
    // Guild commands must stay responsive when elimination removes home-channel access.
    const channel=guild.channels.cache.get(kin.channel);
    console.info("[selfie] public permissions",bot,posting.every(p=>channel?.permissionsFor(client.user!)?.has(p)));
    const definition=selfieCommand(bot).toJSON();
    const commands=await guild.commands.fetch();
    const ensure=async(data:typeof definition)=>{
      const existing=commands.find(c=>c.name===data.name && c.type===1);
      if(!existing)return guild.commands.create(data);
      return existing.equals({...data,default_member_permissions:data.default_member_permissions??null,id:existing.id,application_id:bot,version:existing.version,type:1},true)?existing:guild.commands.edit(existing.id,data);
    };
    const verified=await ensure(definition);
    check(verified.applicationId===bot && verified.defaultMemberPermissions===null);
    check(verified.options.length===6 && verified.options.every(o=>o.type===3 && !o.required));
    const visibility=verified.options.find(o=>o.name==="visibility");
    check(visibility && "autocomplete" in visibility && visibility.autocomplete);
    for(const name of selections){
      const partner=verified.options.find(o=>o.name===name);
      check(partner && "autocomplete" in partner && partner.autocomplete);
    }
    const details=verified.options.find(o=>o.name==="details");
    check(details && !("choices" in details && details.choices?.length));
    const option=verified.options.find(o=>o.name==="perspective");
    check(option && "choices" in option && option.choices?.map(c=>c.value).join()===Object.keys(perspectives).join());
    console.info("[selfie] command verified",bot,kin.channel,"search");
    try {
      const issued=await ensure(grantCommand.toJSON());
      check(issued.applicationId===bot && issued.defaultMemberPermissions?.bitfield===0n &&
        issued.options[0]?.type===6 && issued.options[1]?.type===4);
      console.info("[selfie] grant registered",bot);
    } catch { console.warn("[selfie] grant unavailable",bot); }
    try {
      const profile=await ensure(profileCommand.toJSON());
      check(profile.applicationId===bot && profile.defaultMemberPermissions===null);
      console.info("[selfie] profile registered",bot);
    } catch { console.warn("[selfie] profile unavailable",bot); }
    try {
      const cost=await ensure(costCommand.toJSON());
      check(cost.applicationId===bot && cost.defaultMemberPermissions?.bitfield===0n);
      console.info("[selfie] admin cost command registered",bot);
    } catch { console.warn("[selfie] cost command unavailable",bot); }
}
