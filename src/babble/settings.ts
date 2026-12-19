import type { Context } from "grammy";
import type { Command } from "../commands/types";
import type { Env } from "../types";
import { AI_TIMEOUT_MS, babbleAiModel } from "./ai";
import { babbleVideoModel } from "./video";
import { babbleVisionModel, supportsBabbleVision, DEFAULT_BABBLE_AI_MODEL, PREMIUM_BABBLE_AI_MODEL } from "./models.ts";
import { FREE_DAILY_NEURONS, PREMIUM_AI_MIN_NEURONS } from "./usage.ts";
import type { BabbleSettings } from "./storage";
import { findMatchingFilter, MAX_FILTER_CONTEXT_LENGTH } from "./filters";
import type { FilterAction, FilterOutcome, FilterResult } from "./filters";
import type { MemoryMode } from "./memory";
import type { ExpiredPreferences } from "./preferences";
import { babbleReaderModel } from "./reader";
import { babbleStyleText } from "./style";
import type { StylePreference } from "./style";

const USAGE = [
  "/babblesettings ai — включить ответы через Workers AI.",
  "/babblesettings off — приостановить ответы и сбор памяти.",
  "/babblesettings memory — посмотреть настройки памяти ИИ.",
  "/babblesettings vision — посмотреть настройки разбора фото и стикеров.",
  "/babblesettings video — посмотреть настройки разбора видео.",
  "/babblesettings filters — посмотреть фильтры для автоматических ответов.",
  "/babblesettings rules — посмотреть, что Бабл запомнил по просьбе участников.",
].join("\n");

const MEMORY_USAGE = [
  "/babblesettings memory on — запоминать историю, профили и стиль группы; отвечать только на обращения.",
  "/babblesettings memory proactive — разрешить боту иногда отвечать и ставить реакции без команды.",
  "/babblesettings memory off — перестать собирать и использовать память.",
  "/babblesettings memory clear — удалить историю, заметки, профили, фильтры и выученный стиль.",
].join("\n");

function visionStatus(env: Env, { mode, vision, video }: Pick<BabbleSettings, "mode" | "vision" | "video">): string {
  const visionModel = babbleVisionModel(env);
  const photo = !vision ? "Просмотр фото и стикеров: выключен."
    : mode !== "ai" ? "Просмотр фото и стикеров: на паузе (нужен режим ai)."
      : !env.AI || !visionModel || !supportsBabbleVision(visionModel)
        ? "Просмотр фото и стикеров: недоступен с текущими настройками Workers AI."
        : "Просмотр фото и стикеров: включён (/babble, упоминания и ответы боту).\nРежим memory proactive также может ставить реакции на новые фото и стикеры без команды.";
  const clip = !vision ? "Просмотр видео: выключен вместе с общим просмотром медиа."
    : !video ? "Просмотр видео: выключен."
      : !babbleVideoModel(env) ? "Просмотр видео: выключен в настройках Worker (BABBLE_VIDEO_MODEL)."
        : mode !== "ai" ? "Просмотр видео: на паузе (нужен режим ai)."
          : !env.AI ? "Просмотр видео: недоступен: у этого Worker нет привязки AI."
            : "Просмотр видео: включён (Clef-Omni, до 8 МБ и 60 секунд, до 12 разборов в день на чат).";
  return `${photo}\n${clip}`;
}

function status(ctx: Context, env: Env, { mode, memory, vision, video, pollMinutes, style, expiredStyle }: BabbleSettings & {
  memory: MemoryMode; pollMinutes: number; style: readonly StylePreference[]; expiredStyle?: ExpiredPreferences;
}): string {
  const lines = [`Режим болтовни в этом чате: ${mode}.`];
  if (mode === "ai") {
    const model = babbleAiModel(env.BABBLE_AI_MODEL);
    if (!model) lines.push("ИИ выключен в настройках Worker (BABBLE_AI_MODEL).");
    else if (!env.AI) lines.push("ИИ недоступен: у этого Worker нет привязки AI.");
    else {
      lines.push(`Модель чата: ${model}${model === DEFAULT_BABBLE_AI_MODEL
        ? `. Пока в дневном лимите остаётся не менее ${PREMIUM_AI_MIN_NEURONS} из ${FREE_DAILY_NEURONS} нейронов, отвечает ${PREMIUM_BABBLE_AI_MODEL}`
        : ""}.`);
      lines.push(`Модель зрения: ${babbleVisionModel(env) ?? "выключена"}.`);
    }
    if (ctx.msg?.has_protected_content) lines.push("Защищённый текст не передаётся в ИИ.");
    if (ctx.msg?.sender_chat) lines.push("Для ИИ отправьте /babble от своего имени, а не от имени группы или канала.");
  }
  if (mode === "ai") lines.push(visionStatus(env, { mode, vision, video }));
  if (memory !== "off" || mode === "ai") {
    lines.push(`Память ИИ: ${memory}${mode !== "ai" ? " (на паузе)" : ""}.`);
    if (memory !== "off") {
      const reader = babbleReaderModel(env.BABBLE_READER_MODEL);
      lines.push(reader ? `Читатель чата: ${reader}.\nИнтервал читателя: ${pollMinutes} мин. (при новых сообщениях).` : "Читатель чата выключен в настройках Worker.");
      if (mode === "ai") {
        lines.push(`Выученный стиль: ${babbleStyleText(style) || "пока нет общих предпочтений."}`);
        if (expiredStyle) lines.push(`Истёкшие предпочтения группы: ${expiredStyle.count}. Текст не хранится.`);
        lines.push("Бабл запоминает короткие сведения, которые участники сообщают о себе. /babble profile off — удалить свой профиль и отключить его сбор.");
      }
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
  description: "Болтовня: status / ai / off / memory / vision / video / filters / rules",
  adminOnly: true,

  handler: async (ctx, env) => {
    const chat = ctx.chat;
    if (chat?.type !== "group" && chat?.type !== "supergroup") return;
    const [rawCommand, rawOption, ...args] = ctx.match.trim().split(/\s+/u);
    const command = rawCommand.toLowerCase();
    const option = rawOption?.toLowerCase();
    const activity = env.CHAT_ACTIVITY.getByName(String(chat.id));
    if (command === "rules") {
      const action = option === "on" || option === "off" || option === "clear" ? option : undefined;
      const { enabled, entries, expiredPreferences } = await activity.babbleRememberSettings(action, ctx.msg?.message_id);
      await ctx.reply([
        `Память по просьбе: ${enabled ? "включена" : "выключена"}.`,
        ...entries.map(({ key, kind, text }) => `• ${key} (${kind === "style" ? "стиль на 24 ч." : "факт"}): ${text}`),
        entries.length ? "" : "Нет сохранённых записей.",
        expiredPreferences ? `Истёкшие пожелания к стилю: ${expiredPreferences.count}. Последнее: ${utcTime(expiredPreferences.last_expired_at)}. Текст не хранится.` : "",
        "Пример: Бабл, запомни: заканчивай каждый ответ словом «увы».",
        "/babblesettings rules on|off|clear",
      ].filter(Boolean).join("\n"));
    } else if (command === "filters") {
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
        const match = text && findMatchingFilter(filters, text);
        lines.push(!text ? "Укажите текст для проверки." : match ? `Совпадение: «${match.keyword}». ИИ не вызывался.`
          : "Нет совпадения. Фильтры ищут подстроки без учёта регистра.");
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
      await ctx.reply(`${visionStatus(env, current)}\n/babblesettings vision on|off\nОтправьте фото, файл JPEG/PNG/WebP, стикер или видео в ответ боту. Можно упомянуть бота в подписи или задать вопрос о вложении через /babble.\nОтветьте /babble react на сообщение, чтобы бот поставил реакцию вместо текста.`);
    } else if (command === "video") {
      const enabled = option === "on" ? true : option === "off" ? false : undefined;
      const current = await activity.babbleVideoSettings(enabled);
      await ctx.reply(`${visionStatus(env, current)}\n/babblesettings video on|off\nБот смотрит до 60 секунд видео (MP4/WebM) и учитывает звук. Большие ролики и видео в документах не разбираются; при наличии превью бот учтёт хотя бы один кадр.`);
    } else if (command === "memory") {
      const action = option === "on" || option === "proactive" || option === "off" || option === "clear" ? option : undefined;
      const settings = await activity.babbleMemorySettings(chat.id, action);
      const current = status(ctx, env, settings);
      if ((action === "on" || action === "proactive") && settings.mode !== "ai") {
        await ctx.reply("Сначала выберите /babblesettings ai.");
      } else if (action === "clear") await ctx.reply(`История, заметки, профили, фильтры и выученный стиль удалены.\n${current}`);
      else await ctx.reply(`${current}\n\n${MEMORY_USAGE}`);
    } else if (command === "ai" || command === "off") {
      await ctx.reply(status(ctx, env, await activity.babbleSettings(command)));
    } else {
      const current = status(ctx, env, await activity.babbleSettings());
      await ctx.reply(`${current}\n\n${USAGE}`);
    }
  },
};
