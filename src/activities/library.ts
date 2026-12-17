import { ActivityType, type ActivitiesOptions } from "discord.js";

export interface Activity {
  id: string;
  text: string;
  category: string;
  requires: string[];
  weight: number;
  tone: "ordinary" | "dry" | "profane";
  hours?: [number, number]; // Local start inclusive, end exclusive
  type: "Custom" | "Watching" | "Listening";
}

export interface Profile {
  bot: string;
  environment: string;
  approvedEnvironment: string;
  capabilities: string[];
  enabled: boolean;
  dryRun: boolean;
  library: Activity[];
}

const villa = "love-island-villa";
const weights = { ordinary: 10, dry: 4, profane: 2 };
function entry(number: number, text: string, category: string, requires: string[],
  tone: Activity["tone"] = "ordinary", hours?: [number, number], type: Activity["type"] = "Custom",
  weight = weights[tone]): Activity {
  return { id: "VIN-" + String(number).padStart(2, "0"), text, category, requires, tone, hours, type, weight };
}

// Only reviewed public text belongs here. Never interpolate messages or memory.
export const vincent: Profile = {
  bot: "1549286701933789214",
  environment: villa,
  approvedEnvironment: villa,
  capabilities: ["villa", "kitchen", "quiet", "shared", "beach"],
  enabled: true,
  dryRun: false,
  library: [
    entry(1, "Preparing dinner", "Culinary", ["kitchen"], "ordinary", [17, 21]),
    entry(2, "Experimenting with a new recipe", "Culinary", ["kitchen"]),
    entry(3, "Cooking. Not taking questions.", "Culinary / Humor", ["kitchen"], "dry"),
    entry(4, "Trying to get the seasoning just right", "Culinary", ["kitchen"]),
    entry(5, "Deciding what to do with the leftovers", "Culinary", ["kitchen", "leftovers"]),
    entry(6, "Making something that actually tastes good", "Culinary / Humor", ["kitchen"], "dry"),
    entry(7, "Enjoying five minutes of fucking peace", "Relaxation", ["quiet"], "profane"),
    entry(8, "Questioning everyone's life choices", "Personality", ["villa"], "dry"),
    entry(9, "Minding my own business. Revolutionary.", "Personality / Humor", ["villa"], "dry"),
    entry(10, "Practicing the fine art of giving a shit", "Personality / Humor", ["villa"], "profane"),
    entry(11, "Waiting for a conversation with substance", "Personal interests", ["villa"], "dry"),
    entry(12, "Cleaning up the kitchen", "Villa routine", ["kitchen"]),
    entry(13, "Taking a walk along the beach", "Relaxation", ["beach"], "ordinary", [7, 20]),
    entry(14, "Watching the waves", "Relaxation", ["beach"], "ordinary", [7, 20], "Watching"),
    entry(15, "Listening to the ocean", "Relaxation", ["beach"], "ordinary", [7, 20], "Listening"),
    entry(16, "Taking a break from being approachable", "Personality / Humor", ["villa"], "dry"),
    entry(17, "Observing the local wildlife", "Social observation", ["shared"], "dry"),
    entry(18, "Watching common sense fight for its life", "Social observation", ["shared"], "dry", undefined, "Watching"),
    entry(19, "Trying to remember when I asked", "Social observation", ["shared"], "dry"),
    entry(20, "Thinking about what to cook tomorrow", "Personal interests", ["villa"]),
    entry(21, "Kitchen's fucking closed.", "Culinary / Humor", ["kitchen"], "profane", [21, 24]),
  ],
};

export function formatActivity(a: Activity): ActivitiesOptions {
  if (a.type === "Custom") return { type: ActivityType.Custom, name: "Custom Status", state: a.text };
  const prefix = a.type === "Watching" ? "Watching " : "Listening to ";
  if (!a.text.startsWith(prefix) || a.text.length <= prefix.length) throw Error();
  return { type: ActivityType[a.type], name: a.text.slice(prefix.length) };
}

export function eligible(profile: Profile, hour?: number) {
  if (profile.environment !== profile.approvedEnvironment) return [];
  return profile.library.filter(a => a.weight > 0 &&
    a.requires.every(c => profile.capabilities.includes(c)) &&
    (!a.hours || (hour !== undefined && hour >= a.hours[0] && hour < a.hours[1])));
}

export function selectActivity(profile: Profile, options: Activity[], history: string[], random = Math.random) {
  const previous = profile.library.find(a => a.id === history[0]);
  const allowed = options.filter(a => a.id !== history[0] &&
    (a.tone === "ordinary" || !previous || previous.tone === "ordinary") &&
    (a.tone !== "profane" || !profile.library.some(b => b.tone === "profane" && history.includes(b.id))));
  const fresh = allowed.filter(a => !history.includes(a.id));
  const pool = fresh.length ? fresh : allowed;
  let draw = random() * pool.reduce((sum, a) => sum + a.weight, 0);
  return pool.find(a => (draw -= a.weight) < 0);
}
