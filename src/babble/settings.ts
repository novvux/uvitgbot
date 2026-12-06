import type { Context } from "grammy";
import type { Command } from "../commands/types";
import type { Env } from "../types";
import { AI_TIMEOUT_MS, babbleAiModel, supportsBabbleVision } from "./ai";
import { BABBLE_WARMUP } from "./markov";
import type { BabbleSettings } from "./storage";
import { MAX_FILTER_CONTEXT_LENGTH, matchesKeyword } from "./filters";
import type { FilterAction, FilterOutcome, FilterResult } from "./filters";
import type { MemoryMode } from "./memory";
import { babbleReaderModel } from "./reader";

const USAGE = [
  "/babblesettings markov — учиться на сообщениях группы и отвечать цепью Маркова.",
  "/babblesettings ai — отвечать через Workers AI, не обучая цепь Маркова.",
  "/babblesettings off — выключить ответы и обучение.",
  "/babblesettings reset — удалить данные цепи Маркова, не меняя режим.",
  "/babblesettings memory — посмотреть настройки памяти ИИ.",
  "/babblesettings vision — посмотреть настройки разбора фото и стикеров.",
  "/babblesettings filters — посмотреть фильтры для автоматических ответов.",
].join("\n");

const MEMORY_USAGE = [
  "/babblesettings memory on — включить историю и заметки, не писать без обращения.",
  "/babblesettings memory proactive — разрешить боту иногда отвечать и ставить реакции без команды.",
  "/babblesettings memory off — перестать собирать и использовать память.",
  "/babblesettings memory clear — удалить историю, заметки и фильтры.",
].join("\n");

function visionStatus(env: Env, { mode, vision }: Pick<BabbleSettings, "mode" | "vision">): string {
  if (!vision) return "Просмотр фото и стикеров: выключен.";
  if (mode !== "ai") return "Просмотр фото и стикеров: на паузе (нужен режим ai).";
  if (!env.AI || !supportsBabbleVision(babbleAiModel(env.BABBLE_AI_MODEL))) return "Просмотр фото и стикеров: недоступен с текущими настройками Workers AI.";
  return "Просмотр фото: включён только по команде /babble.\nПросмотр стикеров: по команде /babble и для реакций в режиме memory proactive.";
}

function status(ctx: Context, env: Env, { mode, samples, memory, vision, pollMinutes }: BabbleSettings & { memory: MemoryMode; pollMinutes: number }): string {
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
  if (mode === "ai") lines.push(visionStatus(env, { mode, vision }));
  if (memory !== "off" || mode === "ai") {
    lines.push(`Память ИИ: ${memory}${mode !== "ai" ? " (на паузе)" : ""}.`);
    if (memory !== "off") {
      const reader = babbleReaderModel(env.BABBLE_READER_MODEL);
      lines.push(reader ? `Читатель чата: ${reader}.\nИнтервал читателя: ${pollMinutes} мин. (при новых сообщениях).` : "Читатель чата выключен в настройках Worker.");
    }
  }
  return lines.join("\n");
}

const FILTER_USAGE = [
  "/babblesettings filters test <текст>",
  "/babblesettings filters add <слово или фраза> [| пояснение]",
  "/babblesettings filters remove <слово или фраза>",
  "/babblesettings filters clear",
].join("\n");
const FILTER_STATUS: Record<FilterResult, string> = {
  added: "Фильтр добавлен.", removed: "Фильтр удалён.", cleared: "Фильтры удалены.",
  not_found: "Фильтр не найден.", full: "Сначала удалите один из фильтров.",
  invalid_keyword: "Укажите слово или фразу (3–48 символов, до 4 слов, без шаблонов).",
  invalid_context: `Пояснение должно быть не длиннее ${MAX_FILTER_CONTEXT_LENGTH} символов, без ссылок и контактов.`,
  admin_owned: "Фильтр создан администратором.", other_model_owned: "Фильтр создан другой моделью.",
  triggering_filter: "Нельзя удалить фильтр во время его срабатывания.",
  inactive: "Фильтр сейчас неактивен.", not_observed: "Нет совпадения в истории.",
};
const FILTER_OUTCOME: Record<FilterOutcome, string> = {
  checking: "ИИ проверяет совпадение", skipped: "ИИ решил не отвечать (SKIP)", sent: "ответ отправлен",
  inference_failed: "ошибка Workers AI", delivery_failed: "не удалось отправить ответ в Telegram",
  suppressed: "ответ отменён: изменились настройки или исчерпан лимит",
};
const utcTime = (ms: number) => `${new Date(ms).toISOString().slice(0, 19).replace("T", " ")} UTC`;

export const babbleSettingsCommand: Command = {
  name: "babblesettings",
  description: "Болтовня: status / markov / ai / off / reset",
  adminOnly: true,

  handler: async (ctx, env) => {
    const chat = ctx.chat;
    if (chat?.type !== "group" && chat?.type !== "supergroup") return;
    const [rawCommand, rawOption, ...args] = ctx.match.trim().split(/\s+/u);
    const command = rawCommand.toLowerCase();
    const option = rawOption?.toLowerCase();
    const activity = env.CHAT_ACTIVITY.getByName(String(chat.id));
    if (command === "filters") {
      const text = args.join(" ");
      const [keyword, ...context] = text.split("|");
      const action: FilterAction | undefined = option === "add"
        ? { op: "add", keyword, context: context.length ? context.join("|") : undefined }
        : option === "remove" ? { op: "remove", keyword: text }
        : option === "clear" ? { op: "clear" } : undefined;
      const { filters, result, active, checksLeft, postsLeft, nextPostAt, lastRun } = await activity.babbleFilters(action);
      const labels = { admin: "админ", reader: "читатель", chat: "чат-модель" };
      const list = filters.map(({ keyword, source, context }) => `• ${keyword} (${labels[source]})${context ? ` — ${context}` : ""}`).join("\n");
      const lines = [result && FILTER_STATUS[result]];
      if (!active) lines.push("Фильтры на паузе: нужен режим ai + memory proactive.");
      else if (!env.AI || !babbleAiModel(env.BABBLE_AI_MODEL)) lines.push("Фильтры на паузе: чат-модель недоступна.");
      else lines.push("Фильтры активны.");
      if (option === "test") {
        const match = text && filters.find(({ keyword }) => matchesKeyword(text, keyword));
        lines.push(!text ? "Укажите текст для проверки." : match ? `Совпадение: «${match.keyword}». ИИ не вызывался.`
          : "Нет совпадения. Фильтры ищут целые слова и фразы.");
      }
      lines.push(`Осталось сегодня (UTC): проверок ${checksLeft}, ответов ${postsLeft}.`);
      if (nextPostAt && postsLeft && checksLeft) lines.push(`Пауза после ответа до ${utcTime(nextPostAt)}.`);
      if (lastRun) {
        const outcome = lastRun.outcome === "checking" && Date.now() - lastRun.at > AI_TIMEOUT_MS + 10_000
          ? "проверка не завершилась"
          : FILTER_OUTCOME[lastRun.outcome];
        lines.push(`Последняя проверка (${utcTime(lastRun.at)}): ${outcome}.`);
      }
      lines.push(list || "Нет фильтров.", `\n${FILTER_USAGE}`);
      await ctx.reply(lines.filter(Boolean).join("\n"));
    } else if (command === "vision") {
      const enabled = option === "on" ? true : option === "off" ? false : undefined;
      const current = await activity.babbleVisionSettings(enabled);
      await ctx.reply(`${visionStatus(env, current)}\n/babblesettings vision on|off\nДобавьте /babble в подпись к фото или задайте вопрос ответом на фото или стикер.\nОтветьте /babble react на сообщение, чтобы бот поставил реакцию вместо текста.`);
    } else if (command === "memory") {
      const action = option === "on" || option === "proactive" || option === "off" || option === "clear" ? option : undefined;
      const settings = await activity.babbleMemorySettings(chat.id, action);
      const current = status(ctx, env, settings);
      if ((action === "on" || action === "proactive") && settings.mode !== "ai") {
        await ctx.reply("Сначала выберите /babblesettings ai.");
      } else if (action === "clear") await ctx.reply(`История, заметки и фильтры удалены.\n${current}`);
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
