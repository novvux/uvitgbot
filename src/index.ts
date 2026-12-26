import { Bot, webhookCallback } from "grammy";
import type { Message, Update, UserFromGetMe } from "grammy/types";
import type { Env } from "./types";
import type { BotContext } from "./commands/types";
import { commandIndex, registerCommands } from "./commands";
import { callsBabbleByName, looksLikeBabbleFollowUp } from "./babble/address";
import { babbleAiModel } from "./babble/ai";
import { replyBabble } from "./babble/command";
import { queueMediaReaction } from "./babble/reactions";
import { rememberIntent } from "./babble/rules";
import { babbleMedia, canSeeIncomingMedia } from "./babble/vision";
import { HISTORY_TEXT_LIMIT, memberIdentity, memoryInput } from "./babble/thread";
import type { FilterTrigger } from "./babble/filters";
import { TOP_CALLBACK_PREFIX, handleTopCallback } from "./commands/top";
import { handleSetup } from "./setup";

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

// grammY routes text commands; recognize /babble in image captions explicitly.
function imageCommand(message?: Message) {
  // A forwarded caption may contain someone else's command; require a new reply instead.
  if (!message?.caption || message.forward_origin || message.text !== undefined) return;
  const token = /^\/babble(?:@([A-Za-z0-9_]+))?(?=\s|$)/u.exec(message.caption);
  if (!token || !babbleMedia(message)) return;
  return { username: token[1]?.toLowerCase(), args: message.caption.slice(token[0].length).trim() };
}

// When identity isn't cached, only check whether the message could address us.
function telegramBotAddress(message: Message, bot?: UserFromGetMe): "mention" | "reply" | undefined {
  const text = message.text ?? message.caption;
  const entities = message.text === undefined ? message.caption_entities : message.entities;
  if (entities?.some((entity) => {
    if (entity.type === "text_mention") {
      return entity.user.is_bot && (!bot || entity.user.id === bot.id);
    }
    // Telegram entity offsets are in UTF-16 code units, like JS string indices.
    return entity.type === "mention" && text !== undefined && (!bot ||
      text.slice(entity.offset, entity.offset + entity.length).toLowerCase() === `@${bot.username.toLowerCase()}`);
  })) return "mention";

  const external = message.external_reply;
  // Cross-topic replies can address this bot, but the quote isn't imported as local history.
  const externalSender = !message.reply_to_message && external?.origin.type === "user" &&
    external.chat?.id === message.chat.id && (external.message_id ?? 0) > 0
    ? external.origin.sender_user : undefined;
  const recipient = message.reply_to_message?.from ?? externalSender;
  if (recipient?.is_bot && (!bot || recipient.id === bot.id)) return "reply";
}

export default {
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    if (!env.NEXTCLOUD_SHARE_URL || !env.DAILY_PHOTO_CHAT_ID) return;

    // Dedup by scheduled UTC minute, not just date: every cron slot in
    // triggers.crons can post once per day, while replays of the same event
    // (including after midnight) keep the same key.
    const slot = new Date(controller.scheduledTime).toISOString().slice(0, 16);
    try {
      await env.DAILY_PHOTO.getByName(env.DAILY_PHOTO_CHAT_ID).post(slot);
    } catch (err) {
      console.error(`Daily photo job failed for ${slot}:`, err);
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
    const imageRequest = imageCommand(message);
    const requestedCommand = imageRequest ? "babble" : commandName(message ?? update?.channel_post);
    const command = requestedCommand === undefined ? undefined : commandIndex.get(requestedCommand);
    const topCallback = update?.callback_query?.data?.startsWith(TOP_CALLBACK_PREFIX) === true;
    const babbleCommand = command?.name === "babble" || command?.name === "babblesettings";
    const captionCommand = message?.caption_entities?.some(({ type, offset }) => type === "bot_command" && offset === 0);
    const cache = cachedBotInfo;
    const botInfo = cache && cache.token === env.BOT_TOKEN && cache.apiRoot === env.TELEGRAM_API_ROOT
      ? cache.info : undefined;
    let newGroupMessage: boolean | undefined;
    let calledByName = false;
    let follows: number | undefined;
    let filter: FilterTrigger | undefined;
    // /top is read-only so asking for the ranking doesn't change it.
    if (
      command?.name !== "top" && message && from && !from.is_bot && !message.sender_chat &&
      message.message_id > 0 && (message.chat.type === "group" || message.chat.type === "supergroup")
    ) {
      const text = message.text ?? message.caption;
      const conversational = requestedCommand === undefined && !captionCommand;
      calledByName = conversational && callsBabbleByName(message);
      try {
        // Explicit memory requests go to the addressed chat model, not the reader or keyword filters.
        const addressed = calledByName || !!telegramBotAddress(message, botInfo);
        const intent = conversational && rememberIntent(message.text);
        const history = conversational && !(addressed && intent) && env.AI && babbleAiModel(env.BABBLE_AI_MODEL)
          ? memoryInput(message, calledByName ? text : undefined) : undefined;
        const tryFollowUp = !!history && !addressed && !intent && looksLikeBabbleFollowUp(message);
        const fullText = history && text && text.length > HISTORY_TEXT_LIMIT ? text : undefined;
        const result = await env.CHAT_ACTIVITY.getByName(String(message.chat.id))
          .record(message.message_id, memberIdentity(from), message.date, history, fullText, tryFollowUp);
        newGroupMessage = result.added;
        follows = result.follows;
        filter = result.filter;
      } catch (err) {
        // Retry ordinary updates, but don't let stats storage block moderation.
        if (!command || babbleCommand) throw err;
        console.error("failed to record group activity:", err);
      }
    }

    if (babbleCommand && newGroupMessage === false) return new Response();

    const privateMedia = message?.chat?.type === "private" && canSeeIncomingMedia(message, env);
    if (!command && !topCallback) {
      if (requestedCommand !== undefined || captionCommand || !message || (!newGroupMessage && !privateMedia)) return new Response();
      if (!privateMedia && !calledByName && follows === undefined && !filter && !telegramBotAddress(message, botInfo)) {
        await queueMediaReaction(message, env, execution);
        return new Response();
      }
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
    } else if (imageRequest) {
      bot.on("message", async (ctx) => {
        if (!imageRequest.username || imageRequest.username === ctx.me.username.toLowerCase()) {
          await replyBabble(ctx, env, imageRequest.args);
        }
      });
    } else if (command) registerCommands(bot, env);
    else bot.on("message", async (ctx) => {
      const kind = privateMedia ? "private" : calledByName ? "name" : telegramBotAddress(ctx.message, ctx.me);
      if (kind) await replyBabble(ctx, env, undefined, undefined, { kind });
      else if (follows !== undefined) await replyBabble(ctx, env, undefined, undefined, { kind: "follow_up", follows });
      else if (filter) await replyBabble(ctx, env, undefined, filter);
      else if (newGroupMessage) await queueMediaReaction(ctx.message, env, execution);
    });

    let response = new Response();
    await webhookCallback(bot, "callback")(update, (json: string) => {
      response = new Response(json, { headers: { "content-type": "application/json" } });
    });
    cachedBotInfo = { token: env.BOT_TOKEN, apiRoot: env.TELEGRAM_API_ROOT, info: bot.botInfo };
    return response;
  },
};
