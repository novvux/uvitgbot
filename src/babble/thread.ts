import type { Message, User } from "grammy/types";

export type MemberIdentity = { user_id: number; name: string; username: string | null };
export type Speaker = { author: string; author_id: number | null; author_username?: string | null };

export type MemoryInput = Speaker & {
  topic: number;
  text: string;
  reply_to_id: number | null;
  recipient_id?: number | null; // For assistant turns: the user we answered, not necessarily the quoted author.
  kind: "user" | "bot" | "prompt" | "other_bot";
};
export type HistoryMessage = MemoryInput & { message_id: number; sent_at?: number | null };
// null means Telegram indicated a reply, but its parent isn't safe to use.
export type ReplyAnchor = { id: number; inline?: HistoryMessage } | null;
export const REPLY_CHAIN_LIMIT = 12;
export const HISTORY_TEXT_LIMIT = 1000;
export const AUTHOR_NAME_LIMIT = 60;

// Keep messages usable as context without sending contact details or hidden links to a model.
const PRIVATE_ENTITY = new Set(["url", "text_link", "email", "phone_number", "code", "pre", "spoiler", "blockquote", "expandable_blockquote"]);
export const PRIVATE_TEXT = /https?:\/\/|tg:\/\/|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\d(?:[ ()-]*\d){8,}/iu;
export const scrub = (text: string) => text.replace(/[\s\x00-\x1f]+/gu, " ").trim();

export function topicOf(message: Message): number {
  return message.is_topic_message ? message.message_thread_id ?? 0 : 0;
}

export function memberIdentity(user: User): MemberIdentity {
  return {
    user_id: user.id,
    name: scrub(`${user.first_name} ${user.last_name ?? ""}`) || "Неизвестный автор",
    username: user.username && /^[a-zA-Z0-9_]{1,32}$/u.test(user.username) ? user.username : null,
  };
}

export function speakerOf(message: Message): Speaker {
  if (!message.from || message.sender_chat) return { author: "Неизвестный автор", author_id: null };
  const { name, user_id, username } = memberIdentity(message.from);
  return { author: name.slice(0, AUTHOR_NAME_LIMIT), author_id: user_id, author_username: username };
}

export function safeParent(message: Message): Message | undefined {
  const parent = message.reply_to_message;
  if (parent && !parent.has_protected_content && parent.chat.id === message.chat.id &&
      parent.message_id > 0 && parent.message_id !== message.message_id &&
      (!parent.is_topic_message || topicOf(parent) === topicOf(message))) return parent;
}

function parentId(message: Message): number | null {
  // Don't turn a reply with a redacted/unavailable parent into topic-wide context.
  return safeParent(message)?.message_id ?? (message.reply_to_message || message.external_reply ? 0 : null);
}

export function memoryInput(message: Message, prompt?: string): MemoryInput | undefined {
  if (message.has_protected_content || message.forward_origin || message.via_bot || message.sender_chat) return;
  const entities = message.text === undefined ? message.caption_entities : message.entities;
  if (entities?.some(({ type, offset }) => PRIVATE_ENTITY.has(type) || (type === "bot_command" && (prompt === undefined || offset !== 0)))) return;
  const raw = prompt ?? message.text ?? message.caption;
  if (!raw || PRIVATE_TEXT.test(raw)) return;
  const text = scrub(raw).slice(0, HISTORY_TEXT_LIMIT);
  if (text) return {
    topic: topicOf(message), ...speakerOf(message), text, reply_to_id: parentId(message),
    kind: prompt === undefined ? (message.from?.is_bot ? "bot" : "user") : "prompt",
  };
}

export function replyAnchor(message: Message, ownBotId: number): ReplyAnchor | undefined {
  const parent = safeParent(message);
  if (!parent) return message.reply_to_message || message.external_reply ? null : undefined;
  const inline = memoryInput(parent);
  if (inline?.kind === "bot" && parent.from?.id !== ownBotId) inline.kind = "other_bot";
  return { id: parent.message_id, inline: inline && { ...inline, topic: topicOf(message), message_id: parent.message_id } };
}

export function quotedTurn(message: Message, text: string, ownBotId: number): HistoryMessage {
  return {
    ...speakerOf(message), text, topic: topicOf(message), message_id: message.message_id, reply_to_id: parentId(message),
    kind: message.from?.id === ownBotId ? "bot" : message.from?.is_bot ? "other_bot" : "user",
  };
}

export function assistantTurn(topic: number, replyTo: number, answer: string, recipientId: number | null): MemoryInput | undefined {
  const text = scrub(answer).slice(0, HISTORY_TEXT_LIMIT);
  if (text && !PRIVATE_TEXT.test(text)) return { topic, author: "Бот", author_id: null, text, reply_to_id: replyTo, recipient_id: recipientId, kind: "bot" };
}
