import { createHash } from "node:crypto";
import { ChannelType, Client, Message, MessageType, PermissionFlagsBits as P, TextChannel } from "discord.js";
import type { Database } from "./database";

// Reserved destinations only. Neither grants reaction permission by itself.
export const groups = {
  deepspace: { futureChannel: "1543547520444272690", intervalMinutes: 180, phaseMinutes: 0 },
  island: { futureChannel: "1575498734324818000", intervalMinutes: 180, phaseMinutes: 90 },
} as const;

// Planning defaults only. The existing Discord chain guard does not consume these.
export const proposedConversationLimits = {
  maxAutomaticMessages: 6, maxPerKin: 3, maxKins: 3, durationMinutes: 10, cooldownMinutes: 30,
} as const;

const tones = [
  ["celebrate", /\b(congrats|congratulations|won|hooray|yay|proud of you)\b|🎉/i, ["🎉","🔥","👏","🥳"]],
  ["amused", /\b(lol|lmao|ha(ha)+|hilarious|hehe)\b|😂|🤣/i, ["😂","🤣","😏","😄"]],
  ["warm", /\b(thanks|thank you|appreciate you|love you|so sweet)\b|❤️|🥰/i, ["❤️","🥰","🫶","😊","🤍"]],
  ["surprised", /\b(wow|no way|omg)\b|😮/i, ["👀","😮","😳","🤯"]],
  ["agreement", /\b(i agree|exactly right|couldn['’]t agree more)\b/i, ["👍","💯","🤝"]],
  ["encouragement", /\b(you got this|you['’]ve got this|good luck|rooting for you)\b/i, ["💪","🍀","🙌"]],
  ["curious", /\b(tell me more|now i['’]m curious|what happens next)\b/i, ["🤔","🧐","👂"]],
] as const;

type Profile = {
  group: keyof typeof groups;
  guild: string;
  channels: string[];
  emoji: Partial<Record<typeof tones[number][0], string>>;
};
const id = (v: unknown) => typeof v === "string" && /^[1-9]\d{16,19}$/.test(v);

export function loadAutonomy(env = process.env): Map<string, Profile> {
  const profiles = new Map<string, Profile>();
  const preview = env.AUTONOMY_DRY_RUN !== "false";
  if (env.AUTONOMY_ENABLED !== "true" || env.AUTONOMY_REACTIONS_ENABLED !== "true") {
    if (env.AUTONOMY_KINS) console.info("[autonomy] disabled_by_flags");
    return profiles;
  }
  try {
    const owners = new Map<string, string>();
    for (const [group, data] of Object.entries(groups)) owners.set(data.futureChannel, group);
    const entries = JSON.parse(env.AUTONOMY_KINS ?? "{}") as Record<string, Profile>;
    if (!entries || Array.isArray(entries) || typeof entries !== "object") throw Error();
    const guilds = new Map<string, string>();
    for (const [bot, p] of Object.entries(entries)) {
      if (!id(bot) || !id(p.guild) || typeof p.group !== "string" ||
          !Object.prototype.hasOwnProperty.call(groups, p.group) || !Array.isArray(p.channels) || !p.channels.length ||
          !p.emoji || !Object.keys(p.emoji).length || new Set(p.channels).size !== p.channels.length) throw Error();
      for (const channel of p.channels) {
        if (!id(channel) || (owners.has(channel) && owners.get(channel) !== p.group) ||
            (guilds.has(channel) && guilds.get(channel) !== p.guild)) throw Error();
        owners.set(channel, p.group);
        guilds.set(channel, p.guild);
      }
      for (const [tone, emoji] of Object.entries(p.emoji)) {
        if (!tones.some(([key,, allowed]) => key === tone && allowed.some(e => e === emoji))) throw Error();
      }
      profiles.set(bot, p);
    }
    console.info("[autonomy]", preview ? "dry_run" : "live", profiles.size ? "profiles_loaded" : "no_profiles",
      profiles.size, env.AUTONOMY_PAUSED === "false" ? "enabled" : "paused");
    return profiles;
  } catch {
    console.warn("[autonomy] invalid configuration; reactions disabled");
    return new Map();
  }
}

const sensitive = [
  /\b(death|dead|dying|died|grief|grieving|funeral|passed away|loss|sorry|hurt|hate|sad|upset|angry|not funny)\b/i,
  /\b(suicid\w*|self[- ]?harm\w*|kill myself|end my life|panic attacks?|depress\w*|trauma\w*|overdose\w*|crisis)\b/i,
  /\b(abuse\w*|assault\w*|rape\w*|harass\w*|bullied|bullying|violence|unsafe|emergency|hospital\w*|miscarriage|cancer)\b/i,
  /\b(not (okay|ok|fine)|need help|don['’]?t react|do not react|no reactions?|please stop)\b/i,
];

function choose(profile: Profile, text: string, reply: string) {
  const context = (text + " " + reply).normalize("NFKC").replace(/[\u200b-\u200d\ufeff*_~]/g, "").replace(/\s+/g, " ");
  if (sensitive.some(pattern => pattern.test(context))) return;
  const tone = tones.find(([, pattern]) => pattern.test(reply)) ?? tones.find(([, pattern]) => pattern.test(text));
  return tone && profile.emoji[tone[0]];
}

// Stable 60% sample: re-delivered events never get another lottery draw.
function sample(bot: string, message: string) {
  return createHash("sha256").update(bot + ":" + message).digest().readUInt32BE() / 2 ** 32 < 0.6;
}

const required = {
  ViewChannel: P.ViewChannel, ReadMessageHistory: P.ReadMessageHistory,
  SendMessages: P.SendMessages, AddReactions: P.AddReactions,
};

const restricted = /private|confessional|production|staff.only|mod.only/i;
const villaGuild = "1543388507756691548";
const villaChannel = "1575498734324818000";

export class Reactions {
  private preview = new Map<string, number[]>();
  private previewClaims = new Map<string, { bots: Set<string>; expires: number }>();
  private busy = new Set<string>();
  private denied = new Set<string>();
  private invalidScopes = false;

  constructor(private profiles: Map<string, Profile>, private db?: Database,
    private env = process.env, private selected = sample) {
    // Scope metadata can veto a reaction, never grant channel access.
    try {
      const contexts = JSON.parse(env.MEMORY_CONTEXTS || "[]");
      if (!Array.isArray(contexts)) throw Error();
      for (const row of contexts) {
        if (row.visibility !== undefined && row.visibility !== "public") {
          if (!id(row.channelId) && !id(row.categoryId)) throw Error();
          if (row.channelId) this.denied.add(row.channelId);
          if (row.categoryId) this.denied.add(row.categoryId);
        }
      }
    } catch {
      this.invalidScopes = true;
      console.warn("[autonomy] invalid scope configuration; reactions disabled");
    }
  }

  private channelIssue(channel: TextChannel, bot: string) {
    const villa = channel.guildId === villaGuild && channel.id === villaChannel;
    if (this.invalidScopes || this.denied.has(channel.id) ||
        (channel.parentId && (this.denied.has(channel.parentId) || !channel.parent)) ||
        restricted.test(channel.name) || restricted.test(channel.parent?.name ?? "") ||
        (!villa && !channel.permissionsFor(channel.guild.roles.everyone)?.has(P.ViewChannel))) return "restricted_channel";
    const permissions = channel.permissionsFor(bot);
    const missing = Object.entries(required).filter(([, bit]) => !permissions?.has(bit)).map(([key]) => key);
    return missing.length ? "missing_permission " + missing.join(",") : undefined;
  }

  reportClients(clients: Client[]) {
    const byId = new Map(clients.map(c => [c.user?.id, c]));
    let matched = 0, available = 0, ready = 0, missing = 0, configured = 0;
    const approvedGuilds = new Set([...this.profiles.values()].map(profile => profile.guild));
    function isMember(client: Client, guildId: string) {
      const guild = client.guilds?.cache.get(guildId);
      return guild?.available && client.user && guild.members.me?.id === client.user.id;
    }
    for (const guildId of approvedGuilds) {
      for (const client of clients) {
        if (client.user && isMember(client, guildId)) {
          console.info("[autonomy] bot_identity", client.user.id, JSON.stringify(client.user.username), "guild", guildId);
          // Readiness only. Never add an unconfigured account to the reaction profiles.
          if (guildId === villaGuild && !this.profiles.get(client.user.id)?.channels.includes(villaChannel)) {
            try {
              const channel = client.channels.cache.get(villaChannel);
              const issue = channel?.type === ChannelType.GuildText && channel.guildId === villaGuild
                ? this.channelIssue(channel, client.user.id) : "channel_unavailable";
              console.info("[autonomy] villa_check", client.user.id, issue ?? "permissions_ready");
            } catch {
              console.warn("[autonomy] villa_check", client.user.id, "channel_check_failed");
            }
          }
        } else if (client.user && guildId === villaGuild && /^[xz]avier$/i.test(client.user.username)) {
          console.info("[autonomy] membership_unverified", client.user.id, JSON.stringify(client.user.username), guildId);
        }
      }
    }
    for (const [bot, profile] of this.profiles) {
      const client = byId.get(bot);
      console.info("[autonomy]", bot, client ? "client_matched" : "client_unmatched");
      configured += profile.channels.length;
      if (!client) continue;
      matched++;
      if (!isMember(client, profile.guild)) {
        console.warn("[autonomy]", bot, "membership_unverified");
        continue;
      }
      for (const channelId of profile.channels) {
        try {
          const channel = client.channels.cache.get(channelId);
          if (channel?.type !== ChannelType.GuildText || channel.guildId !== profile.guild) {
            console.warn("[autonomy]", bot, channelId, "channel_unavailable");
            continue;
          }
          available++;
          const issue = this.channelIssue(channel, bot);
          if (!issue) ready++;
          if (issue?.startsWith("missing_permission")) missing++;
          console.info("[autonomy]", bot, channelId, issue ?? "channel_ready");
        } catch {
          console.warn("[autonomy]", bot, channelId, "channel_check_failed");
        }
      }
    }
    console.info("[autonomy] registered", this.profiles.size, "matched", matched,
      "configured_channels", configured, "available", available, "ready", ready, "missing_permissions", missing);
  }

  // Synchronous check and claim across all clients in this preview process.
  private previewAllowed(bot: string, message: string, now: number) {
    for (const [key, record] of this.previewClaims) {
      if (record.expires <= now) this.previewClaims.delete(key);
    }
    const claim = this.previewClaims.get(message) ?? { bots: new Set<string>(), expires: now + 600000 };
    if (claim.bots.has(bot) || claim.bots.size >= 2) return false;
    claim.bots.add(bot);
    this.previewClaims.set(message, claim);
    return true;
  }

  // Only human guild mentions and potential replies for opted-in clients.
  // Never log message data, author IDs, channel IDs or environment values.
  trace(m: Message, reason: string) {
    if (this.env.AUTONOMY_DRY_RUN === "false" || !m.guildId || m.author.bot || m.webhookId) return;
    const bot = m.client.user?.id;
    const profile = bot && this.profiles.get(bot);
    if (!profile) return;
    const mentioned = m.mentions.users.has(bot);
    const target = m.mentions.repliedUser?.id;
    if (!mentioned && (m.type !== MessageType.Reply || (target && target !== bot))) return;
    if (!mentioned && !target && (m.guildId !== profile.guild || !profile.channels.includes(m.channelId))) return;
    console.info("[autonomy]", bot, reason);
  }

  offer(message: Message, reply = "") {
    // Never await optional work in the conversation queue.
    void this.consider(message, reply).catch(() => console.warn("[autonomy] reaction failed"));
  }

  private paused() {
    return this.env.AUTONOMY_PAUSED !== "false" || this.env.AUTONOMY_ENABLED !== "true" ||
      this.env.AUTONOMY_REACTIONS_ENABLED !== "true";
  }

  async consider(m: Message, reply = "") {
    const bot = m.client.user?.id;
    const p = bot && this.profiles.get(bot);
    if (!bot || !p || m.author.bot || m.webhookId || !m.guildId) return;
    if (this.paused()) return this.trace(m, "paused");
    if (this.busy.has(bot)) return this.trace(m, "busy");
    if (m.guildId !== p.guild) return this.trace(m, "wrong_guild");
    if (!p.channels.includes(m.channelId)) return this.trace(m, "wrong_channel");
    if (m.system || ![MessageType.Default, MessageType.Reply].includes(m.type)) return this.trace(m, "unsupported_type");

    const direct = m.mentions.users.has(bot) && (m.content.includes("<@" + bot + ">") || m.content.includes("<@!" + bot + ">"));
    if (!direct && (m.type !== MessageType.Reply || m.reference?.channelId !== m.channelId ||
        !m.reference.messageId || (m.mentions.repliedUser && m.mentions.repliedUser.id !== bot))) return this.trace(m, "invalid_target");
    const emoji = choose(p, m.content, reply);
    if (!emoji) return this.trace(m, m.content || reply ? "abstained" : "empty_content");
    if (!this.selected(bot, m.id)) return this.trace(m, "sample_rejected");
    const fresh = () => Date.now() - m.createdTimestamp < 120_000 && m.createdTimestamp <= Date.now() + 5000;
    if (!fresh() || !m.inGuild()) return this.trace(m, "stale_or_unavailable");
    if (m.channel.type !== ChannelType.GuildText || m.channel.id !== m.channelId ||
        m.channel.guildId !== p.guild) return this.trace(m, "unsupported_channel");
    const issue = this.channelIssue(m.channel, bot);
    if (issue) {
      console.info("[autonomy]", bot, issue);
      return;
    }

    this.busy.add(bot);
    let stage = "reference";
    try {
      if (!direct && !m.mentions.repliedUser && (await m.fetchReference()).author.id !== bot) return this.trace(m, "reference_mismatch");
      if (this.paused()) return this.trace(m, "paused");
      if (!fresh()) return this.trace(m, "stale_or_unavailable");
      if (this.env.AUTONOMY_DRY_RUN !== "false") {
        const now = Date.now();
        const recent = (this.preview.get(bot) ?? []).filter(t => now - t < 3600000);
        if (recent.length >= 4) return this.trace(m, "hourly_limit");
        if (recent.length && now - recent[0] < 600000) return this.trace(m, "cooldown");
        if (!this.previewAllowed(bot, m.id, now)) return this.trace(m, "message_limit");
        this.preview.set(bot, [now, ...recent]);
        console.info("[autonomy]", bot, "would_react", emoji);
        return;
      }
      stage = "storage";
      if (!this.db) throw Error();
      const result = await this.db.query("SELECT autonomy_claim_reaction($1, $2) AS decision", [bot, m.id]);
      if (result.rows[0]?.decision !== "reserved") {
        if (result.rows[0]?.decision === "message_limit") console.info("[autonomy]", bot, "message_limit");
        return;
      }
      const control = await this.db.query("SELECT paused FROM autonomy_control WHERE singleton");
      if (control.rows[0]?.paused !== false || this.paused() || !fresh() || this.channelIssue(m.channel, bot)) return;
      stage = "discord";
      await m.react(emoji);
      console.info("[autonomy]", bot, "reacted");
    } catch {
      console.warn("[autonomy]", bot, stage, "failed");
    } finally {
      this.busy.delete(bot);
    }
  }
}
