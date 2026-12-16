import { createHash } from "node:crypto";
import { Message, MessageType, PermissionFlagsBits as P } from "discord.js";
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
    if (preview && env.AUTONOMY_KINS) console.info("[autonomy] disabled_by_flags");
    return profiles;
  }
  try {
    const owners = new Map<string, string>();
    for (const [group, data] of Object.entries(groups)) owners.set(data.futureChannel, group);
    const entries = JSON.parse(env.AUTONOMY_KINS ?? "{}") as Record<string, Profile>;
    for (const [bot, p] of Object.entries(entries)) {
      if (!id(bot) || !id(p.guild) || typeof p.group !== "string" ||
          !Object.prototype.hasOwnProperty.call(groups, p.group) || !Array.isArray(p.channels) || !p.channels.length ||
          !p.emoji || !Object.keys(p.emoji).length) throw Error();
      for (const channel of p.channels) {
        if (!id(channel) || (owners.has(channel) && owners.get(channel) !== p.group)) throw Error();
        owners.set(channel, p.group);
      }
      for (const [tone, emoji] of Object.entries(p.emoji)) {
        if (!tones.some(([key,, allowed]) => key === tone && allowed.some(e => e === emoji))) throw Error();
      }
      profiles.set(bot, p);
    }
    if (preview) console.info("[autonomy] dry_run", profiles.size ? "profiles_loaded" : "no_profiles",
      profiles.size, env.AUTONOMY_PAUSED === "false" ? "enabled" : "paused");
    return profiles;
  } catch {
    console.warn("[autonomy] invalid configuration; reactions disabled");
    return new Map();
  }
}

function choose(profile: Profile, text: string, reply: string) {
  if (/\b(death|died|grief|funeral|sorry|hurt|hate|sad|upset|angry|suicide|not funny)\b/i.test(text + " " + reply)) return;
  const tone = tones.find(([, pattern]) => pattern.test(reply)) ?? tones.find(([, pattern]) => pattern.test(text));
  return tone && profile.emoji[tone[0]];
}

// Stable 20% sample: re-delivered events never get another lottery draw.
function sample(bot: string, message: string) {
  return createHash("sha256").update(bot + ":" + message).digest().readUInt32BE() / 2 ** 32 < 0.2;
}

const reserve = `
  INSERT INTO autonomy_reactions AS r(bot_id, attempts)
  SELECT $1, ARRAY[now()] FROM autonomy_control WHERE singleton AND NOT paused
  ON CONFLICT (bot_id) DO UPDATE SET attempts = ARRAY[now()] || r.attempts[1:3]
  WHERE r.attempts[1] <= now() - interval '10 minutes'
    AND (r.attempts[4] IS NULL OR r.attempts[4] <= now() - interval '1 hour')
  RETURNING bot_id`;

export class Reactions {
  private preview = new Map<string, number[]>();
  private busy = new Set<string>();

  constructor(private profiles: Map<string, Profile>, private db?: Database,
    private env = process.env, private selected = sample) {}

  reportClients(ids: Set<string | undefined>) {
    if (this.env.AUTONOMY_DRY_RUN === "false") return;
    for (const bot of this.profiles.keys()) {
      console.info("[autonomy]", bot, ids.has(bot) ? "client_matched" : "client_unmatched");
    }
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
    if (!m.channel.permissionsFor(bot)?.has([P.ViewChannel, P.ReadMessageHistory, P.AddReactions])) {
      console.info("[autonomy]", bot, "missing_permission");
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
        this.preview.set(bot, [now, ...recent]);
        console.info("[autonomy]", bot, "would_react", emoji);
        return;
      }
      stage = "storage";
      if (!this.db) throw Error();
      if (!(await this.db.query(reserve, [bot])).rows.length) return;
      const control = await this.db.query("SELECT paused FROM autonomy_control WHERE singleton");
      if (control.rows[0]?.paused !== false || this.paused() || !fresh()) return;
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
