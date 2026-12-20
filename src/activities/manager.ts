import type { Client } from "discord.js";
import { Pool } from "pg";
import { Activity, eligible, formatActivity, Profile, selectActivity, vincent } from "./library";
import { ActivityStore, Mode, Rotation } from "./store";
import { additionalProfiles } from "./profiles";

const minute = 60_000;
const log = (...fields: (string | number)[]) => console.info("[activities]", ...fields);

function flag(value: string | undefined, fallback: boolean) {
  if (value === undefined) return fallback;
  if (value !== "true" && value !== "false") throw Error();
  return value === "true";
}

export function settings(env: NodeJS.ProcessEnv) {
  const min = Number(env.ACTIVITIES_MIN_MINUTES ?? 180);
  const max = Number(env.ACTIVITIES_MAX_MINUTES ?? 360);
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 15 || max < min || max > 1440) throw Error();
  const clock = env.ACTIVITIES_TIMEZONE ? new Intl.DateTimeFormat("en-GB", {
    timeZone: env.ACTIVITIES_TIMEZONE, hour: "2-digit", hourCycle: "h23",
  }) : undefined;
  return { min, max, clock, enabled: flag(env.ACTIVITIES_ENABLED, false),
    paused: flag(env.ACTIVITIES_PAUSED, true), dryRun: flag(env.ACTIVITIES_DRY_RUN, true) };
}

type Settings = ReturnType<typeof settings>;
type Slot = {
  client: Client;
  profile: Profile;
  preview: boolean;
  rotation: Rotation;
  loaded: boolean;
  current?: string;
  disconnected?: boolean;
  lastMode?: Mode;
};

function validate(p: Profile) {
  if (!/^[1-9]\d{16,19}$/.test(p.bot) || !p.environment || p.environment !== p.approvedEnvironment ||
      typeof p.dryRun !== "boolean" || !p.library.length || new Set(p.library.map(a => a.id)).size !== p.library.length ||
      new Set(p.library.map(a => a.text)).size !== p.library.length) throw Error();
  for (const a of p.library) {
    if (!/^[A-Z0-9-]{1,32}$/.test(a.id) || !a.text.trim() || a.text.length >= 60 || /[\r\n@]/.test(a.text) ||
        !Number.isInteger(a.weight) || a.weight < 0 || a.weight > 100 ||
        !["Watching","Custom","Listening"].includes(a.type) ||
        (a.hours && (!a.hours.every(Number.isInteger) || a.hours[0] < 0 || a.hours[1] > 24 ||
          a.hours[0] >= a.hours[1]))) throw Error();
    formatActivity(a);
  }
}

export class ActivityManager {
  private slots: Slot[] = [];
  private stopped = false;
  private running = false;
  private timer?: NodeJS.Timeout;

  constructor(private config: Settings, profiles: Profile[], clients: Client[],
    private store?: ActivityStore, private random = Math.random, now = Date.now(),
    private onRotation?: (client:Client, activity:string)=>void) {
    log("configuration_loaded", config.enabled ? "enabled" : "disabled",
      config.paused ? "paused" : "unpaused", config.clock ? "timezone_set" : "timed_entries_excluded");
    if (!config.enabled || config.paused) return;
    for (const profile of profiles) {
      try {
        if (profile.enabled !== true) continue;
        validate(profile);
        const bot = profile.bot;
        if (profiles.filter(p => p.bot === bot).length !== 1) throw Error();
        const matches = clients.filter(c => c.user?.id === bot);
        if (matches.length !== 1) { log(bot, "client_unmatched"); continue; }
        const preview = config.dryRun || profile.dryRun;
        log(bot, "client_matched", "environment_recognized", preview ? "dry_run" : "live");
        if (!preview && !store) { log(bot, "storage_required"); continue; }
        const due = preview ? now : now + (5 + Math.floor(26 * random())) * minute;
        this.slots.push({ client: matches[0], profile, preview, rotation: {history: [], due}, loaded: preview });
      } catch {
        log("invalid_profile");
      }
    }
  }

  start() {
    if (!this.slots.length || this.timer || this.stopped) return;
    this.timer = setInterval(() => void this.tick(), 30_000);
    this.timer.unref();
    void this.tick();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
  }

  async tick(now = Date.now()) {
    if (this.running || this.stopped || this.config.paused || !this.config.enabled) return;
    this.running = true;
    try {
      let mode: Mode = "pause";
      if (this.store) {
        try { mode = await this.store.mode(); }
        catch { log("control_unavailable", "paused"); }
      }
      for (const slot of this.slots) {
        if (this.stopped) break;
        try { await this.rotate(slot, slot.preview ? "rotate" : mode, now); }
        catch {
          log(slot.profile.bot, "rotation_failed");
          slot.rotation.due = Math.max(slot.rotation.due, now + 5 * minute);
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async rotate(s: Slot, mode: Mode, now: number) {
    const { client, profile, preview } = s;
    const bot = profile.bot;
    if (s.lastMode !== mode) { log(bot, mode); s.lastMode = mode; }
    if (mode === "pause") return;
    if (!client.isReady() || client.user?.id !== bot) {
      if (!s.disconnected) log(bot, "disconnected");
      s.disconnected = true;
      return;
    }
    if (s.disconnected) { log(bot, "reconnected"); s.disconnected = false; }
    const hour = this.config.clock ? Number(this.config.clock.format(now)) : undefined;
    const options = eligible(profile, hour);
    // Only withdraw a presence this manager actually submitted.
    if (s.current && (mode === "clear" || !options.some(a => a.id === s.current))) {
      const current = profile.library.find(a => a.id === s.current);
      if (!preview && current && this.owns(client, current)) {
        client.user.setPresence({activities: []});
        log(bot, "clear_submitted");
      } else if (preview) log(bot, "would_clear");
      s.current = undefined;
      // Avoid a clear and replacement in the same heartbeat.
      return;
    }
    if (mode === "clear") return;
    if (!s.loaded) {
      const saved = await this.store!.read(bot);
      if (saved) {
        s.rotation.history = saved.history;
        s.rotation.due = Math.max(s.rotation.due, saved.due);
      }
      s.loaded = true;
      log(bot, "next_rotation", new Date(s.rotation.due).toISOString());
    }
    if (s.rotation.due > now || this.stopped) return;
    log(bot, "eligible_count", options.length, "excluded", profile.library.length - options.length);
    const choice = selectActivity(profile, options, s.rotation.history, this.random);
    if (!choice) {
      s.rotation.due = now + 15 * minute;
      log(bot, options.length ? "repeat_or_tone_blocked" : "no_eligible_activity", "retry_minutes", 15);
      return;
    }
    const interval = this.config.min + Math.floor(this.random() * (this.config.max - this.config.min + 1));
    const next = { history: [choice.id, ...s.rotation.history].slice(0, 5), due: now + interval * minute };
    log(bot, "selected", choice.id);
    if (!preview) {
      const current = profile.library.find(a => a.id === s.current);
      if (client.user.presence.activities.length && !this.owns(client, current)) {
        s.rotation.due = now + 15 * minute;
        log(bot, "external_activity_preserved");
        return;
      }
      if (!await this.store!.reserve(bot, next, now)) {
        s.loaded = false;
        s.rotation.due = now + minute;
        log(bot, "reservation_denied");
        return;
      }
      s.rotation = next;
      if (await this.store!.mode() !== "rotate" || this.stopped || this.config.paused ||
          !client.isReady() || client.user?.id !== bot ||
          (client.user.presence.activities.length && !this.owns(client, current))) {
        log(bot, "submission_cancelled");
        return;
      }
      client.user.setPresence({ activities: [formatActivity(choice)] });
    }
    s.current = choice.id;
    s.rotation = next;
    if (!preview) this.onRotation?.(client,choice.text);
    log(bot, preview ? "would_set" : "submitted", choice.id, "next_rotation", new Date(next.due).toISOString());
  }

  private owns(client: Client, activity?: Activity) {
    const active = client.user?.presence.activities;
    if (!activity || active?.length !== 1) return false;
    const expected = formatActivity(activity);
    return active[0].type === expected.type && active[0].name === expected.name &&
      (active[0].state ?? undefined) === expected.state;
  }
}

export function activityProfiles(): Profile[] {
  return [vincent, ...additionalProfiles];
}

export function startActivities(clients: Client[], onRotation?: (client:Client, activity:string)=>void) {
  let pool: Pool | undefined;
  let manager: ActivityManager | undefined;
  try {
    const config = settings(process.env);
    const profiles = activityProfiles();
    if (config.enabled && !config.paused && !config.dryRun && profiles.some(p => p.enabled && !p.dryRun)
        && process.env.DATABASE_URL) {
      pool = new Pool({connectionString: process.env.DATABASE_URL, max: 1,
        connectionTimeoutMillis: 2000, statement_timeout: 2000, query_timeout: 3000});
      pool.on("error", () => log("database_error"));
    }
    manager = new ActivityManager(config, profiles, clients, pool && new ActivityStore(pool), undefined, undefined, onRotation);
    manager.start();
  } catch { log("invalid_configuration", "disabled"); }
  return () => {
    manager?.stop();
    void pool?.end().catch(() => log("storage_close_failed"));
  };
}
