import {
  Client,
  GatewayIntentBits,
  Message,
  TextChannel,
  DMChannel,
  ChannelType,
  BaseGuildTextChannel,
  PermissionFlagsBits,
  Partials,
} from "discord.js";
import { ephemeralFetchConversation } from "./messageFetch";
import { callKindroidAI } from "./kindroidAPI";
import { BotConfig, DMConversationCount } from "./types";
import { MemoryRuntime, handleMemoryCommand, registerMemoryCommands } from "./memoryCommands";
import { resolveMemoryScope } from "./memoryConfig";
import { supplementConversation } from "./memoryContext";
import { MemoryExtractionWorker } from "./memoryExtraction";
import { createMemoryDiagnostic, logMemoryDiagnostic } from "./memoryDiagnostics";
import type { Reactions } from "./autonomy";
import { attachSelfieHandler } from "./selfies/discord";
import { observeDiscord, startupBatch, traffic } from "./discordTraffic";
import { galleryId } from "./selfies/gallery";
import { offerSocial } from "./selfies/initiated";
import { isProactivePost } from "./proactivePayload";

//Bot back and forth (prevent infinite loop but allow for mentioning other bots in conversation)
type BotConversationChain = {
  chainCount: number; // how many consecutive bot messages
  lastBotId: string; // ID of the last bot
  lastActivity: number; // timestamp of last message in chain
};

const botToBotChains = new Map<string, BotConversationChain>();

// Track active bot instances
const activeBots = new Map<string, Client>();

// Track DM conversation counts with proper typing
const dmConversationCounts = new Map<string, DMConversationCount>();

// Serialize the entire request/reply cycle for each bot and channel (including DMs).
const conversationQueues = new Map<string, Promise<void>>();

function enqueueConversation(key: string, task: () => Promise<void>): void {
  const previous = conversationQueues.get(key) || Promise.resolve();
  const current = previous.then(task).catch((error) => {
    // A failed send must not block subsequent requests or reject the event handler.
    console.error(`[Conversation ${key}] Error:`, error);
  });
  conversationQueues.set(key, current);
  void current.then(() => {
    if (conversationQueues.get(key) === current) conversationQueues.delete(key);
  });
}

function splitDiscordMessage(text: string, maxLength = 1900): string[] {
  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > maxLength) {
    let splitAt = remaining.lastIndexOf("\n", maxLength);

    if (splitAt < maxLength * 0.5) {
      splitAt = remaining.lastIndexOf(" ", maxLength);
    }

    if (splitAt <= 0) {
      splitAt = maxLength;
    }

    chunks.push(remaining.slice(0, splitAt).trim());
    remaining = remaining.slice(splitAt).trim();
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }

  return chunks;
}

// Helper function to check if the bot can respond to a channel before responding
function shouldAllowBotMessage(message: Message): boolean {
  // If in DM, skip chain logic entirely
  if (message.channel.type === ChannelType.DM) {
    return false;
  }

  const channelId = message.channel.id;

  // Get (or initialize) the chain data for this channel
  const chainData = botToBotChains.get(channelId) || {
    chainCount: 0,
    lastBotId: "",
    lastActivity: 0,
  };

  const now = Date.now();
  const timeSinceLast = now - chainData.lastActivity;

  // Example threshold settings
  const MAX_BOT_CHAIN = 3; // max back-and-forth between bots
  const INACTIVITY_RESET = 600_000; // reset chain after 10 min

  // If too much time passed, reset the chain
  if (timeSinceLast > INACTIVITY_RESET) {
    chainData.chainCount = 0;
    chainData.lastBotId = "";
  }

  // If this message is from a *different* bot ID than before, increment chain
  if (chainData.lastBotId && chainData.lastBotId !== message.author.id) {
    chainData.chainCount++;
  }

  // Update tracking
  chainData.lastBotId = message.author.id;
  chainData.lastActivity = now;

  // Disallow if we've hit or exceeded the max chain limit
  if (chainData.chainCount >= MAX_BOT_CHAIN) {
    return false;
  }

  // Otherwise store updated data & allow
  botToBotChains.set(channelId, chainData);
  return true;
}

// Helper function to check if the bot can respond to a channel before responding
async function canRespondToChannel(
  channel: Message["channel"]
): Promise<boolean> {
  try {
    // For DM channels, we only need to check if we can send messages
    if (channel.type === ChannelType.DM) {
      return true;
    }

    // For all guild-based channels that support messages
    if (channel.isTextBased() && !channel.isDMBased()) {
      const permissions = channel.permissionsFor(channel.client.user);
      if (!permissions) return false;

      // Basic permissions needed for any text-based channel
      const requiredPermissions = [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
      ];

      // Add thread permissions if the channel is a thread
      if (channel.isThread()) {
        requiredPermissions.push(PermissionFlagsBits.SendMessagesInThreads);
      }

      return permissions.has(requiredPermissions);
    }

    return false;
  } catch (error) {
    console.error("Error checking permissions:", error);
    return false;
  }
}

/**
 * Creates and initializes a Discord client for a specific bot configuration
 * @param botConfig - Configuration for this bot instance
 */
async function createDiscordClientForBot(
  botConfig: BotConfig,
  memory?: MemoryRuntime,
  reactions?: Reactions
): Promise<Client> {
  const client = new Client({
    rest: {
      makeRequest: traffic.transport(botConfig.id),
      rejectOnRateLimit: info=>info.route.startsWith("/interactions/") && info.retryAfter>=3000,
    },
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
    ],
    partials: [Partials.Channel, Partials.Message],
  });

  observeDiscord(client,botConfig.id);
  attachSelfieHandler(client);
  // Set up event handlers
  client.once("ready", () => {
    console.log(`Bot [${botConfig.id}] logged in as ${client.user?.tag}`);
    if (memory && botConfig.kinId) {
      void registerMemoryCommands(client, botConfig.kinId, memory.config).catch(() => {
        console.warn("Memory command setup failed; normal bot messages remain available.");
      });
    }
  });

  client.on("interactionCreate", interaction => {
    if (interaction.isChatInputCommand() && interaction.commandName === "memory") {
      void handleMemoryCommand(interaction, botConfig.kinId, memory);
    }
  });

  // Handle incoming messages
  client.on("messageCreate", (message: Message) => {
    if (message.channelId === galleryId()) return;
    // If the message is from the same bot, skip (avoid self-mention loops)
    if (message.author.bot && (message.author.id === client.user?.id || isProactivePost(message))) {
      return;
    }
    console.log("[MESSAGE META]", {
  bot: client.user?.username,
  botId: client.user?.id,
  author: message.author.username,
  authorId: message.author.id,
  channelId: message.channel.id,
  guildId: message.guildId,
  isDM: message.guildId === null,
});

    if (message.author.bot) {
      if (!shouldAllowBotMessage(message)) {
        // If chain limit exceeded, do not respond.
        return;
      }
    } else {
      const channelId = message.channel.id;
      if (botToBotChains.has(channelId)) {
        botToBotChains.delete(channelId);
      }
    }

    reactions?.trace(message, "event_received");
    enqueueConversation(`${botConfig.id}:${message.channel.id}`, async () => {
      if (!(await canRespondToChannel(message.channel))) {
        reactions?.trace(message, "channel_gate_denied");
        return;
      }

      // Handle DMs differently from server messages
      if (message.channel.type === ChannelType.DM) {
        await handleDirectMessage(message, botConfig);
        return;
      }

      // Get the bot's user information
      const botUser = client.user;
      if (!botUser) return; // Guard against undefined client.user

      const botUsername = botUser.username.toLowerCase();

      // Check if the message mentions or references the bot
      const isMentioned = message.mentions.users.has(botUser.id);
      const containsBotName = message.content.toLowerCase().includes(botUsername);

      // Ignore if the bot is not mentioned or referenced
      if (!isMentioned && !containsBotName) {
        if (!message.author.bot && message.mentions.repliedUser?.id===botUser.id)
          offerSocial(message);
        reactions?.trace(message, "reference_path");
        reactions?.offer(message);
        return;
      }

      reactions?.trace(message, "text_path");
      let reactionContext = "";
      try {
        // Show typing indicator
        if (
          message.channel instanceof BaseGuildTextChannel ||
          message.channel instanceof DMChannel
        ) {
          await message.channel.sendTyping();
        }

        // Refresh context for this request, including its triggering message.
        const conversationArray = await ephemeralFetchConversation(
          message.channel as TextChannel | DMChannel,
          30, // last 30 messages
          5000, // 5 second cache for reads without a trigger
          message
        );

        // Call Kindroid AI with the conversation context
        const scope = memory ? resolveMemoryScope(memory.config, botConfig.kinId,
          client.user?.id, message.guildId, message.channel.id, {
            categoryId: "parentId" in message.channel ? message.channel.parentId : null,
            isThread: message.channel.isThread(),
            categoryPermissionsSynced: "permissionsLocked" in message.channel && message.channel.permissionsLocked === true,
          }) : undefined;
        const diagnostic = createMemoryDiagnostic(botConfig.kinId);
        const supplemented = await supplementConversation(memory?.store, scope, conversationArray, message.content, diagnostic);
        logMemoryDiagnostic(diagnostic, supplemented);
        const aiResult = await callKindroidAI(
          botConfig.sharedAiCode,
          supplemented,
          botConfig.enableFilter
        );

        // If rate limited, silently ignore
        if (aiResult.type === "rate_limited") {
          reactions?.trace(message, "text_rate_limited");
          return;
        }
        reactionContext = aiResult.reply;

        // If it was a mention, reply to the message. Otherwise, send as normal message
        const replyChunks = splitDiscordMessage(aiResult.reply);
        const replyIds: string[] = [];
        let replyTimestamp = new Date().toISOString();

        for (let i = 0; i < replyChunks.length; i++) {
          if (isMentioned && i === 0) {
            const sent = await message.reply(replyChunks[i]);
            replyIds.push(sent.id);
            replyTimestamp = sent.createdAt.toISOString();
          } else if (
            message.channel instanceof BaseGuildTextChannel ||
            message.channel instanceof DMChannel
          ) {
            const sent = await message.channel.send(replyChunks[i]);
            replyIds.push(sent.id);
            replyTimestamp = sent.createdAt.toISOString();
          }
        }
        if(replyIds.length && !message.author.bot) offerSocial(message,aiResult.reply);
        // Scheduling is synchronous and does not wait for extraction or any database writes.
        if (scope && replyIds.length && client.user) memory?.extractor?.schedule(scope, [
          { authorId: message.author.id, authorName: message.author.globalName || message.author.username,
            kind: message.author.bot ? "other-bot" : "user", text: message.content, guildId: scope.guildId,
            channelId: message.channel.id, timestamp: message.createdAt.toISOString(), messageIds: [message.id] },
          { authorId: client.user.id, authorName: client.user.username, kind: "kin", text: aiResult.reply,
            guildId: scope.guildId, channelId: message.channel.id, timestamp: replyTimestamp, messageIds: replyIds.slice(0, 8) },
        ]);
      } catch (error) {
        reactions?.trace(message, "text_failed");
        console.error(`[Bot ${botConfig.id}] Error:`, error);
        const errorMessage =
          "Beep boop, something went wrong. Please contact the Kindroid owner if this keeps up!";
        if (isMentioned) {
          await message.reply(errorMessage);
        } else if (
          message.channel instanceof BaseGuildTextChannel ||
          message.channel instanceof DMChannel
        ) {
          await message.channel.send(errorMessage);
        }
      } finally {
        reactions?.offer(message, reactionContext);
      }
    });
  });

  // Handle errors
  client.on("error", (error: Error) => {
    console.error(`[Bot ${botConfig.id}] WebSocket error`);
  });

  // Login
  try {
    await client.login(botConfig.discordBotToken);
    activeBots.set(botConfig.id, client);
  } catch (error) {
    console.error(`Failed to login bot ${botConfig.id}`);
    await client.destroy().catch(()=>{});
    throw error;
  }

  return client;
}

/**
 * Handle direct messages to the bot
 * @param message - The Discord message
 * @param botConfig - The bot's configuration
 */
async function handleDirectMessage(
  message: Message,
  botConfig: BotConfig
): Promise<void> {
  const userId = message.author.id;
  const dmKey = `${botConfig.id}-${userId}`;

  // Initialize or increment DM count
  const currentData = dmConversationCounts.get(dmKey) || {
    count: 0,
    lastMessageTime: 0,
  };
  const newCount = currentData.count + 1;

  dmConversationCounts.set(dmKey, {
    count: newCount,
    lastMessageTime: Date.now(),
  });

  try {
    // Show typing indicator
    if (message.channel instanceof DMChannel) {
      await message.channel.sendTyping();

      // Fetch recent conversation
      const conversationArray = await ephemeralFetchConversation(
        message.channel,
        30,
        5000,
        message
      );

      // Call Kindroid AI
      logMemoryDiagnostic(createMemoryDiagnostic(botConfig.kinId), conversationArray);
      const aiResult = await callKindroidAI(
        botConfig.sharedAiCode,
        conversationArray,
        botConfig.enableFilter
      );

      // If rate limited, silently ignore
      if (aiResult.type === "rate_limited") {
        return;
      }

      // Send the AI's reply
      const replyChunks = splitDiscordMessage(aiResult.reply);

for (let i = 0; i < replyChunks.length; i++) {
  if (i === 0) {
    await message.reply(replyChunks[i]);
  } else {
    await message.channel.send(replyChunks[i]);
  }
}
    }
  } catch (error) {
    console.error(`[Bot ${botConfig.id}] DM Error:`, error);
    await message.reply(
      "Beep boop, something went wrong. Please contact the Kindroid owner if this keeps up!"
    );
  }
}

/**
 * Initialize all bots from their configurations
 * @param botConfigs - Array of bot configurations
 */
async function initializeAllBots(botConfigs: BotConfig[], memory?: MemoryRuntime, reactions?: Reactions): Promise<Client[]> {
  console.log(`Initializing ${botConfigs.length} bots...`);
  if (memory && !memory.extractor) memory.extractor = new MemoryExtractionWorker(memory.config, memory.store);

  const results = await startupBatch(botConfigs, async config=>{
    if(activeBots.has(config.id))return activeBots.get(config.id)!;
    const current=pendingLogins.get(config.id);
    if(current)return current;
    const attempt=createDiscordClientForBot(config,memory,reactions)
      .catch(()=>null).finally(()=>pendingLogins.delete(config.id));
    pendingLogins.set(config.id,attempt);
    return attempt;
  });
  const successfulBots = results.filter(
    (client): client is Client => client !== null
  );

  console.log(
    `Successfully initialized ${successfulBots.length} out of ${botConfigs.length} bots`
  );

  reactions?.reportClients(successfulBots);
  return successfulBots;
}

/**
 * Gracefully shutdown all active bots
 */
async function shutdownAllBots(): Promise<void> {
  console.log("Shutting down all bots...");

  const shutdownPromises = Array.from(activeBots.entries()).map(
    async ([id, client]) => {
      try {
        await client.destroy();
        console.log(`Bot ${id} shutdown successfully`);
      } catch (error) {
        console.error(`Error shutting down bot ${id}:`, error);
      }
    }
  );

  await Promise.all(shutdownPromises);
  activeBots.clear();
  dmConversationCounts.clear();
}

// Preserve the authenticated client/config pairing even when another login fails.
export function connectedBots(configs: BotConfig[]) {
  return configs.flatMap(config => {
    const client = activeBots.get(config.id);
    return client?.user ? [{ client, config }] : [];
  });
}

const pendingLogins=new Map<string,Promise<Client|null>>();
export { initializeAllBots, shutdownAllBots };
