import { Api, Context, GrammyError } from "grammy";
import type { BotContext, Command } from "../commands/types";
import type { Env } from "../types";
import { babbleAiFailure, babbleAiModel, babbleAiText, generateAiBabble, skipAiReply } from "./ai";
import type { FilterTrigger } from "./filters";
import { BABBLE_TEXT_LIMIT, BABBLE_WARMUP } from "./markov";
import type { BabbleReply } from "./storage";
import { assistantTurn, memoryInput, quotedTurn, replyAnchor, safeParent, speakerOf, topicOf } from "./thread";
import type { MemoryInput } from "./thread";

const AI_UNAVAILABLE = "ИИ сейчас недоступен. Попробуйте позже.";

export async function replyBabble(ctx: BotContext, env: Env, args?: string, filter?: FilterTrigger): Promise<void> {
  const { msg, chat, from } = ctx;
  if (!msg || !chat || chat.type === "channel" || !from || from.is_bot || msg.sender_chat || msg.message_id <= 0) return;
  const quoted = safeParent(msg);
  const manual = args !== undefined;
  const target = msg.reply_to_message;
  const reply_parameters = {
    message_id: manual && !args && target?.chat.id === chat.id ? target.message_id : msg.message_id,
    allow_sending_without_reply: !filter,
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
  if (msg.has_protected_content || (manual && !args && msg.reply_to_message?.has_protected_content)) {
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
  const topic = topicOf(msg);
  const anchor = replyAnchor(msg, ctx.me.id);
  const immediate = quoted && quote ? quotedTurn(quoted, quote, ctx.me.id) : undefined;
  const observed = memoryInput(msg, args);
  // Acknowledge Telegram before inference completes; use a separate API for delivery.
  const replyCtx = new Context(ctx.update, new Api(env.BOT_TOKEN, { apiRoot: env.TELEGRAM_API_ROOT }), ctx.me);
  ctx.defer((async () => {
    if (filter && !await activity.claimBabbleFilter(msg.message_id, filter)) return;
    let answer: string;
    let revision: number | undefined;
    let generated = false;
    try {
      const memory = chat.type === "private" ? undefined : await activity.babbleMemoryContext(topic, msg.message_id, `${request} ${quote}`, anchor);
      revision = memory?.revision;
      if (filter && revision !== filter.revision) return;
      const evidence = memory?.filters && [...(memory.chain ?? memory.recent), anchor?.inline, observed]
        .filter((entry): entry is MemoryInput => entry?.kind === "user" || entry?.kind === "prompt").map(({ text }) => text);
      answer = await generateAiBabble(ai, model, request, {
        context: memory && {
          ...memory,
          lookup: (query) => activity.babbleHistory(memory.revision, query),
          changeFilter: evidence && ((action) => activity.babbleChatFilter(memory.revision, action, evidence)),
        },
        chain: anchor === undefined ? undefined : [],
        current: speakerOf(msg),
        quote: immediate,
        filterKeyword: filter?.keyword,
      });
      generated = true;
    } catch (error) {
      const failure = babbleAiFailure(error);
      console.warn("Babble AI inference failed", { model, ...failure });
      if (filter) return;
      answer = failure.code === 3036 ? "Дневная квота Workers AI исчерпана. Попробуйте завтра." : AI_UNAVAILABLE;
    }
    if (filter) {
      if (skipAiReply(answer) || !await activity.claimBabbleFilterPost(msg.message_id, filter)) return;
    } else if (revision !== undefined && !await activity.babbleMemoryCurrent(revision)) return;

    const sent = await replyCtx.reply(answer, {
      reply_parameters, disable_notification: filter ? true : undefined, link_preview_options: { is_disabled: true },
    });
    if (revision !== undefined && generated && !sent.has_protected_content) {
      const prompt = args ? observed : undefined;
      const turn = assistantTurn(topic, reply_parameters.message_id, answer);
      const saved = [
        ...(prompt ? [{ ...prompt, message_id: msg.message_id }] : []),
        ...(turn ? [{ ...turn, message_id: sent.message_id }] : []),
      ];
      if (saved.length) await activity.rememberBabbleTurns(revision, saved);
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
