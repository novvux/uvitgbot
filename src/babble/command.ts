import { Api, Context, GrammyError } from "grammy";
import type { BotContext, Command } from "../commands/types";
import type { Env } from "../types";
import { babbleAiFailure, babbleAiModel, babbleAiText, generateAiBabble, generateWebBabble, skipAiReply, supportsBabbleVision } from "./ai";
import type { FilterOutcome, FilterTrigger } from "./filters";
import { BABBLE_TEXT_LIMIT, BABBLE_WARMUP } from "./markov";
import type { BabbleReply } from "./storage";
import { assistantTurn, memoryInput, quotedTurn, replyAnchor, safeParent, speakerOf, topicOf } from "./thread";
import type { MemoryInput } from "./thread";
import { replyBabbleReaction } from "./reactions";
import { BabbleVisionError, babbleMedia, loadBabbleImage, viewableUserMessage } from "./vision";
import { githubFileUrl, readGitHubFile, WEB_READ_CHAT_LIMIT, WebReadError } from "./web";

const AI_UNAVAILABLE = "ИИ сейчас недоступен. Попробуйте позже.";
const AI_QUOTA = "Дневная квота Workers AI исчерпана. Попробуйте завтра.";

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
  const ai = env.AI;
  const model = babbleAiModel(env.BABBLE_AI_MODEL);
  if (!ai || !model) {
    await ctx.reply(AI_UNAVAILABLE, options);
    return;
  }
  const replyCtx = new Context(ctx.update, new Api(env.BOT_TOKEN, { apiRoot: env.TELEGRAM_API_ROOT }), ctx.me);
  const enabled = async () => !group || (await activity.babbleSettings()).mode === "ai";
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
      if (!await enabled()) return;
      const text = await generateWebBabble(ai, model, babbleAiText(question), source);
      answer = `${text}\n\nИсточник: ${source.url}${source.truncated ? " (прочитано только начало файла)" : ""}`;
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
    if (await enabled()) await replyCtx.reply(answer, options);
  })().catch((error) => console.error("Babble web delivery failed", { code: error instanceof GrammyError ? error.error_code : undefined })));
}

export async function replyBabble(ctx: BotContext, env: Env, args?: string, filter?: FilterTrigger): Promise<void> {
  const { msg, chat, from } = ctx;
  if (!msg || !chat || chat.type === "channel" || !from || from.is_bot || msg.sender_chat || msg.message_id <= 0) return;
  if (args && /^web(?:\s|$)/iu.test(args)) return replyBabbleWeb(ctx, env, args.slice(3).trim());
  if (args?.toLowerCase() === "react" || (args === "" && msg.text && msg.reply_to_message?.sticker)) {
    return replyBabbleReaction(ctx, env);
  }
  const quoted = safeParent(msg);
  const manual = args !== undefined;
  const target = msg.reply_to_message;
  // Keep all media selection on the explicit command and its immediate reply target.
  const mediaMessage = manual && !filter && !msg.forward_origin ? [msg, target].find((message) => babbleMedia(message)) : undefined;
  const media = babbleMedia(mediaMessage);
  const sticker = media?.kind === "sticker";
  const reply_parameters = {
    message_id: manual && !args && mediaMessage !== msg && target?.chat.id === chat.id && (!media || quoted)
      ? target.message_id : msg.message_id,
    allow_sending_without_reply: !filter && !media,
  };
  const sharedQuote = quoted?.text ?? quoted?.caption;
  const text = args ?? msg.text ?? msg.caption ?? "";
  const activity = env.CHAT_ACTIVITY.getByName(String(chat.id));
  let selected: BabbleReply;
  if (filter) {
    // The Durable Object validates the current mode and filter before inference.
    selected = { mode: "ai" };
  } else if (chat.type === "private") {
    // Groups already deduplicate in the activity counter. DMs don't count activity.
    if (!await activity.claimPrivateBabble(msg.message_id)) return;
    selected = { mode: "ai" };
  } else {
    const topic = manual ? (args || sharedQuote || "").slice(0, BABBLE_TEXT_LIMIT) : "";
    selected = await activity.babbleReply(topic);
  }

  if (selected.mode === "off") {
    if (manual) await ctx.reply("Болтовня выключена. Администратор может выбрать режим через /babblesettings.", { reply_parameters });
    return;
  }
  if (selected.mode === "markov") {
    if (selected.text) await ctx.reply(selected.text, { reply_parameters });
    else if (manual) {
      const notice = selected.samples < BABBLE_WARMUP
        ? `Цепь Маркова ещё учится: ${selected.samples}/${BABBLE_WARMUP} сообщений.`
        : "Цепь Маркова не смогла составить новую фразу. Попробуйте ещё раз позже.";
      await ctx.reply(notice, { reply_parameters });
    }
    return;
  }
  if (msg.has_protected_content || (manual && mediaMessage !== msg && (!args || media) && target?.has_protected_content)) {
    if (manual) await ctx.reply("Защищённые сообщения не передаются в ИИ.", { reply_parameters });
    return;
  }
  if (mediaMessage && ((mediaMessage !== msg && mediaMessage !== quoted) || !viewableUserMessage(mediaMessage))) {
    await ctx.reply(sticker ? "ИИ может посмотреть только стикер пользователя из этой ветки."
      : "ИИ может посмотреть только фото пользователя из этой ветки.", { reply_parameters });
    return;
  }
  const ai = env.AI;
  const model = babbleAiModel(env.BABBLE_AI_MODEL);
  if (!ai || !model) {
    if (manual) await ctx.reply(AI_UNAVAILABLE, { reply_parameters });
    return;
  }

  const visionEnabled = async () => {
    if (chat.type === "private") return true;
    const settings = await activity.babbleVisionSettings();
    return settings.mode === "ai" && settings.vision;
  };
  if (media) {
    if (!supportsBabbleVision(model)) {
      await ctx.reply(sticker ? "Просмотр стикеров недоступен с выбранной моделью Workers AI."
        : "Просмотр фото недоступен с выбранной моделью Workers AI.", { reply_parameters });
      return;
    }
    if (!await visionEnabled()) {
      const name = sticker ? "стикеров" : "фото";
      await ctx.reply(`Просмотр ${name} выключен. Администратор может включить его: /babblesettings vision on.`, { reply_parameters });
      return;
    }
  }

  // Live matching uses the full eligible message, so keep the matched phrase in the prompt too.
  const request = filter ? text.trim() : babbleAiText(text);
  const quote = babbleAiText(sharedQuote);
  const topic = topicOf(msg);
  const anchor = replyAnchor(msg, ctx.me.id);
  const immediate = !filter && quoted && (quote || mediaMessage === quoted)
    ? quotedTurn(quoted, quote || (sticker ? "[стикер]" : "[фото]"), ctx.me.id) : undefined;
  const observed = memoryInput(msg, args);
  // Acknowledge Telegram before inference completes; use a separate API for delivery.
  const replyCtx = new Context(ctx.update, new Api(env.BOT_TOKEN, { apiRoot: env.TELEGRAM_API_ROOT }), ctx.me);
  ctx.defer((async () => {
    if (filter && !await activity.claimBabbleFilter(msg.message_id, filter)) return;
    let outcome: FilterOutcome = "suppressed";
    try {
      let answer: string;
      let revision: number | undefined;
      let generated = false;
      try {
        const memory = chat.type === "private" ? undefined
          : await activity.babbleMemoryContext(topic, msg.message_id, filter ? "" : `${request} ${quote}`, anchor, !!filter);
        revision = memory?.revision;
        if (filter && revision !== filter.revision) return;
        const imageUrl = media && await loadBabbleImage(replyCtx.api, env, media);
        if (imageUrl && !await visionEnabled()) return;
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
          current: { ...speakerOf(msg), reply_to_id: anchor?.id },
          quote: immediate,
          filter,
          imageUrl,
        });
        generated = true;
      } catch (error) {
        if (error instanceof BabbleVisionError) {
          console.warn("Babble vision unavailable", { reason: error.reason, kind: media?.kind });
          answer = sticker
            ? error.reason === "no_preview" || error.reason === "too_large" ? "У стикера нет подходящего неподвижного превью."
              : "Не удалось открыть изображение стикера из Telegram."
            : error.reason === "too_large" ? "Фото слишком большое. Попробуйте отправить его в меньшем размере."
              : "Не удалось открыть фото из Telegram. Попробуйте отправить его снова.";
        } else {
          const failure = babbleAiFailure(error);
          console.warn("Babble AI inference failed", { model, ...failure });
          if (filter) {
            outcome = "inference_failed";
            return;
          }
          answer = failure.code === 3036 ? AI_QUOTA : AI_UNAVAILABLE;
        }
      }
      if (filter) {
        if (skipAiReply(answer)) {
          outcome = "skipped";
          return;
        }
        if (!await activity.claimBabbleFilterPost(msg.message_id, filter)) return;
      } else if (revision !== undefined && !await activity.babbleMemoryCurrent(revision)) return;

      if (media && generated && !await visionEnabled()) return;
      outcome = "delivery_failed";
      const sent = await replyCtx.reply(answer, {
        reply_parameters, disable_notification: filter ? true : undefined, link_preview_options: { is_disabled: true },
      });
      outcome = "sent";
      // Do not retain the vision prompt or an answer derived from the image.
      if (!media && revision !== undefined && generated && !sent.has_protected_content) {
        const prompt = args ? observed : undefined;
        const turn = assistantTurn(topic, reply_parameters.message_id, answer);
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
  description: "Ответить в выбранном режиме болтовни",
  adminOnly: false,
  handler: (ctx, env) => replyBabble(ctx, env, ctx.match.trim()),
};
