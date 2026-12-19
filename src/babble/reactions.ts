import { Api, GrammyError } from "grammy";
import type { Message, ReactionTypeEmoji } from "grammy/types";
import type { BotContext } from "../commands/types";
import type { Env } from "../types";
import { AI_TIMEOUT_MS, babbleAiFailure, babbleAiText, generateBabbleReaction } from "./ai";
import { babbleVisionModel, supportsBabbleVision } from "./models.ts";
import { resolveBabbleChatModel, trackedBabbleAi } from "./usage";
import { safeParent } from "./thread";
import { BabbleVisionError, babbleMedia, canSeeIncomingMedia, canUseBabbleMedia, prepareBabbleVisual, viewableUserMessage } from "./vision";
import type { MediaReactionClaim } from "./vision";

export type ReactionEmoji = ReactionTypeEmoji["emoji"];
const DEFAULT_REACTIONS: readonly ReactionEmoji[] = ["👍", "❤", "🔥", "👏", "🎉", "🤣", "🤔", "😢", "😱", "🙏", "👀", "🤝"];

export function matchReactionEmoji(text: string | undefined, allowed: readonly ReactionEmoji[]): ReactionEmoji | undefined {
  const proposed = text?.trim().replace(/\ufe0f/gu, "");
  return proposed ? allowed.find((emoji) => emoji.replace(/\ufe0f/gu, "") === proposed) : undefined;
}

export async function availableReactions(api: Api, chatId: number): Promise<readonly ReactionEmoji[]> {
  try {
    const { available_reactions } = await api.getChat(chatId);
    return available_reactions?.flatMap((entry) => entry.type === "emoji" ? [entry.emoji] : []) ?? DEFAULT_REACTIONS;
  } catch (error) {
    console.warn("Babble reaction settings unavailable", { code: error instanceof GrammyError ? error.error_code : undefined });
    return [];
  }
}

export async function setBabbleReaction(api: Api, chatId: number, messageId: number, emoji: ReactionEmoji): Promise<void> {
  try {
    await api.setMessageReaction(chatId, messageId, [{ type: "emoji", emoji }]);
  } catch (error) {
    // Telegram may reject reactions after settings change or a message is deleted. Never post a text fallback.
    console.warn("Babble reaction delivery failed", { code: error instanceof GrammyError ? error.error_code : undefined });
  }
}

async function reactToMessage(env: Env, target: Message, enabled: () => Promise<boolean>, claim?: MediaReactionClaim): Promise<void> {
  const ai = trackedBabbleAi(env);
  const chatModel = await resolveBabbleChatModel(env);
  const media = babbleMedia(target);
  const text = babbleAiText(target.text ?? target.caption);
  if (!ai || !chatModel || (media ? !canUseBabbleMedia(media, env) : !text)) return;
  const visionModel = babbleVisionModel(env);
  const mediaModel = visionModel && supportsBabbleVision(visionModel) ? visionModel : undefined;
  const model = media ? (media.kind === "video" ? mediaModel ?? chatModel : mediaModel) : chatModel;
  if (!model) return;
  try {
    if (!await enabled()) return;
    const api = new Api(env.BOT_TOKEN, { apiRoot: env.TELEGRAM_API_ROOT, timeoutSeconds: 5 });
    const allowed = await availableReactions(api, target.chat.id);
    if (!allowed.length || !await enabled()) return;
    const deadline = Date.now() + AI_TIMEOUT_MS;
    const visual = media && await prepareBabbleVisual(api, env, target.chat.id, target.chat.type === "private", media, deadline, claim);
    if (media && (!visual || !await enabled())) return;
    const emoji = matchReactionEmoji(await generateBabbleReaction(ai, model, text, allowed, visual, deadline), allowed);
    if (emoji && await enabled()) await setBabbleReaction(api, target.chat.id, target.message_id, emoji);
  } catch (error) {
    console.warn("Babble reaction inference unavailable", error instanceof BabbleVisionError
      ? { reason: error.reason } : babbleAiFailure(error));
  }
}

export async function replyBabbleReaction(ctx: BotContext, env: Env): Promise<void> {
  const msg = ctx.msg;
  if (!msg?.text || msg.forward_origin || msg.via_bot || msg.has_protected_content) return;
  const target = safeParent(msg);
  if (!target || !viewableUserMessage(target)) return;
  const activity = env.CHAT_ACTIVITY.getByName(String(msg.chat.id));
  const privateChat = msg.chat.type === "private";
  if (privateChat && !await activity.claimPrivateBabble(msg.message_id)) return;
  const media = babbleMedia(target);
  ctx.defer(reactToMessage(env, target, async () => {
    if (privateChat) return true;
    const settings = await activity.babbleVisionSettings();
    return settings.mode === "ai" && (!media || (settings.vision && (media.kind !== "video" || settings.video)));
  }));
}

export async function queueMediaReaction(message: Message, env: Env, execution: ExecutionContext): Promise<void> {
  // Image files and videos are processed when sent to the bot, not as unsolicited group media.
  // Video inference costs an order of magnitude more neurons than a still photo.
  const media = babbleMedia(message);
  if (!canSeeIncomingMedia(message, env) || media?.kind === "document" || media?.kind === "video") return;
  const activity = env.CHAT_ACTIVITY.getByName(String(message.chat.id));
  const sentAt = message.date * 1000;
  // Reserve before acknowledging the update, so later opt-ins cannot pick up older media.
  const revision = await activity.claimBabbleMediaReaction(message.message_id, sentAt);
  if (revision === undefined) return;
  execution.waitUntil(reactToMessage(env, message, () => activity.babbleMediaReactionCurrent(revision, sentAt), { revision, sentAt }));
}
