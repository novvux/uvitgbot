import type { Context } from "grammy";
import { BABBLE_QUESTION_LIMIT, starterBabble } from "../babble";
import type { Env } from "../types";
import type { Command } from "./types";

export async function replyBabble(ctx: Context, env: Env, question = ""): Promise<void> {
  const chat = ctx.chat;
  let sentence: string | undefined;
  if (chat?.type === "group" || chat?.type === "supergroup") {
    try {
      sentence = await env.CHAT_ACTIVITY.getByName(String(chat.id)).babble(question);
    } catch (err) {
      console.error("failed to read babble model:", err);
    }
  }
  const id = ctx.msg?.message_id;
  await ctx.reply(sentence ?? starterBabble(Math.random, question), id ? { reply_parameters: { message_id: id } } : undefined);
}

export const babbleCommand: Command = {
  name: "babble",
  description: "Выдать короткую фразу или ответить на вопрос",
  adminOnly: false,
  handler: (ctx, env) => replyBabble(ctx, env, ctx.match.trim().slice(0, BABBLE_QUESTION_LIMIT)),
};

export const babbleLearnCommand: Command = {
  name: "babblelearn",
  description: "Включить или выключить обучение: on / off",
  adminOnly: true,

  handler: async (ctx, env) => {
    const chat = ctx.chat;
    if (chat?.type !== "group" && chat?.type !== "supergroup") return;
    const action = ctx.match.trim().toLowerCase();
    if (action !== "on" && action !== "off") {
      await ctx.reply("/babblelearn on — учиться на новых сообщениях. /babblelearn off — выключить обучение и удалить модель.");
      return;
    }

    const enabled = action === "on";
    await env.CHAT_ACTIVITY.getByName(String(chat.id)).setBabbleLearning(enabled);
    await ctx.reply(enabled
      ? "Обучение включено. Бот будет изучать некоторые новые сообщения этой группы."
      : "Обучение выключено. Модель этой группы удалена.");
  },
};
