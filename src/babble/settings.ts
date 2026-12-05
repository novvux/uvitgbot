import type { Context } from "grammy";
import type { Command } from "../commands/types";
import type { Env } from "../types";
import { babbleAiModel } from "./ai";
import { BABBLE_WARMUP } from "./markov";
import type { BabbleSettings } from "./storage";

const USAGE = [
  "/babblesettings markov — учиться на сообщениях группы и отвечать цепью Маркова.",
  "/babblesettings ai — отвечать через Workers AI, не обучая цепь Маркова.",
  "/babblesettings off — выключить ответы и обучение.",
  "/babblesettings reset — удалить данные цепи Маркова, не меняя режим.",
].join("\n");

function status(ctx: Context, env: Env, { mode, samples }: BabbleSettings): string {
  const lines = [`Режим болтовни в этом чате: ${mode}.`];
  if (mode === "markov") {
    lines.push(samples >= BABBLE_WARMUP
      ? "Цепь Маркова готова и продолжает учиться."
      : `Цепь Маркова ещё учится: ${samples}/${BABBLE_WARMUP} сообщений.`);
  } else if (mode === "ai") {
    const model = babbleAiModel(env.BABBLE_AI_MODEL);
    if (!model) lines.push("ИИ выключен в настройках Worker (BABBLE_AI_MODEL).");
    else if (!env.AI) lines.push("ИИ недоступен: у этого Worker нет привязки AI.");
    else lines.push(`Модель Workers AI: ${model}.`);
    if (ctx.msg?.has_protected_content) lines.push("Защищённый текст не передаётся в ИИ.");
    if (ctx.msg?.sender_chat) lines.push("Для ИИ отправьте /babble от своего имени, а не от имени группы или канала.");
  }
  return lines.join("\n");
}

export const babbleSettingsCommand: Command = {
  name: "babblesettings",
  description: "Болтовня: status / markov / ai / off / reset",
  adminOnly: true,

  handler: async (ctx, env) => {
    const chat = ctx.chat;
    if (chat?.type !== "group" && chat?.type !== "supergroup") return;
    const action = ctx.match.trim().toLowerCase();
    const activity = env.CHAT_ACTIVITY.getByName(String(chat.id));
    if (action === "markov" || action === "ai" || action === "off" || action === "reset") {
      const current = status(ctx, env, await activity.babbleSettings(action));
      await ctx.reply(action === "reset" ? `Данные цепи Маркова удалены.\n${current}` : current);
    } else {
      const current = status(ctx, env, await activity.babbleSettings());
      await ctx.reply(`${current}\n\n${USAGE}`);
    }
  },
};
