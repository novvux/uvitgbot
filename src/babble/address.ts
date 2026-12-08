import type { Message } from "grammy/types";

export const BABBLE_NAME = "Бабл";
export type BabbleAddress = "command" | "name" | "mention" | "reply" | "follow_up" | "private";
export type BabbleAddressContext = { kind: BabbleAddress; follows?: number };
export const FOLLOW_UP_MAX_AGE_MS = 2 * 60_000;
// Plain text has no Telegram mention entity. Require the punctuation of a direct address,
// not just the name appearing somewhere in a sentence.
const VOCATIVE = new RegExp(`^\\s*${BABBLE_NAME}(?=\\s*(?:[,:!?]|[.…]*$))|,\\s*${BABBLE_NAME}(?=\\s*[.!?…]*$)`, "iu");
const IGNORED_ENTITIES = new Set(["code", "pre", "blockquote", "expandable_blockquote", "spoiler", "url", "text_link", "text_mention"]);
const CONVERSATION_LEAD = String.raw`(?:(?:а|и|ну|но|and|but|so)[,]?\s+)?`;
const DIRECT_WORD = String.raw`(?:ты|вы|тебя|тебе|твой|твоя|твоё|твои|ваш|ваша|ваше|ваши|you|your)`;
const FOLLOW_UP = new RegExp(String.raw`^${CONVERSATION_LEAD}(?:(?:что|как|почему|зачем|где|когда|what(?:\s+do)?|how(?:\s+did)?|why(?:\s+did)?)\s+${DIRECT_WORD}|${DIRECT_WORD}|можешь|можете|уточни|поясни|продолжи|can you|could you|would you)(?![\p{L}\p{N}_])`, "iu");
const SHORT_QUESTION = new RegExp(String.raw`^${CONVERSATION_LEAD}(?:почему(?: так)?|как|зачем|что дальше|что теперь|что|why|how|what next)\s*\?+[!?\s]*$`, "iu");

export function callsBabbleByName(message: Message): boolean {
  if (message.forward_origin || message.via_bot || message.has_protected_content) return false;
  const text = message.text ?? message.caption;
  const match = text && VOCATIVE.exec(text.trimEnd());
  if (!match) return false;
  const end = match.index + match[0].length;
  const entities = message.text === undefined ? message.caption_entities : message.entities;
  return !entities?.some(({ type, offset, length }) =>
    IGNORED_ENTITIES.has(type) && offset < end && offset + length > end - BABBLE_NAME.length);
}

/** Only screen plausible follow-ups; the chat object must verify who was in the conversation. */
export function looksLikeBabbleFollowUp(message: Message): boolean {
  if (!message.text || message.text.length > 280 || message.reply_to_message || message.external_reply ||
      message.forward_origin || message.via_bot || message.has_protected_content ||
      message.entities?.some(({ type }) => IGNORED_ENTITIES.has(type) || type === "mention" || type === "bot_command")) return false;
  const text = message.text.trim().replace(/\s+/gu, " ");
  return FOLLOW_UP.test(text) || SHORT_QUESTION.test(text);
}

