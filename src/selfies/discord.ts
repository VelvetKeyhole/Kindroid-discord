import {ChatInputCommandInteraction, Client, MessageFlags, SlashCommandBuilder} from "discord.js";
import {readFile} from "node:fs/promises";
import {createDatabase} from "../database";
import {check,readReference,slots} from "./registry";
import type {Pool} from "pg";
import {generateSelfie, perspectives, SelfieRequest} from "./generation";
import {spendingReport} from "./accounting";

const vincent = "1549286701933789214";
const server="1543388507756691548";
const costCommand=new SlashCommandBuilder().setName("selfie-cost")
  .setDescription("View private pilot estimates and remaining reservations").setDefaultMemberPermissions(0);
export const selfieCommand = new SlashCommandBuilder().setName("selfie")
  .setDescription("Request a private Vincent selfie").setDefaultMemberPermissions(0)
  .addStringOption(o=>o.setName("scene").setDescription("Setting").addChoices(
    ...["kitchen","beach","indoors","outdoors"].map(value=>({name:value,value}))))
  .addStringOption(o=>o.setName("expression").setDescription("Expression").addChoices(
    ...["neutral","smile","playful"].map(value=>({name:value,value}))))
  .addStringOption(o=>o.setName("perspective").setDescription("Camera perspective (default: selfie)").addChoices(
    ...Object.keys(perspectives).map(value=>({name:value,value}))))
  .addStringOption(o=>o.setName("details").setDescription("Optional scene details sent to OpenAI"));

export async function handleSelfie(i:ChatInputCommandInteraction, pool:Pool, key:Buffer,
  admins:ReadonlySet<string>) {
  if (!["selfie","selfie-cost"].includes(i.commandName) || i.client.user.id!==vincent || i.applicationId!==vincent) return;
  if (i.guildId!==server || i.channelId!=="1575498734324818000" ||
      !admins.has(i.user.id) || !i.memberPermissions?.has("Administrator") || i.user.bot) {
    await i.reply({content:"This pilot is restricted.",flags:MessageFlags.Ephemeral});
    return;
  }
  await i.deferReply({flags:MessageFlags.Ephemeral});
  if(i.commandName==="selfie-cost"){
    const content=await spendingReport(pool).catch(()=>"Accounting unavailable. No image requested.");
    await i.editReply({content,allowedMentions:{parse:[]}});
    return;
  }
  try {
    const db=await pool.connect();
    let file;
    try {
      file=await generateSelfie({query:db.query.bind(db)},key,i.client.user.id,{
        kind:"explicit",bot:vincent,revision:3,requestId:i.id,
        scene:(i.options.getString("scene")??"kitchen") as SelfieRequest["scene"],
        expression:(i.options.getString("expression")??"neutral") as SelfieRequest["expression"],
        perspective:(i.options.getString("perspective")??"selfie") as SelfieRequest["perspective"],
        details:i.options.getString("details")??undefined,
      });
    } finally { db.release(); }
    await i.editReply({files:[file],allowedMentions:{parse:[]}});
  } catch (error) {
    await i.editReply({content:error instanceof Error && error.message==="Image access denied"
      ? "OpenAI denied image access. Check project permissions and model access. No automatic retry."
      : error instanceof Error && error.message==="Generation not authorized"
      ? "No image requested. Check the pilot pause, approval, cooldown or budget."
      : "Selfie unavailable. No automatic retry."});
  }
}

// Registration does not authorize a paid call. Fail closed independently of chat.
export async function startSelfiePilot(clients:Client[]) {
  const path=process.env.SELFIE_REFERENCE_KEY_FILE;
  if (!path) return;
  const client=clients.find(c=>c.user?.id===vincent);
  const admins=new Set((process.env.MEMORY_ADMIN_USER_IDS??"").split(",").map(s=>s.trim()).filter(Boolean));
  check(client && admins.size>0);
  if (!client.isReady()) {
    client.once("clientReady",()=>void startSelfiePilot(clients).catch(()=>console.warn("[selfie] disabled: configuration")));
    return;
  }
  const key=await readFile(path);
  const pool=createDatabase();
  let stage="references";
  try {
    check(key.length===32);
    const db=await pool.connect();
    try {
      await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const {rows}=await db.query(`SELECT revision FROM selfie_private.identities
        WHERE bot_id=$1 AND revision=3`,[vincent]);
      check(rows.length===1);
      for(const slot of slots){
        const image=await readReference({query:db.query.bind(db)},key,vincent,slot);
        check(image);
        image.fill(0);
      }
      console.info("[selfie] Vincent revision 3 decrypted 3/3");
    } finally { db.release(true); }
    stage="registration";
    const guild=await client.guilds.fetch(server);
    const definition=selfieCommand.toJSON();
    const existing=(await guild.commands.fetch()).find(c=>c.name==="selfie" && c.type===1);
    const command=existing ? await guild.commands.edit(existing.id,definition)
      : await guild.commands.create(definition);
    const verified=await guild.commands.fetch(command.id,{force:true});
    check(verified.applicationId===vincent && verified.defaultMemberPermissions?.bitfield===0n);
    const option=verified.options.find(o=>o.name==="perspective");
    check(option && "choices" in option && option.choices?.map(c=>c.value).join()===Object.keys(perspectives).join());
    console.info("[selfie] verified perspectives",Object.keys(perspectives).join(" "));
    let costId:string|undefined;
    client.on("interactionCreate",i=>{
      if(i.isChatInputCommand() && (i.commandId===command.id || i.commandId===costId))
        void handleSelfie(i,pool,key,admins).catch(()=>console.warn("[selfie] interaction failed"));
    });
    console.info("[selfie] Vincent admin command registered");
    try {
      const cost=await guild.commands.create(costCommand.toJSON());
      check(cost.applicationId===vincent && cost.defaultMemberPermissions?.bitfield===0n);
      costId=cost.id;
      console.info("[selfie] admin cost command registered");
    } catch { console.warn("[selfie] cost command unavailable"); }
  } catch {
    key.fill(0);
    await pool.end();
    console.warn("[selfie] disabled",stage);
  }
}
