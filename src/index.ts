import { Bot, webhookCallback } from "grammy";
import type { Message, Update, UserFromGetMe } from "grammy/types";
import type { Env } from "./types";
import type { BotContext } from "./commands/types";
import { commandIndex, registerCommands } from "./commands";
import { replyBabble } from "./babble/command";
import { trainingWords } from "./babble/markov";
import { queueStickerReaction } from "./babble/reactions";
import { HISTORY_TEXT_LIMIT, memoryInput } from "./babble/thread";
import type { FilterTrigger } from "./babble/filters";
import { TOP_CALLBACK_PREFIX, handleTopCallback } from "./commands/top";
import { handleSetup } from "./setup";
import { userName } from "./utils/user";

export { ChatActivity } from "./storage/activity";
export { DailyPhoto } from "./storage/daily-photo";

const WEBHOOK_PATH = "/webhook";
const SETUP_PATH = "/setup";

// Keep only resolved data: a pending fetch belongs to the request that started it.
let cachedBotInfo: { token: string; apiRoot?: string; info: UserFromGetMe } | undefined;

function commandName(message?: Message) {
  const entity = message?.entities?.find((e) => e.type === "bot_command" && e.offset === 0);
  if (!entity || !message?.text) return;

  // grammY still checks whether an optional @bot_username belongs to this bot.
  return message.text.slice(1, entity.length).split("@", 1)[0];
}

// grammY routes text commands, not commands in media captions. Only /babble can opt a photo in here.
function photoCommand(message?: Message) {
  // A forwarded caption may contain someone else's command; require a new reply instead.
  if (!message?.photo?.length || message.forward_origin || message.text !== undefined || !message.caption) return;
  const token = /^\/babble(?:@([A-Za-z0-9_]+))?(?=\s|$)/u.exec(message.caption);
  if (!token) return;
  return { username: token[1]?.toLowerCase(), args: message.caption.slice(token[0].length).trim() };
}

// When identity isn't cached, only check whether the message could address us.
function addressesBot(message: Message, bot?: UserFromGetMe): boolean {
  const recipient = message.reply_to_message?.from;
  if (recipient?.is_bot && (!bot || recipient.id === bot.id)) return true;

  const text = message.text ?? message.caption;
  const entities = message.text === undefined ? message.caption_entities : message.entities;
  return entities?.some((entity) => {
    if (entity.type === "text_mention") {
      return entity.user.is_bot && (!bot || entity.user.id === bot.id);
    }
    // Telegram entity offsets are in UTF-16 code units, like JS string indices.
    return entity.type === "mention" && text !== undefined && (!bot ||
      text.slice(entity.offset, entity.offset + entity.length).toLowerCase() === `@${bot.username.toLowerCase()}`);
  }) ?? false;
}

export default {
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    if (!env.NEXTCLOUD_SHARE_URL || !env.DAILY_PHOTO_CHAT_ID) return;

    // Use the cron event's date, so a replay after midnight still has the same key.
    const day = new Date(controller.scheduledTime).toISOString().slice(0, 10);
    try {
      await env.DAILY_PHOTO.getByName(env.DAILY_PHOTO_CHAT_ID).post(day);
    } catch (err) {
      console.error(`Daily photo job failed for ${day}:`, err);
      throw err;
    }
  },

  async fetch(request: Request, env: Env, execution: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === SETUP_PATH) {
      return handleSetup(url, env, WEBHOOK_PATH);
    }

    // Cheap liveness check for browsers / monitoring.
    if (request.method !== "POST" || url.pathname !== WEBHOOK_PATH) {
      return new Response("uvitgbot is running");
    }

    // Telegram sends this secret back on every webhook call (set via setWebhook).
    if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
      return new Response("forbidden", { status: 403 });
    }

    let update: Update;
    try {
      update = await request.json();
    } catch {
      return new Response("invalid update", { status: 400 });
    }

    const message = update?.message;
    const from = message?.from;
    const photoRequest = photoCommand(message);
    const requestedCommand = photoRequest ? "babble" : commandName(message ?? update?.channel_post);
    const command = requestedCommand === undefined ? undefined : commandIndex.get(requestedCommand);
    const topCallback = update?.callback_query?.data?.startsWith(TOP_CALLBACK_PREFIX) === true;
    const babbleCommand = command?.name === "babble" || command?.name === "babblesettings";
    let newGroupMessage: boolean | undefined;
    let filter: FilterTrigger | undefined;
    // /top is read-only so asking for the ranking doesn't change it.
    if (
      command?.name !== "top" && message && from && !from.is_bot && !message.sender_chat &&
      message.message_id > 0 && (message.chat.type === "group" || message.chat.type === "supergroup")
    ) {
      const name = userName(from).replace(/\s+/g, " ").trim() || "unknown";
      // The group's object only trains in Markov mode.
      const words = message.text && !message.entities?.length && !message.forward_origin && !message.via_bot &&
        !message.has_protected_content ? trainingWords(message.text) : undefined;
      try {
        const history = requestedCommand === undefined ? memoryInput(message) : undefined;
        const text = message.text ?? message.caption;
        const fullText = history && text && text.length > HISTORY_TEXT_LIMIT ? text : undefined;
        const result = await env.CHAT_ACTIVITY.getByName(String(message.chat.id))
          .record(message.message_id, from.id, name, message.date, words, history, fullText);
        newGroupMessage = result.added;
        filter = env.AI ? result.filter : undefined;
      } catch (err) {
        // Retry ordinary updates, but don't let stats storage block moderation.
        if (!command || babbleCommand) throw err;
        console.error("failed to record group activity:", err);
      }
    }

    if (babbleCommand && newGroupMessage === false) return new Response();
    if (!command && !topCallback && message?.sticker) {
      // Stickers never trigger automatic text replies, including as replies to the bot.
      if (newGroupMessage) await queueStickerReaction(message, env, execution);
      return new Response();
    }

    const cache = cachedBotInfo;
    const botInfo = cache && cache.token === env.BOT_TOKEN && cache.apiRoot === env.TELEGRAM_API_ROOT
      ? cache.info : undefined;
    if (!command && !topCallback && (requestedCommand !== undefined || !newGroupMessage || !message || (!filter && !addressesBot(message, botInfo)))) {
      return new Response();
    }

    const bot = new Bot<BotContext>(env.BOT_TOKEN, {
      botInfo,
      client: {
        apiRoot: env.TELEGRAM_API_ROOT,
        // Private rankings need delivery errors from Telegram; callbacks acknowledge and edit.
        canUseWebhookReply: (method) => !topCallback && command?.name !== "top" && !command?.adminOnly && method === "sendMessage",
      },
    });
    bot.use((ctx, next) => {
      ctx.defer = (task) => execution.waitUntil(task);
      return next();
    });
    if (topCallback) {
      bot.catch((err) => console.error("activity dashboard error:", err.error));
      bot.on("callback_query:data", (ctx) => handleTopCallback(ctx, env));
    } else if (photoRequest) {
      bot.on("message", async (ctx) => {
        if (!photoRequest.username || photoRequest.username === ctx.me.username.toLowerCase()) {
          await replyBabble(ctx, env, photoRequest.args);
        }
      });
    } else if (command) registerCommands(bot, env);
    else bot.on("message", async (ctx) => {
      if (addressesBot(ctx.message, ctx.me)) await replyBabble(ctx, env);
      else if (filter) await replyBabble(ctx, env, undefined, filter);
    });

    let response = new Response();
    await webhookCallback(bot, "callback")(update, (json: string) => {
      response = new Response(json, { headers: { "content-type": "application/json" } });
    });
    cachedBotInfo = { token: env.BOT_TOKEN, apiRoot: env.TELEGRAM_API_ROOT, info: bot.botInfo };
    return response;
  },
};
