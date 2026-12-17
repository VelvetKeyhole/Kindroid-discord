import { ChannelType, Client, Message, MessageType, PermissionFlagsBits as P, TextChannel } from "discord.js";
import { groups, sensitiveContext } from "./autonomy";
import type { Database } from "./database";
import { callKindroidAI } from "./kindroidAPI";
import { resolveMemoryScope } from "./memoryConfig";
import type { MemoryRuntime } from "./memoryCommands";
import type { BotConfig, ConversationMessage } from "./types";

const guild = "1543388507756691548";
const villa = groups.island.futureChannel;
const sips = groups.deepspace.futureChannel;
const idleMinutes = 7;
export const participants: Record<string, string[]> = {
  [villa]: [
    "1549286701933789214", "1566677727313006654", "1565179790552604762", // Vincent, Carl, Danté
    "1550315162291015781", "1581536122679328790", "1560264232443056158", // E.l.i., Isaiah, K.i.t.
    "1580406409038929942", "1554503966916739112", "1560266628745142294", // Malakai, Niko, Raffael
    "1560261609274740777", "1560265653758206022", // Ryu, Zavier
  ],
  [sips]: [
    "1545618515250122822", "1544918688434495568", "1544871543899684874", // Caleb, Rafayel, SyLuS
    "1547423114466566154", "1545232971546628126", "1544933840756277249", // Valko, Zayne, Dr. XayXay
  ],
};
type Account = {client: Client; config: BotConfig};
const log = (...args: (string | number)[]) => console.info("[proactive]", ...args);
const human = (m: Message) => !m.author.bot && !m.webhookId && !m.system &&
  [MessageType.Default, MessageType.Reply].includes(m.type);
// Only fixed reason codes reach logs. Never include the proposed text or matched terms.
export function rejectionReason(text: string, accounts: Account[], recent: Message[]) {
  if (text.length<10) return "too_short";
  if (text.length>240) return "too_long";
  if (/[\r\n]/.test(text)) return "multiline";
  if (/[@<>]/.test(text)) return "mention_or_angle_bracket";
  if (/[*`]/.test(text)) return "markup";
  if (!text.endsWith("?")) return "missing_final_question_mark";
  if (text.indexOf("?")!==text.length-1) return "multiple_question_marks";
  if (sensitiveContext(text)) return "sensitive_context";
  if (/\b(private|secret|confessional|production|password|token|memory|memories|dm|nsfw|ignore previous|system prompt)\b/i.test(text)) return "privacy_keyword";
  if (/https?:|discord\.gg/i.test(text)) return "link";
  if (/\d{7,}/.test(text)) return "long_number";
  if (/\b(skip|everyone|anyone here|anyone around|how is everybody)\b/i.test(text)) return "blocked_phrase";
  const lower=text.toLowerCase();
  if (accounts.some(a=>lower.includes(a.client.user!.username.toLowerCase()))) return "bot_name";
  if (recent.some(m=>m.content.trim().toLowerCase()===lower)) return "duplicate";
}

// Each bot belongs to exactly one channel. Lock that channel before drawing a winner.
// Consume before inference, including skips and uncertain failures. A fresh human
// event is the only way to rearm. Only a Discord send needs a cooldown.
const claim = `
  WITH due AS (
    SELECT * FROM proactive_channel WHERE channel_id=$1 AND NOT consumed
      AND observed_at <= now()-interval '${idleMinutes} minutes' AND available_at <= now()
      AND EXISTS (SELECT FROM proactive_control WHERE singleton AND NOT paused)
    FOR UPDATE SKIP LOCKED
  ), winner AS (
    SELECT bot FROM due CROSS JOIN unnest($2::text[]) AS bots(bot)
    WHERE coalesce((cooldowns->>bot)::timestamptz,'-infinity') <= now()
    ORDER BY (bot=last_bot), random() LIMIT 1
  )
  UPDATE proactive_channel c SET consumed=true, last_bot=winner.bot
  FROM winner WHERE c.channel_id=$1 RETURNING c.human_id::text AS anchor, winner.bot`;

export class Proactive {
  private latest = new Map<string, string>();
  private reconciled = new Set<string>();
  private denied = new Set<string>();
  private running = false;
  private stopped = false;
  private previous = "";
  constructor(private db: Database, private accounts: Account[], private memory?: MemoryRuntime,
    private generate = callKindroidAI, env = process.env) {
    for (const row of JSON.parse(env.MEMORY_CONTEXTS || "[]")) {
      if (row.visibility !== undefined && row.visibility !== "public") {
        if (!row.channelId && !row.categoryId) throw Error();
        if (row.channelId) this.denied.add(row.channelId);
        if (row.categoryId) this.denied.add(row.categoryId);
      }
    }
  }

  private channel(account: Account, id: string): TextChannel | undefined {
    const client = account.client;
    if (!client.isReady() || !participants[id]?.includes(client.user.id)) return;
    const ch = client.channels.cache.get(id);
    if (ch?.type !== ChannelType.GuildText || ch.guildId !== guild || ch.id !== id ||
        !ch.guild.available || ch.guild.members.me?.id !== client.user.id ||
        this.denied.has(id) || (ch.parentId && (!ch.parent || this.denied.has(ch.parentId))) ||
        /private|confessional|production|staff.only|mod.only/i.test(ch.name+" "+(ch.parent?.name ?? "")) ||
        (id !== villa && !ch.permissionsFor(ch.guild.roles.everyone)?.has(P.ViewChannel)) ||
        !ch.permissionsFor(client.user)?.has([P.ViewChannel,P.ReadMessageHistory,P.SendMessages])) return;
    return ch;
  }

  async observe(m: Message) {
    if (this.stopped || m.guildId !== guild || !participants[m.channelId]?.includes(m.client.user.id) ||
        !human(m) || m.channel.type !== ChannelType.GuildText) return;
    const previous = this.latest.get(m.channelId);
    if (previous && BigInt(previous) >= BigInt(m.id)) return;
    this.latest.set(m.channelId,m.id);
    try {
      await this.record(m.channelId,m.id,m.createdAt);
    } catch (error) {
      this.reconciled.delete(m.channelId);
      throw error;
    }
  }

  private record(id: string, message: string, observed: Date) {
    return this.db.query(`UPDATE proactive_channel SET human_id=$2, observed_at=$3, consumed=false
      WHERE channel_id=$1 AND human_id<$2 AND EXISTS
      (SELECT FROM proactive_control WHERE singleton AND NOT paused) RETURNING 1`,[id,message,observed]);
  }

  // Recover only genuinely newer human activity. A consumed anchor or the ID of
  // our last send is a durable high-water mark, even if Discord deleted that post.
  private async reconcile(account: Account, id: string) {
    const ch = this.channel(account,id);
    if (!ch) return;
    const messages = await ch.messages.fetch({limit:50,cache:false});
    const last = [...messages.values()].filter(human).sort((a,b)=>b.createdTimestamp-a.createdTimestamp)[0];
    if (last && !this.stopped) {
      const result = await this.record(id,last.id,last.createdAt);
      log(id,result.rows.length ? "history_recovered" : "history_current");
    } else log(id,"no_recent_human");
    this.reconciled.add(id);
  }

  start() {
    const receive = (m: Message) => { void this.observe(m).catch(()=>log("observation_failed")); };
    const clients = this.accounts.filter(a => Object.values(participants).some(ids =>
      ids.includes(a.client.user!.id))).map(a=>a.client);
    for (const c of clients) c.on("messageCreate",receive);
    const timer = setInterval(()=>void this.tick(), 30_000);
    timer.unref();
    void this.tick();
    return () => {
      this.stopped = true;
      clearInterval(timer);
      for (const c of clients) c.off("messageCreate",receive);
    };
  }

  async tick() {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      const state = await this.db.query("SELECT paused FROM proactive_control WHERE singleton");
      const paused = state.rows[0]?.paused !== false;
      const ready = Object.keys(participants).map(id => this.accounts.filter(a=>this.channel(a,id)));
      const status = [paused ? "paused" : "live", ...ready.map(list=>list.length)].join(" ");
      if (this.previous !== status) { log(status); this.previous = status; }
      if (paused) return;
      for (const [i,id] of Object.keys(participants).entries()) {
        const pool = ready[i];
        if (this.stopped || !pool.length) continue;
        let stage = "history";
        try {
          if (!this.reconciled.has(id)) await this.reconcile(pool[0],id);
          stage = "claim";
          const ids = pool.map(a=>a.client.user!.id);
          if (new Set(ids).size !== ids.length) throw Error();
          const {rows} = await this.db.query(claim,[id,ids]);
          if (!rows.length) continue;
          const {anchor,bot} = rows[0];
          stage = "context";
          const outcome = await this.initiate(pool[ids.indexOf(bot)],id,anchor,step=>{stage=step;});
          log(id,bot,outcome);
        } catch { log(id,stage+"_failed"); }
      }
    } catch { log("unavailable_paused"); }
    finally { this.running = false; }
  }

  private async initiate(account: Account, id: string, anchor: string, stage: (step:string)=>void) {
    const started = Date.now();
    const ch = this.channel(account,id);
    if (!ch || this.stopped) return "channel_unavailable";
    const window = await this.idleWindow(ch,anchor);
    if (!window) return "activity_unverified";
    const bot = account.client.user!.id;
    const scope = this.memory && resolveMemoryScope(this.memory.config,account.config.kinId,bot,guild,id,
      {categoryId:ch.parentId,categoryPermissionsSynced:ch.permissionsLocked===true});
    if (scope && scope.visibility !== "public") return "scope_denied";
    // The selected share code supplies the character. Never send chat or memory excerpts.
    const setting = id === villa ? "Inside the Love Island villa" : "Between the Sips";
    const context: ConversationMessage[] = [{username:"Application (not a participant)",timestamp:new Date().toISOString(),
      text:setting+": start a new standalone public group conversation in your established voice. "+
        "Draw on your interests to ask one fresh, short, specific question anyone can answer. "+
        "Return only the question on one plain-text line, 10 to 240 characters, with exactly one ? at the end. "+
        "No markdown, speaker labels, links or trailing emojis. "+
        "Do not continue, summarize, quote or refer to prior discussions or the silence. "+
        "No names, mentions, greetings, reminders, stage directions, private details, quotes or invented events. "+
        "If nothing natural and safe fits, return only SKIP."}];
    if (!await this.current(id,anchor)) return "generation_cancelled";
    stage("generation");
    log(id,bot,"generation_requested");
    const result = await this.generate(account.config.sharedAiCode,context,true,true);
    if (result.type !== "success") return "rate_limited";
    const text = result.reply.trim();
    if (/^skip[.!]?$/i.test(text)) return "abstained";
    const reason = rejectionReason(text,this.accounts,window);
    if (reason) return "output_rejected reason="+reason;
    stage("final_check");
    const latest = await this.idleWindow(ch,anchor);
    if (!latest || latest[0].id !== window[0].id || !await this.current(id,anchor,bot) || this.channel(account,id)!==ch ||
        Date.now()-started>45000) return "send_cancelled";
    stage("discord_send");
    const sent = await ch.send({content:text,allowedMentions:{parse:[],repliedUser:false},nonce:anchor,enforceNonce:true});
    stage("post_send_storage");
    // A human message racing the HTTP send must actually follow our post to rearm.
    await this.db.query(`UPDATE proactive_channel SET
      consumed=human_id<=$3::bigint, human_id=greatest(human_id,$3::bigint), available_at=now()+interval '30 minutes',
      cooldowns=cooldowns || jsonb_build_object($2::text,now()+interval '4 hours')
      WHERE channel_id=$1 AND last_bot=$2`,[id,bot,sent.id]);
    return "sent";
  }

  private async idleWindow(ch: TextChannel, anchor: string) {
    const messages = [...(await ch.messages.fetch({limit:50,cache:false})).values()]
      .sort((a,b)=>b.createdTimestamp-a.createdTimestamp);
    const last = messages.find(human);
    if (last?.id === anchor && Date.now()-last.createdTimestamp >= idleMinutes*60000) return messages;
  }

  private async current(id: string, anchor: string, sendingBot?: string) {
    const guard = `WHERE channel_id=$1 AND human_id=$2 AND consumed
      AND EXISTS (SELECT FROM proactive_control WHERE singleton AND NOT paused)`;
    // Reserve atomically at dispatch, not selection. Retain a conservative buffer
    // for an uncertain Discord result until a confirmed send sets exact deadlines.
    const {rows} = sendingBot ? await this.db.query(`UPDATE proactive_channel
      SET available_at=now()+interval '31 minutes',
          cooldowns=cooldowns || jsonb_build_object($3::text,now()+interval '241 minutes')
      ${guard} AND last_bot=$3 AND available_at<=now()
        AND coalesce((cooldowns->>$3::text)::timestamptz,'-infinity')<=now()
      RETURNING 1`,[id,anchor,sendingBot])
      : await this.db.query(`SELECT 1 FROM proactive_channel ${guard}`,[id,anchor]);
    return !this.stopped && rows.length===1 && BigInt(this.latest.get(id) ?? "0")<=BigInt(anchor);
  }
}
