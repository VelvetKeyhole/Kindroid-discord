import dotenv from "dotenv";
import { connectedBots, initializeAllBots, shutdownAllBots } from "./discordManager";
import { Proactive } from "./proactive";
import { BotConfig } from "./types";
import { createDatabase } from "./database";
import { loadMemoryConfig } from "./memoryConfig";
import { MemoryStore } from "./memoryStore";
import { loadAutonomy, Reactions } from "./autonomy";
import { startActivities } from "./activities/manager";
import { offerSolo } from "./selfies/initiated";
import { startSelfiePilot } from "./selfies/discord";

dotenv.config();

/**
 * Load bot configurations from environment variables
 * Looks for pairs of SHARED_AI_CODE_N and BOT_TOKEN_N where N starts from 1
 * @returns Array of bot configurations
 */
function loadBotConfigs(): BotConfig[] {
  const configs: BotConfig[] = [];
  let currentIndex = 1;

  let hasMoreConfigs = true;
  while (hasMoreConfigs) {
    const sharedAiCode = process.env[`SHARED_AI_CODE_${currentIndex}`];
    const botToken = process.env[`BOT_TOKEN_${currentIndex}`];

    // If either required value is missing, we've reached the end of our configs
    if (!sharedAiCode || !botToken) {
      hasMoreConfigs = false;
      break;
    }

    // Get optional settings
    const enableFilter =
      process.env[`ENABLE_FILTER_${currentIndex}`]?.toLowerCase() === "true";

    configs.push({
      id: `bot${currentIndex}`,
      kinId: process.env[`KIN_ID_${currentIndex}`]?.trim(),
      discordBotToken: botToken,
      sharedAiCode,
      enableFilter,
    });

    currentIndex++;
  }

  return configs;
}

/**
 * Validate environment variables
 * @throws Error if required variables are missing
 */
function validateEnv(): void {
  const requiredVars = [
    "KINDROID_INFER_URL",
    "KINDROID_API_KEY",
    "SHARED_AI_CODE_1", // At least one bot is required
    "BOT_TOKEN_1",
  ] as const;

  const missing = requiredVars.filter((varName) => !process.env[varName]);

  if (missing.length > 0) {
    console.error(
      "Missing required environment variables:",
      missing.join(", ")
    );
    process.exit(1);
  }

  // Validate bot config pairs
  let currentIndex = 1;
  let hasMoreConfigs = true;
  while (hasMoreConfigs) {
    const hasSharedAiCode = !!process.env[`SHARED_AI_CODE_${currentIndex}`];
    const hasBotToken = !!process.env[`BOT_TOKEN_${currentIndex}`];

    // If neither exists, we're done checking
    if (!hasSharedAiCode && !hasBotToken) {
      hasMoreConfigs = false;
      break;
    }

    // If one exists without the other, that's an error
    if (hasSharedAiCode !== hasBotToken) {
      console.error(
        `Error: Bot ${currentIndex} must have both SHARED_AI_CODE_${currentIndex} and BOT_TOKEN_${currentIndex} defined`
      );
      process.exit(1);
    }

    currentIndex++;
  }
}

async function main(): Promise<void> {
  try {
    // Validate environment
    validateEnv();

    // Load bot configurations
    const botConfigs = loadBotConfigs();

    if (botConfigs.length === 0) {
      console.error(
        "No valid bot configurations found in environment variables"
      );
      process.exit(1);
    }

    console.log(`Found ${botConfigs.length} bot configurations`);

    const memoryConfig = loadMemoryConfig(botConfigs);
    const database = memoryConfig.enabled ? createDatabase() : undefined;
    const memoryRuntime = database ? { config: memoryConfig, store: new MemoryStore(database) } : undefined;

    // Initialize all bots
    const profiles = loadAutonomy();
    const socialDb = profiles.size && process.env.AUTONOMY_DRY_RUN === "false" && process.env.DATABASE_URL
      ? createDatabase() : undefined;
    const reactions = profiles.size ? new Reactions(profiles, socialDb) : undefined;
    const clients = await initializeAllBots(botConfigs, memoryRuntime, reactions);
    const photosReady = startSelfiePilot(clients,connectedBots(botConfigs)).catch(()=>console.warn("[selfie] disabled: configuration"));
    const stopActivities = startActivities(clients,(client,activity)=>{
      void photosReady.then(()=>offerSolo(client,activity)).catch(()=>console.warn("[kin-photo] solo unavailable"));
    });
    let stopProactive: (() => void) | undefined;
    let proactiveDb: ReturnType<typeof createDatabase> | undefined;
    if (process.env.DATABASE_URL) {
      try {
        proactiveDb = createDatabase();
        stopProactive = new Proactive(proactiveDb,connectedBots(botConfigs),memoryRuntime).start();
      } catch { console.warn("[proactive] disabled"); }
    }
    console.log("All bots initialized successfully!");
    void import("./voice").then(m=>m.startVoice(connectedBots(botConfigs)))
      .catch(()=>console.warn("[voice] pilot unavailable"));

    // Handle graceful shutdown
    process.on("SIGINT", async () => {
      console.log("\nReceived SIGINT. Shutting down...");
      stopProactive?.();
      await proactiveDb?.end();
      stopActivities();
      await shutdownAllBots();
      await socialDb?.end();
      await database?.end();
      process.exit(0);
    });

    process.on("SIGTERM", async () => {
      console.log("\nReceived SIGTERM. Shutting down...");
      stopProactive?.();
      await proactiveDb?.end();
      stopActivities();
      await shutdownAllBots();
      await socialDb?.end();
      await database?.end();
      process.exit(0);
    });
  } catch (error) {
    console.error("Fatal error during initialization:", error);
    process.exit(1);
  }
}

// Start the application
main().catch((error) => {
  console.error("Unhandled error:", error);
  process.exit(1);
});
