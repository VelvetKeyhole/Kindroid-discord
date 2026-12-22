import {ChannelType,Client,MessageFlags,OverwriteType,PermissionFlagsBits as P,SlashCommandBuilder} from "discord.js";
import type {Database} from "../database";
import {ensureCommand} from "../discordTraffic";
import {groups} from "../autonomy";
import {selfieRoster} from "./roster";

const guild="1543388507756691548", villa=groups.island.futureChannel;
const adrian="1549569676244287598";
const islanders=new Map([...selfieRoster].filter(([id,kin])=>kin.channel===villa || id===adrian));
export const villaKin=(id:string)=>islanders.has(id);
export const galleryAdmin="1549286701933789214";

export function galleryId(){
  const id=process.env.BEYOND_THE_VILLA_CHANNEL_ID?.trim();
  if(id && /^[1-9]\d{16,19}$/.test(id) && id!==villa && id!==groups.deepspace.futureChannel)return id;
}

export async function photoDestination(db:Database,bot:string){
  const home=selfieRoster.get(bot)?.channel;
  if(!islanders.has(bot))return home;
  const {rows}=await db.query("SELECT bot_id FROM selfie_private.eliminated_islanders WHERE bot_id=$1",[bot]);
  return rows.length?galleryId():home;
}

export async function setEliminated(db:Database,bot:string,admin:string,eliminated:boolean){
  if(!islanders.has(bot))throw Error("Unknown Islander");
  if(eliminated)await db.query("INSERT INTO selfie_private.eliminated_islanders(bot_id,changed_by) VALUES ($1,$2) ON CONFLICT DO NOTHING",[bot,admin]);
  else await db.query("DELETE FROM selfie_private.eliminated_islanders WHERE bot_id=$1",[bot]);
}

// Return only an eligible pair, never infer an assignment from chat or a prompt.
export async function currentPair(db:Database,bot:string){
  if(!villaKin(bot))return;
  const {rows:[pair]}=await db.query(`WITH match AS (
    SELECT CASE WHEN islander=$1 THEN partner ELSE islander END AS other_id
    FROM selfie_private.villa_couples WHERE islander=$1 OR partner=$1)
    SELECT p.bot_id AS partner, p.member_name IS NOT NULL AS human,
      i.revision, p.revision AS other_revision
    FROM match JOIN selfie_private.identities p ON p.bot_id=other_id
    JOIN selfie_private.identities i ON i.bot_id=$1
    WHERE i.member_name IS NULL AND i.generation_revision=i.revision AND p.generation_revision=p.revision
      AND (p.member_name IS NULL OR (p.opted_in_at IS NOT NULL AND p.speakeasy_consent_at IS NOT NULL))
      AND NOT EXISTS(SELECT FROM selfie_private.eliminated_islanders WHERE bot_id IN ($1,p.bot_id))
      AND (SELECT count(*) FROM selfie_private.refs WHERE bot_id IN ($1,p.bot_id)
        AND slot IN ('face','body') AND retired_at IS NULL)=4`,[bot]);
  if(pair && (pair.human ? !selfieRoster.has(pair.partner) : villaKin(pair.partner)))return pair;
}

// Require explicit read-only defaults. Reject role overrides and individual
// write grants except for administrator roles and verified Islander bots.
export function galleryAccess(client:Client){
  const id=galleryId();
  if(!id)return "channel ID missing or invalid";
  const ch=client.channels.cache.get(id);
  if(ch?.type!==ChannelType.GuildText || ch.guildId!==guild || !client.user)return "channel unavailable";
  const threads=P.SendMessagesInThreads|P.CreatePublicThreads|P.CreatePrivateThreads;
  const publishing=P.SendMessages|P.AttachFiles;
  const writes=threads|publishing;
  const rules=ch.permissionOverwrites.cache;
  if(!rules.get(guild)?.deny.has(writes))return "check @everyone denies";
  if(!ch.permissionsFor(ch.guild.roles.everyone)?.has([P.ViewChannel,P.ReadMessageHistory]))return "check member viewing access";
  for(const rule of rules.values()){
    if(rule.deny.has(P.AddReactions))return "check reaction denies";
    if(!(rule.allow.bitfield & writes))continue;
    if(rule.type===OverwriteType.Member && islanders.has(rule.id) && !(rule.allow.bitfield & threads))continue;
    if(rule.type===OverwriteType.Role && ch.guild.roles.cache.get(rule.id)?.permissions.has(P.Administrator))continue;
    return "check write overrides";
  }
  if(!ch.permissionsFor(ch.guild.roles.everyone)?.has(P.AddReactions))return "allow member reactions";
  if(!rules.get(client.user.id)?.allow.has(publishing))return "grant bot Send Messages and Attach Files directly";
  const effective=ch.permissionsFor(client.user);
  if(!effective?.has([P.ViewChannel,P.ReadMessageHistory,P.AddReactions,P.SendMessages,P.AttachFiles]) ||
    effective.any(threads))return "check bot posting, reactions and thread permissions";
  return "ready";
}

export async function registerGallery(clients:Client[],db:Database,admins:ReadonlySet<string>){
  const client=clients.find(c=>c.user?.id===galleryAdmin);
  if(!client)return;
  const choices=[...islanders].map(([value,k])=>({name:k.name,value}));
  const cmd=new SlashCommandBuilder().setName("islander").setDescription("Manage autonomous photo destinations")
    .setDefaultMemberPermissions(0)
    .addSubcommand(s=>s.setName("status").setDescription("List Islanders and gallery access"));
  for(const action of ["eliminate","restore"])cmd.addSubcommand(s=>s.setName(action)
    .setDescription(action==="restore"?"Return autonomous photos to the original channel":"Route autonomous photos exclusively to Beyond the Villa")
    .addStringOption(o=>o.setName("kin").setDescription("Islander").setRequired(true).addChoices(...choices)));
  const server=await client.guilds.fetch(guild);
  const registered=await ensureCommand(server,cmd.toJSON());
  if(registered.applicationId!==galleryAdmin || registered.defaultMemberPermissions?.bitfield!==0n)return;
  client.on("interactionCreate",async i=>{
    if(!i.isChatInputCommand() || i.commandId!==registered.id)return;
    try{
      await i.deferReply({flags:MessageFlags.Ephemeral});
      if(i.guildId!==guild || !admins.has(i.user.id) || !i.memberPermissions?.has(P.Administrator)){
        await i.editReply("Administrator access required.");return;
      }
      const action=i.options.getSubcommand();
      if(action==="eliminate" || action==="restore")
        await setEliminated(db,i.options.getString("kin",true),i.user.id,action==="eliminate");
      const {rows}=await db.query("SELECT bot_id FROM selfie_private.eliminated_islanders");
      const removed=new Set(rows.map(r=>r.bot_id));
      const report=choices.map(({name,value})=>{
        const bot=clients.find(c=>c.user?.id===value);
        return name+" — "+(removed.has(value)?"eliminated · gallery: "+(bot?galleryAccess(bot):"offline"):"active");
      });
      await i.editReply(report.join("\n"));
    }catch{await i.editReply("Could not confirm Islander status. Check /islander status.").catch(()=>{});}
  });
  console.info("[gallery] registered",choices.length,galleryId()?"configured":"unconfigured");
}
