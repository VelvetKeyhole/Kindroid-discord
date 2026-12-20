import {ChannelType,Client,MessageFlags,OverwriteType,PermissionFlagsBits as P,SlashCommandBuilder} from "discord.js";
import type {Database} from "../database";
import {groups} from "../autonomy";
import {selfieRoster} from "./roster";

const guild="1543388507756691548", villa=groups.island.futureChannel;
const islanders=new Map([...selfieRoster].filter(([,kin])=>kin.channel===villa));
export const galleryAdmin="1549286701933789214";

export function galleryId(){
  const id=process.env.BEYOND_THE_VILLA_CHANNEL_ID?.trim();
  if(id && /^[1-9]\d{16,19}$/.test(id) && id!==villa && id!==groups.deepspace.futureChannel)return id;
}

export async function soloDestination(db:Database,bot:string){
  const home=selfieRoster.get(bot)?.channel;
  if(home!==villa)return home;
  const {rows}=await db.query("SELECT bot_id FROM selfie_private.eliminated_islanders WHERE bot_id=$1",[bot]);
  return rows.length?galleryId():villa;
}

export async function setEliminated(db:Database,bot:string,admin:string,eliminated:boolean){
  if(!islanders.has(bot))throw Error("Unknown Islander");
  if(eliminated)await db.query("INSERT INTO selfie_private.eliminated_islanders(bot_id,changed_by) VALUES ($1,$2) ON CONFLICT DO NOTHING",[bot,admin]);
  else await db.query("DELETE FROM selfie_private.eliminated_islanders WHERE bot_id=$1",[bot]);
}

// Require explicit read-only defaults. Reject role overrides and individual
// write grants except for administrator roles and verified Islander bots.
export function galleryAccess(client:Client){
  const id=galleryId();
  if(!id)return "channel ID missing or invalid";
  const ch=client.channels.cache.get(id);
  if(ch?.type!==ChannelType.GuildText || ch.guildId!==guild || !client.user)return "channel unavailable";
  const writes=P.SendMessages|P.SendMessagesInThreads|P.CreatePublicThreads|P.CreatePrivateThreads|P.AddReactions;
  const rules=ch.permissionOverwrites.cache;
  if(!rules.get(guild)?.deny.has(writes))return "check @everyone denies";
  if(!ch.permissionsFor(ch.guild.roles.everyone)?.has([P.ViewChannel,P.ReadMessageHistory]))return "check member viewing access";
  for(const rule of rules.values()){
    if(!(rule.allow.bitfield & writes))continue;
    if(rule.type===OverwriteType.Member && islanders.has(rule.id))continue;
    if(rule.type===OverwriteType.Role && ch.guild.roles.cache.get(rule.id)?.permissions.has(P.Administrator))continue;
    return "check write overrides";
  }
  if(!ch.permissionsFor(client.user)?.has([P.ViewChannel,P.SendMessages,P.AttachFiles]))return "bot needs View, Send and Attach";
  return "ready";
}

export async function registerGallery(clients:Client[],db:Database,admins:ReadonlySet<string>){
  const client=clients.find(c=>c.user?.id===galleryAdmin);
  if(!client)return;
  const choices=[...islanders].map(([value,k])=>({name:k.name,value}));
  const cmd=new SlashCommandBuilder().setName("islander").setDescription("Manage solo photo destinations")
    .setDefaultMemberPermissions(0)
    .addSubcommand(s=>s.setName("status").setDescription("List Islanders and gallery access"));
  for(const action of ["eliminate","restore"])cmd.addSubcommand(s=>s.setName(action)
    .setDescription(action==="restore"?"Return solo photos to Inside the Villa":"Route solo photos exclusively to Beyond the Villa")
    .addStringOption(o=>o.setName("kin").setDescription("Islander").setRequired(true).addChoices(...choices)));
  const server=await client.guilds.fetch(guild);
  const registered=await server.commands.create(cmd.toJSON());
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
        return name+" — "+(removed.has(value)?"eliminated":"active")+" · gallery: "+(bot?galleryAccess(bot):"offline");
      });
      await i.editReply(report.join("\n"));
    }catch{await i.editReply("Could not confirm Islander status. Check /islander status.").catch(()=>{});}
  });
  console.info("[gallery] registered",choices.length,galleryId()?"configured":"unconfigured");
}
