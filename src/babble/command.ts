import { Api, Context, GrammyError } from "grammy";
import type { BotContext, Command } from "../commands/types";
import type { Env } from "../types";
import type { BabbleAddressContext } from "./address";
import { AI_TIMEOUT_MS, babbleAiFailure, babbleAiText, generateAiBabble, generateWebBabble, skipAiReply } from "./ai";
import type { FilterOutcome, FilterTrigger } from "./filters";
import { babbleReplyEntities, mentionReferences } from "./mentions";
import type { AiReply } from "./mentions";
import { assistantTurn, memoryInput, quotedTurn, replyAnchor, safeParent, speakerOf, topicOf } from "./thread";
import type { MemoryInput } from "./thread";
import { replyBabbleReaction } from "./reactions";
import { babbleVisionModel, supportsBabbleVision } from "./models.ts";
import { resolveBabbleChatModel, trackedBabbleAi } from "./usage";
import { rememberIntent } from "./rules";
import { BabbleVisionError, babbleMedia, canUseBabbleMedia, prepareBabbleVisual, viewableUserMessage } from "./vision";
import { githubFileUrl, readGitHubFile, WEB_READ_CHAT_LIMIT, WebReadError } from "./web";

const AI_UNAVAILABLE = "ИИ сейчас недоступен. Попробуйте позже.";
const AI_QUOTA = "Дневная квота Workers AI исчерпана. Попробуйте завтра.";
const BABBLE_OFF = "Болтовня выключена. Администратор может включить её через /babblesettings ai.";

async function replyBabbleWeb(ctx: BotContext, env: Env, args: string): Promise<void> {
  const { msg, chat } = ctx;
  if (!msg || !chat || msg.forward_origin || msg.via_bot) return;
  const group = chat.type !== "private";
  const activity = env.CHAT_ACTIVITY.getByName(String(chat.id));
  if (!group && !await activity.claimPrivateBabble(msg.message_id)) return;
  const options = {
    reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: false },
    link_preview_options: { is_disabled: true },
  };
  if (msg.has_protected_content) {
    await ctx.reply("Защищённые сообщения не передаются в ИИ.", options);
    return;
  }
  const [, link, question] = /^(\S+)(?:\s+([\s\S]*))?$/u.exec(args) ?? [];
  const url = link && githubFileUrl(link);
  if (!msg.text || !url) {
    await ctx.reply("В текстовой команде /babble web укажите HTTPS-ссылку на публичный файл GitHub, затем вопрос. Ссылки на репозиторий целиком и ссылки с параметрами не поддерживаются.", options);
    return;
  }
  const ai = trackedBabbleAi(env);
  const model = await resolveBabbleChatModel(env);
  if (!ai || !model) {
    await ctx.reply(AI_UNAVAILABLE, options);
    return;
  }
  const replyCtx = new Context(ctx.update, new Api(env.BOT_TOKEN, { apiRoot: env.TELEGRAM_API_ROOT }), ctx.me);
  const enabled = async () => !group || await activity.babbleEnabled();
  ctx.defer((async () => {
    const claim = await activity.claimBabbleWebRead(group ? "group" : "private");
    if (claim !== "allowed") {
      await replyCtx.reply(claim === "mode" ? "Чтение GitHub доступно только в режиме ai."
        : `Дневной лимит чтения GitHub для этого чата исчерпан (${WEB_READ_CHAT_LIMIT}, сброс в 00:00 UTC).`, options);
      return;
    }
    const budget = env.CHAT_ACTIVITY.getByName("babble:web:bot-budget:v1");
    if (await budget.claimBabbleWebRead("bot") !== "allowed") {
      await replyCtx.reply("Общий дневной лимит чтения GitHub исчерпан. Попробуйте после 00:00 UTC.", options);
      return;
    }
    if (!await enabled()) return;
    let answer: string;
    try {
      const source = await readGitHubFile(url);
      const context = group ? await activity.babbleWebContext() : undefined;
      if (group && !context) return;
      answer = await generateWebBabble(ai, model, babbleAiText(question), source, context);
    } catch (error) {
      if (error instanceof WebReadError) {
        answer = error.reason === "not_text" ? "GitHub не вернул читаемый текстовый файл."
          : error.reason === "timeout" ? "GitHub не ответил вовремя."
          : "Не удалось открыть файл. Проверьте, что ссылка ведёт на публичный файл GitHub.";
      } else {
        const failure = babbleAiFailure(error);
        console.warn("Babble web inference failed", { model, ...failure });
        answer = failure.code === 3036 ? AI_QUOTA : AI_UNAVAILABLE;
      }
    }
    const entities = await babbleReplyEntities(env, chat.id, { text: answer });
    if (await enabled()) await replyCtx.reply(answer, { ...options, entities });
  })().catch((error) => console.error("Babble web delivery failed", { code: error instanceof GrammyError ? error.error_code : undefined })));
}

export async function replyBabble(ctx: BotContext, env: Env, args?: string, filter?: FilterTrigger, address?: BabbleAddressContext): Promise<void> {
  const { msg, chat, from } = ctx;
  if (!msg || !chat || chat.type === "channel" || !from || from.is_bot || msg.sender_chat || msg.message_id <= 0) return;
  const profileSetting = msg.text && args && /^profile\s+(on|off)$/iu.exec(args);
  if (profileSetting) {
    if (msg.forward_origin || msg.via_bot) return;
    if (chat.type === "private") {
      await ctx.reply("Персональная память работает только в группах.");
      return;
    }
    const enabled = await env.CHAT_ACTIVITY.getByName(String(chat.id))
      .configureBabbleProfile(from.id, msg.message_id, profileSetting[1].toLowerCase() === "on");
    await ctx.reply(enabled ? "Персональная память для вас разрешена, если в группе включена память Бабла."
      : "Ваши персональные заметки в этой группе удалены; новые больше не сохраняются.");
    return;
  }
  if (args && /^web(?:\s|$)/iu.test(args)) return replyBabbleWeb(ctx, env, args.slice(3).trim());
  if (args?.toLowerCase() === "react" || (args === "" && msg.text && msg.reply_to_message?.sticker)) {
    return replyBabbleReaction(ctx, env);
  }
  const quoted = safeParent(msg);
  const manual = args !== undefined;
  const target = msg.reply_to_message;
  // Look at the current attachment first, then the immediate reply target (never older history).
  const mediaMessage = !filter && !msg.forward_origin && (manual || !msg.via_bot)
    ? [msg, manual ? target : quoted].find((message) => babbleMedia(message)) : undefined;
  let media = babbleMedia(mediaMessage);
  const sticker = media?.kind === "sticker";
  const video = media?.kind === "video";
  const attachmentLabel = video ? "[видео]" : sticker ? "[стикер]" : media?.kind === "document" ? "[изображение]" : "[фото]";
  const reply_parameters = {
    message_id: manual && !args && mediaMessage !== msg && target?.chat.id === chat.id && (!media || quoted)
      ? target.message_id : msg.message_id,
    allow_sending_without_reply: !filter && !media,
  };
  const sharedQuote = quoted?.text ?? quoted?.caption;
  const text = args ?? msg.text ?? msg.caption ?? "";
  const activity = env.CHAT_ACTIVITY.getByName(String(chat.id));
  const privateChat = chat.type === "private";
  if (privateChat) {
    // Groups already deduplicate in the activity counter. DMs don't count activity.
    if (!await activity.claimPrivateBabble(msg.message_id)) return;
  } else if (!filter && !await activity.babbleEnabled()) {
    if (manual) await ctx.reply(BABBLE_OFF, { reply_parameters });
    return;
  }
  if (msg.has_protected_content || (manual && mediaMessage !== msg && (!args || media) && target?.has_protected_content)) {
    if (manual) await ctx.reply("Защищённые сообщения не передаются в ИИ.", { reply_parameters });
    return;
  }
  if (mediaMessage && ((mediaMessage !== msg && mediaMessage !== quoted) || !viewableUserMessage(mediaMessage) ||
      (!manual && mediaMessage.forward_origin))) {
    if (manual) {
      await ctx.reply(sticker ? "ИИ может посмотреть только стикер пользователя из этой ветки."
        : video ? "ИИ может посмотреть только видео пользователя из этой ветки."
          : "ИИ может посмотреть только фото пользователя из этой ветки.", { reply_parameters });
      return;
    }
    media = undefined;
  }
  const ai = trackedBabbleAi(env);
  const chatModel = await resolveBabbleChatModel(env);
  if (!ai || !chatModel) {
    if (manual) await ctx.reply(AI_UNAVAILABLE, { reply_parameters });
    return;
  }
  const visionModel = babbleVisionModel(env);
  const mediaModel = visionModel && supportsBabbleVision(visionModel) ? visionModel : undefined;

  const visionEnabled = async () => {
    if (privateChat) return true;
    const settings = await activity.babbleVisionSettings();
    return settings.mode === "ai" && settings.vision && (!video || settings.video);
  };
  if (media && !canUseBabbleMedia(media, env)) {
    if (manual) {
      await ctx.reply(video ? "Просмотр видео недоступен: модель Clef-Omni выключена в настройках Worker."
        : sticker ? "Просмотр стикеров недоступен с выбранной моделью Workers AI."
          : "Просмотр фото недоступен с выбранной моделью Workers AI.", { reply_parameters });
      return;
    }
    media = undefined;
  }
  if (media && !await visionEnabled()) {
    if (manual) {
      const name = video ? "видео" : sticker ? "стикеров" : "фото";
      const setting = video ? "video" : "vision";
      await ctx.reply(`Просмотр ${name} выключен. Администратор может включить его: /babblesettings ${setting} on.`, { reply_parameters });
      return;
    }
    media = undefined;
  }
  if (!manual && !media && !text.trim() && (mediaMessage || babbleMedia(msg))) return;

  // Text turns use the fast chat model; media turns stay on the vision model.
  const model = media ? (media.kind === "video" ? mediaModel ?? chatModel : mediaModel) : chatModel;
  if (!model) return;

  // Live matching uses the full eligible message, so keep the matched phrase in the prompt too.
  const request = filter ? text.trim() : babbleAiText(text);
  const quote = babbleAiText(sharedQuote);
  const topic = topicOf(msg);
  const anchor = address?.follows === undefined ? replyAnchor(msg, ctx.me.id) : { id: address.follows };
  const immediate = !filter && quoted && (quote || (media && mediaMessage === quoted))
    ? quotedTurn(quoted, quote || attachmentLabel, ctx.me.id) : undefined;
  const observed = memoryInput(msg, args);
  const current = speakerOf(msg);
  const intent = !filter && !media && msg.text ? rememberIntent(request) : undefined;
  const tags = !privateChat && !filter && !media && !intent && address?.kind !== "follow_up" && !msg.forward_origin && !msg.via_bot
    ? mentionReferences(msg, request) : undefined;
  // Acknowledge Telegram before inference completes; use a separate API for delivery.
  const replyCtx = new Context(ctx.update, new Api(env.BOT_TOKEN, { apiRoot: env.TELEGRAM_API_ROOT }), ctx.me);
  ctx.defer((async () => {
    if (filter && !await activity.claimBabbleFilter(msg.message_id, filter)) return;
    let outcome: FilterOutcome = "suppressed";
    try {
      let answer: AiReply;
      let revision: number | undefined;
      let profileGuard: { authorId: number; settingId: number } | undefined;
      let generated = false;
      try {
        const promptContext = privateChat ? undefined : await activity.babblePromptContext(topic, msg.message_id, {
          request: filter ? "" : `${request} ${quote}`, anchor, replyOnly: !!filter,
          profileAuthorId: !filter && !msg.forward_origin && !msg.via_bot ? from.id : undefined,
          current, quote: immediate, tags,
        });
        if (!privateChat && !promptContext) return;
        const memory = promptContext?.memory;
        revision = memory?.revision;
        if (memory?.profile) profileGuard = { authorId: from.id, settingId: memory.profile.settingId };
        if (filter && revision !== filter.revision) return;
        const prior = address?.follows === undefined ? undefined : memory?.chain?.at(-1);
        if (address?.follows !== undefined && (prior?.message_id !== address.follows || prior.kind !== "bot")) return;
        const deadline = Date.now() + AI_TIMEOUT_MS;
        if (media && !await visionEnabled()) return;
        const visual = media && await prepareBabbleVisual(replyCtx.api, env, chat.id, privateChat, media, deadline);
        if (media && (!visual || !await visionEnabled())) return;
        // Media preparation may take several seconds; honor an opt-out before uploading the prompt.
        if (media && memory && profileGuard && !await activity.babbleMemoryCurrent(memory.revision, profileGuard)) return;
        const evidence = !media && memory?.filters && [...(memory.chain ?? memory.recent), anchor?.inline, observed]
          .filter((entry): entry is MemoryInput => entry?.kind === "user" || entry?.kind === "prompt")
          .map((entry) => entry === observed ? request : entry.text);
        answer = await generateAiBabble(ai, model, request, {
          context: memory && {
            ...memory,
            lookup: (query) => activity.babbleHistory(memory.revision, query),
            changeFilter: evidence ? (action) => activity.babbleChatFilter(memory.revision, action, evidence, filter?.keyword) : undefined,
          },
          chain: anchor === undefined ? undefined : [],
          current: { ...(promptContext?.current ?? current), reply_to_id: address?.follows === undefined ? anchor?.id : undefined },
          address: manual ? { kind: "command" } : address,
          quote: promptContext?.quote ?? immediate,
          tagTargets: promptContext?.tagTargets,
          filter,
          remembered: promptContext?.requested.entries,
          expiredPreferences: promptContext?.requested.expiredPreferences,
          rememberRequest: intent ? {
            intent,
            change: address?.kind !== "follow_up" && observed && promptContext?.requested.enabled
              ? (change) => activity.changeBabbleRemembered(msg.message_id, request, change) : undefined,
          } : undefined,
          visual: visual && { ...visual, source: mediaMessage === msg ? "current_message" : "reply_target" },
        }, deadline);
        generated = true;
      } catch (error) {
        if (error instanceof BabbleVisionError) {
          console.warn("Babble vision unavailable", { reason: error.reason, kind: media?.kind });
          answer = { text: video
            ? error.reason === "too_large" ? "Видео слишком большое. Отправьте ролик до 8 МБ и не длиннее 60 секунд."
              : error.reason === "invalid_video" ? "Не удалось прочитать видео. Поддерживаются MP4 и WebM."
                : error.reason === "limit" ? "Дневной лимит разбора видео для этого чата исчерпан. Попробуйте завтра."
                  : "Не удалось загрузить видео из Telegram. Попробуйте отправить его снова."
            : sticker
              ? error.reason === "no_preview" || error.reason === "too_large" ? "У стикера нет подходящего неподвижного превью."
                : "Не удалось открыть изображение стикера из Telegram."
              : error.reason === "too_large" ? "Фото слишком большое. Попробуйте отправить его в меньшем размере."
                : "Не удалось открыть фото из Telegram. Попробуйте отправить его снова." };
        } else {
          const failure = babbleAiFailure(error);
          console.warn("Babble AI inference failed", { model, ...failure });
          if (filter) {
            outcome = "inference_failed";
            return;
          }
          answer = { text: failure.code === 3036 ? AI_QUOTA : AI_UNAVAILABLE };
        }
      }
      if (address?.kind === "follow_up" && (!generated || skipAiReply(answer.text))) return;
      if (media && (!await visionEnabled() || (generated && !manual && skipAiReply(answer.text)))) return;
      const entities = await babbleReplyEntities(env, chat.id, answer);
      if (filter) {
        if (skipAiReply(answer.text)) {
          outcome = "skipped";
          return;
        }
        if (!await activity.claimBabbleFilterPost(msg.message_id, filter)) return;
      } else if (!privateChat && !(revision === undefined ? await activity.babbleEnabled()
        : await activity.babbleMemoryCurrent(revision, profileGuard))) return;

      outcome = "delivery_failed";
      const sent = await replyCtx.reply(answer.text, {
        entities, reply_parameters: { ...reply_parameters, allow_sending_without_reply: !filter && !media },
        disable_notification: filter ? true : undefined, link_preview_options: { is_disabled: true },
      });
      outcome = "sent";
      // Save/forget acknowledgements aren't conversation history: that would keep old preferences alive after removal.
      if (!media && !intent && revision !== undefined && generated && !sent.has_protected_content) {
        const prompt = args ? observed : undefined;
        const turn = assistantTurn(topic, reply_parameters.message_id, answer.text, from.id);
        const saved = [
          ...(prompt ? [{ ...prompt, message_id: msg.message_id }] : []),
          ...(turn ? [{ ...turn, message_id: sent.message_id }] : []),
        ];
        if (saved.length) await activity.rememberBabbleTurns(revision, saved);
      }
    } finally {
      if (filter) await activity.finishBabbleFilter(msg.message_id, outcome);
    }
  })().catch((error) => console.error("Babble AI delivery failed", {
    code: error instanceof GrammyError ? error.error_code : undefined,
  })));
}

export const babbleCommand: Command = {
  name: "babble",
  description: "Ответить через Workers AI",
  adminOnly: false,
  handler: (ctx, env) => replyBabble(ctx, env, ctx.match.trim()),
};
