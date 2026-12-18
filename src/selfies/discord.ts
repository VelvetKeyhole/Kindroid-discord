import {ChatInputCommandInteraction, Client, Events, MessageFlags, SlashCommandBuilder} from "discord.js";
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
    {name:"Register — I agree to private photo storage and OpenAI use for my requests",value:"register"},
    {name:"Withdraw permission for future use",value:"withdraw"}));

const server="1543388507756691548";
const costCommand=new SlashCommandBuilder().setName("selfie-cost")
  .setDescription("View private pilot estimates and remaining reservations").setDefaultMemberPermissions(0);
export const selfieCommand = (bot:string) => new SlashCommandBuilder().setName("selfie")
  .setDescription("Request a private photo of this Kin").setDefaultMemberPermissions(null)
  .addStringOption(o=>o.setName("perspective").setDescription("Camera perspective (default: selfie)").addChoices(
    ...Object.keys(perspectives).map(value=>({name:value,value}))))
  .addStringOption(o=>o.setName("details").setDescription("Describe the image in your own words (sent to OpenAI)"))
  .addStringOption(o=>o.setName("with").setDescription("Include yourself or one other Kin").addChoices(
    {name:"Me",value:"me"},
    ...[...selfieRoster].filter(([id])=>id!==bot).map(([value,{name}])=>({name,value}))
      .sort((a,b)=>a.name.localeCompare(b.name))));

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
    const content=await memberProfile(pool,i.user,i.inCachedGuild()?i.member.displayName:i.user.displayName,
      i.options.getString("action",true)).catch(()=>"Profile update not confirmed. Please retry or contact your administrator.");
    await i.editReply({content,allowedMentions:{parse:[]}});
    return;
  }
  if(i.commandName==="selfie-cost"){
    const content=await spendingReport(pool).catch(()=>"Accounting unavailable. No image requested.");
    await i.editReply({content,allowedMentions:{parse:[]}});
    return;
  }
  let delivering=false;
  try {
    const db=await pool.connect();
    let file;
    try {
      const selection=i.options.getString("with");
      const other=selection==="me"?i.user.id:selection;
      if(selection!=="me" && other!==null && (other===bot || !selfieRoster.has(other)))
        throw new ReservationDenied("Choose a different eligible Kin.");
      const revision=async(id:string)=>(await db.query(
        "SELECT revision FROM selfie_private.identities WHERE bot_id=$1",[id])).rows[0]?.revision??0;
      file=await generateSelfie({query:db.query.bind(db)},key,bot,{
        kind:"explicit",bot,requester:i.user.id,admin,revision:await revision(bot),requestId:i.id,
        ...(other ? {companion:{bot:other,revision:await revision(other)}} : {}),
        perspective:(i.options.getString("perspective")??"selfie") as SelfieRequest["perspective"],
        details:i.options.getString("details")??undefined,
      });
    } finally { db.release(); }
    delivering=true;
    await i.editReply({files:[file],allowedMentions:{parse:[]}});
    if(!admin) await finishDelivery(pool,i.id,true).catch(()=>console.warn("[selfie] delivered, allowance pending",i.id));
  } catch (error) {
    if(delivering && !admin) await finishDelivery(pool,i.id,false).catch(()=>console.warn("[selfie] failed, allowance pending",i.id));
    const content=error instanceof ReservationDenied ? "No image requested. "+error.message
      : error instanceof ImageFailure ? error.message+" No automatic retry."
      : delivering ? "Image generated but Discord delivery was not confirmed. Check /selfie-cost before retrying."
      : "Could not validate the request or access the registry. Check /selfie-cost before retrying.";
    console.warn("[selfie]",bot,content);
    await i.editReply({content,allowedMentions:{parse:[]}});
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
    const definition=selfieCommand(bot).toJSON();
    const existing=(await guild.commands.fetch()).find(c=>c.name==="selfie" && c.type===1);
    const command=existing ? await guild.commands.edit(existing.id,definition)
      : await guild.commands.create(definition);
    const verified=await guild.commands.fetch(command.id,{force:true});
    check(verified.applicationId===bot && verified.defaultMemberPermissions===null);
    check(verified.options.length===3 && verified.options.every(o=>o.type===3 && !o.required));
    const partner=verified.options.find(o=>o.name==="with");
    const expected=new Map(selfieRoster);
    expected.delete(bot);
    check(partner && "choices" in partner && partner.choices?.length===18);
    for(const choice of partner.choices){
      const id=String(choice.value);
      if(id==="me" && choice.name==="Me") continue;
      check(expected.get(id)?.name===choice.name && expected.delete(id));
    }
    check(expected.size===0);
    const details=verified.options.find(o=>o.name==="details");
    check(details && !("choices" in details && details.choices?.length));
    const option=verified.options.find(o=>o.name==="perspective");
    check(option && "choices" in option && option.choices?.map(c=>c.value).join()===Object.keys(perspectives).join());
    let costId:string|undefined,profileId:string|undefined;
    client.on("interactionCreate",i=>{
      if(i.isChatInputCommand() && (i.commandId===command.id || i.commandId===costId || i.commandId===profileId))
        void handleSelfie(i,pool,key,admins).catch(()=>console.warn("[selfie] interaction failed"));
    });
    console.info("[selfie] command verified",bot,kin.channel);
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
