import { Api, Context, GrammyError } from "grammy";
import type { BotContext, Command } from "../commands/types";
import type { Env } from "../types";
import { babbleAiFailure, babbleAiModel, babbleAiText, generateAiBabble } from "./ai";
import { BABBLE_TEXT_LIMIT, BABBLE_WARMUP } from "./markov";
import type { BabbleReply } from "./storage";

const AI_UNAVAILABLE = "ИИ сейчас недоступен. Попробуйте позже.";

export async function replyBabble(ctx: BotContext, env: Env, args?: string): Promise<void> {
  const { msg, chat, from } = ctx;
  if (!msg || !chat || chat.type === "channel" || !from || from.is_bot || msg.sender_chat || msg.message_id <= 0) return;
  const quoted = msg.reply_to_message;
  const manual = args !== undefined;
  const reply_parameters = {
    message_id: manual && !args && quoted ? quoted.message_id : msg.message_id,
    allow_sending_without_reply: true,
  };
  const sharedQuote = quoted?.has_protected_content ? undefined : quoted?.text ?? quoted?.caption;
  const text = args ?? msg.text ?? msg.caption ?? "";
  const activity = env.CHAT_ACTIVITY.getByName(String(chat.id));
  let selected: BabbleReply;
  if (chat.type === "private") {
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
  if (msg.has_protected_content || (manual && !args && quoted?.has_protected_content)) {
    if (manual) await ctx.reply("Защищённые сообщения не передаются в ИИ.", { reply_parameters });
    return;
  }
  const ai = env.AI;
  const model = babbleAiModel(env.BABBLE_AI_MODEL);
  if (!ai || !model) {
    if (manual) await ctx.reply(AI_UNAVAILABLE, { reply_parameters });
    return;
  }

  const request = babbleAiText(text);
  const quote = babbleAiText(sharedQuote);
  // Acknowledge Telegram before inference completes; use a separate API for delivery.
  const replyCtx = new Context(ctx.update, new Api(env.BOT_TOKEN, { apiRoot: env.TELEGRAM_API_ROOT }), ctx.me);
  ctx.defer((async () => {
    let answer: string;
    let revision: number | undefined;
    try {
      const topic = msg.is_topic_message ? (msg.message_thread_id ?? 0) : 0;
      const memory = chat.type === "private" ? undefined : await activity.babbleMemoryContext(topic, msg.message_id, `${request} ${quote}`);
      revision = memory?.revision;
      answer = await generateAiBabble(ai, model, request, quote, memory && {
        ...memory,
        lookup: (query) => activity.babbleHistory(memory.revision, query),
      });
    } catch (error) {
      const failure = babbleAiFailure(error);
      console.warn("Babble AI inference failed", { model, ...failure });
      answer = failure.code === 3036 ? "Дневная квота Workers AI исчерпана. Попробуйте завтра." : AI_UNAVAILABLE;
    }
    if (revision !== undefined && !await activity.babbleMemoryCurrent(revision)) return;
    await replyCtx.reply(answer, { reply_parameters, link_preview_options: { is_disabled: true } });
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
