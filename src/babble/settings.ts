import type { Context } from "grammy";
import type { Command } from "../commands/types";
import type { Env } from "../types";
import { babbleAiModel } from "./ai";
import { BABBLE_WARMUP } from "./markov";
import type { BabbleSettings } from "./storage";
import type { MemoryMode } from "./memory";
import { babbleReaderModel } from "./reader";

const USAGE = [
  "/babblesettings markov — учиться на сообщениях группы и отвечать цепью Маркова.",
  "/babblesettings ai — отвечать через Workers AI, не обучая цепь Маркова.",
  "/babblesettings off — выключить ответы и обучение.",
  "/babblesettings reset — удалить данные цепи Маркова, не меняя режим.",
  "/babblesettings memory — посмотреть настройки памяти ИИ.",
].join("\n");

const MEMORY_USAGE = [
  "/babblesettings memory on — включить историю и заметки, не писать без обращения.",
  "/babblesettings memory proactive — разрешить боту иногда вступать в разговор самому.",
  "/babblesettings memory off — перестать собирать и использовать память.",
  "/babblesettings memory clear — удалить историю и заметки.",
].join("\n");

function status(ctx: Context, env: Env, { mode, samples, memory }: BabbleSettings & { memory: MemoryMode }): string {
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
  if (memory !== "off" || mode === "ai") {
    lines.push(`Память ИИ: ${memory}${mode !== "ai" ? " (на паузе)" : ""}.`);
    if (memory !== "off") {
      const reader = babbleReaderModel(env.BABBLE_READER_MODEL);
      lines.push(reader ? `Читатель чата: ${reader}.` : "Читатель чата выключен в настройках Worker.");
    }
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
    const [command, option] = ctx.match.trim().toLowerCase().split(/\s+/u, 2);
    const activity = env.CHAT_ACTIVITY.getByName(String(chat.id));
    if (command === "memory") {
      const action = option === "on" || option === "proactive" || option === "off" || option === "clear" ? option : undefined;
      const settings = await activity.babbleMemorySettings(chat.id, action);
      const current = status(ctx, env, settings);
      if ((action === "on" || action === "proactive") && settings.mode !== "ai") {
        await ctx.reply("Сначала выберите /babblesettings ai.");
      } else if (action === "clear") await ctx.reply(`История и заметки удалены.\n${current}`);
      else await ctx.reply(`${current}\n\n${MEMORY_USAGE}`);
    } else if (command === "markov" || command === "ai" || command === "off" || command === "reset") {
      const current = status(ctx, env, await activity.babbleSettings(command));
      await ctx.reply(command === "reset" ? `Данные цепи Маркова удалены.\n${current}` : current);
    } else {
      const current = status(ctx, env, await activity.babbleSettings());
      await ctx.reply(`${current}\n\n${USAGE}`);
    }
  },
};
