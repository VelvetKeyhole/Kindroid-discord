import {ActionRowBuilder,ButtonBuilder,ButtonStyle,ComponentType,ChatInputCommandInteraction, Client, Events, MessageFlags, SlashCommandBuilder} from "discord.js";
import {readFile} from "node:fs/promises";
import {createHmac} from "node:crypto";
import {createDatabase} from "../database";
import {check} from "./registry";
import {selfieRoster} from "./roster";
import type {Pool} from "pg";
import {generateSelfie, ImageFailure, perspectives, ReservationDenied, SelfieRequest} from "./generation";
import {spendingReport} from "./accounting";

import {memberProfile,finishDelivery} from "./members";

const profileCommand=new SlashCommandBuilder().setName("selfie-profile")
  .setDescription("Manage your own private reference photos for requested images")
  .addStringOption(o=>o.setName("action").setDescription("Your consent").setRequired(true).addChoices(
    {name:"Register my likeness and review public photo consent",value:"register"},
    {name:"Acknowledge public photos (no change to references)",value:"acknowledge"},
    {name:"Withdraw permission for future use",value:"withdraw"}));

const server="1543388507756691548";
const costCommand=new SlashCommandBuilder().setName("selfie-cost")
  .setDescription("View private pilot estimates and remaining reservations").setDefaultMemberPermissions(0);
const selections=["with","with2","with3"];
export const selfieCommand = (bot:string) => {
  const command=new SlashCommandBuilder().setName("selfie")
  .setDescription("Request a photo of this Kin. Member photos are posted publicly here.").setDefaultMemberPermissions(null)
  .addStringOption(o=>o.setName("perspective").setDescription("Camera perspective (default: selfie)").addChoices(
    ...Object.keys(perspectives).map(value=>({name:value,value}))))
  .addStringOption(o=>o.setName("details").setDescription("Describe the image in your own words (sent to OpenAI)"));
  for(const name of selections) command.addStringOption(o=>o.setName(name).setDescription("Include yourself or another Kin. Choose each person once.").addChoices(
    {name:"Me",value:"me"},
    ...[...selfieRoster].filter(([id])=>id!==bot).map(([value,{name}])=>({name,value}))
      .sort((a,b)=>a.name.localeCompare(b.name))));
  return command.addStringOption(o=>o.setName("visibility").setDescription("Administrator only. Default private for admins. Member photos are always public.").setAutocomplete(true));
};

const posting=["ViewChannel","SendMessages","AttachFiles"] as const;
const disclosure="Your reference files stay private and are used with OpenAI for approved requests. "+
  "Successful member images are posted publicly in the approved channel where you request them. "+
  "AI images may contain mistakes or be rejected by the provider. "+
  "Use /selfie-profile → Withdraw to stop future use of your likeness. Existing public posts remain visible.";

export async function handleSelfie(i:ChatInputCommandInteraction, pool:Pool, key:Buffer,
  admins:ReadonlySet<string>) {
  const bot=i.client.user.id;
  const kin=selfieRoster.get(bot);
  if (!["selfie","selfie-cost","selfie-profile"].includes(i.commandName) || !kin || i.applicationId!==bot) return;
  const admin=admins.has(i.user.id) && !!i.memberPermissions?.has("Administrator");
  if (i.guildId!==server || i.channelId!==kin.channel || !i.appPermissions?.has("ViewChannel") ||
      (i.commandName==="selfie-cost" && !admin) || i.user.bot) {
    console.warn("[selfie]",bot,"authorization_denied");
    await i.reply({content:"Use this Kin's approved channel with bot channel access. Costs are administrator-only.",flags:MessageFlags.Ephemeral});
    return;
  }
  await i.deferReply({flags:MessageFlags.Ephemeral});
  if(i.commandName==="selfie-profile"){
    const action=i.options.getString("action",true);
    const update=(value:string)=>memberProfile(pool,i.user,i.inCachedGuild()?i.member.displayName:i.user.displayName,value);
    if(action!=="withdraw"){
      const register=action==="register";
      const button=new ButtonBuilder().setCustomId(i.id).setStyle(ButtonStyle.Primary)
        .setLabel(register?"Agree to storage, OpenAI use and public photos":"I acknowledge public photos");
      const message=await i.editReply({content:disclosure+(register?"":" This only acknowledges public output."),
        components:[new ActionRowBuilder<ButtonBuilder>().addComponents(button)]});
      const click=await message.awaitMessageComponent({componentType:ComponentType.Button,time:120000,
        filter:b=>b.user.id===i.user.id && b.customId===i.id}).catch(()=>null);
      if(!click){
        await i.editReply({content:"No changes made. Run /selfie-profile to try again.",components:[]});
        return;
      }
      await click.deferUpdate();
    }
    const content=await (async()=>{
      if(action==="register") await update("acknowledge");
      return update(action);
    })().catch(()=>"Profile update not confirmed. Please retry or contact your administrator.");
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
    if(publish && (!room || room.id!==kin.channel || !room.isSendable() ||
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
        if(value!=="me" && !selfieRoster.has(value)) throw new ReservationDenied("Choose an eligible Kin or Me.");
        const id=value==="me"?i.user.id:value;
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
      return;
    }
    check(room && room.id===kin.channel && room.isSendable());
    const post=await room.send({files:[file],allowedMentions:{parse:[]},nonce:i.id,enforceNonce:true});
    // A failed ephemeral receipt must never release a successfully posted allowance.
    if(!admin) await finishDelivery(pool,i.id,true,post.createdAt).catch(()=>console.warn("[selfie] delivered, allowance pending",i.id));
    await i.editReply({content:"Photo posted publicly in this channel."}).catch(()=>console.warn("[selfie] receipt failed"));
  } catch (error) {
    if(delivering && !admin) await finishDelivery(pool,i.id,false).catch(()=>console.warn("[selfie] failed, allowance pending",i.id));
    const content=error instanceof ReservationDenied ? "No image requested. "+error.message
      : error instanceof ImageFailure ? error.message+" No automatic retry."
      : delivering ? "Image generated but Discord delivery was not confirmed. Check /selfie-cost before retrying."
      : "Could not validate the request or access the registry. Check /selfie-cost before retrying.";
    console.warn("[selfie]",bot,error instanceof ReservationDenied?"request denied":"request failed");
    const message=admin ? content : delivering ? "Public delivery failed. No daily photo used."
      : error instanceof ReservationDenied || error instanceof ImageFailure ? content
      : "Photo unavailable. Please contact an administrator.";
    await i.editReply({content:message,allowedMentions:{parse:[]}});
  }
}

// Registration does not authorize a paid call. Fail closed independently of chat.
export async function startSelfiePilot(clients:Client[]) {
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
  for(const client of clients){
    const register=()=>void registerKin(client,pool,key,admins).catch(()=>
      console.warn("[selfie] registration unavailable",client.user?.id));
    if(client.isReady()) register();
    else client.once(Events.ClientReady,register);
  }
}

async function registerKin(client:Client,pool:Pool,key:Buffer,admins:ReadonlySet<string>){
    const bot=client.user?.id;
    if(!bot) return;
    const kin=selfieRoster.get(bot);
    if(!kin) return;
    const guild=await client.guilds.fetch(server);
    const channel=await guild.channels.fetch(kin.channel);
    check(channel?.viewable);
    console.info("[selfie] public permissions",bot,posting.every(p=>channel.permissionsFor(client.user!)?.has(p)));
    const definition=selfieCommand(bot).toJSON();
    const existing=(await guild.commands.fetch()).find(c=>c.name==="selfie" && c.type===1);
    const command=existing ? await guild.commands.edit(existing.id,definition)
      : await guild.commands.create(definition);
    const verified=await guild.commands.fetch(command.id,{force:true});
    check(verified.applicationId===bot && verified.defaultMemberPermissions===null);
    check(verified.options.length===6 && verified.options.every(o=>o.type===3 && !o.required));
    const visibility=verified.options.find(o=>o.name==="visibility");
    check(visibility && "autocomplete" in visibility && visibility.autocomplete);
    for(const name of selections){
      const partner=verified.options.find(o=>o.name===name);
      const expected=new Map(selfieRoster);
      expected.delete(bot);
      check(partner && "choices" in partner && partner.choices?.length===18);
      for(const choice of partner.choices){
        const id=String(choice.value);
        if(id==="me" && choice.name==="Me") continue;
        check(expected.get(id)?.name===choice.name && expected.delete(id));
      }
      check(expected.size===0);
    }
    const details=verified.options.find(o=>o.name==="details");
    check(details && !("choices" in details && details.choices?.length));
    const option=verified.options.find(o=>o.name==="perspective");
    check(option && "choices" in option && option.choices?.map(c=>c.value).join()===Object.keys(perspectives).join());
    let costId:string|undefined,profileId:string|undefined;
    client.on("interactionCreate",i=>{
      if(i.isAutocomplete() && i.commandId===command.id){
        const admin=admins.has(i.user.id) && i.memberPermissions?.has("Administrator");
        void i.respond(admin?[{name:"Private",value:"private"},{name:"Public",value:"public"}]:[]).catch(()=>{});
      }
      if(i.isChatInputCommand() && (i.commandId===command.id || i.commandId===costId || i.commandId===profileId))
        void handleSelfie(i,pool,key,admins).catch(()=>console.warn("[selfie] interaction failed"));
    });
    console.info("[selfie] command verified",bot,kin.channel,"group4");
    try {
      const profile=await guild.commands.create(profileCommand.toJSON());
      check(profile.applicationId===bot && profile.defaultMemberPermissions===null);
      profileId=profile.id;
      console.info("[selfie] profile registered",bot);
    } catch { console.warn("[selfie] profile unavailable",bot); }
    try {
      const cost=await guild.commands.create(costCommand.toJSON());
      check(cost.applicationId===bot && cost.defaultMemberPermissions?.bitfield===0n);
      costId=cost.id;
      console.info("[selfie] admin cost command registered",bot);
    } catch { console.warn("[selfie] cost command unavailable",bot); }
}
