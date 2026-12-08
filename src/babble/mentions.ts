import { Api } from "grammy";
import type { Message, MessageEntity } from "grammy/types";
import type { Env } from "../types";
import type { MemberIdentity } from "./thread";

const MAX_REFERENCES = 8;
const MAX_MENTIONS = 2;
const HANDLE = /(?<![\p{L}\p{N}_])@[a-zA-Z0-9_]{2,32}(?![\p{L}\p{N}_])/gu;
const WORD_START = /^[\p{L}\p{N}_]/u;
const WORD_END = /[\p{L}\p{N}_]$/u;
export const isUserId = (id: unknown): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0;

export type MentionReferences = { handles: string[]; userIds: number[] };
type ReplyMention = { target: MemberIdentity; offset: number; length: number };
export type AiReply = { text: string; mentions?: ReplyMention[] };

export function mentionReferences(message: Message, request: string): MentionReferences {
  const handles = [...new Set(Array.from(request.matchAll(HANDLE), ([handle]) => handle.slice(1).toLowerCase()))].slice(0, MAX_REFERENCES);
  const userIds = new Set<number>();
  const raw = message.text ?? message.caption;
  const entities = message.text === undefined ? message.caption_entities : message.entities;
  for (const entity of entities ?? []) {
    if (userIds.size >= MAX_REFERENCES) break;
    if (entity.type !== "text_mention" || entity.user.is_bot || !isUserId(entity.user.id) || entity.length <= 0) continue;
    const label = raw?.slice(entity.offset, entity.offset + entity.length);
    if (label && request.includes(label)) userIds.add(entity.user.id);
  }
  return { handles, userIds: [...userIds] };
}

export const MENTION_REPLY_TOOL = {
  type: "function",
  function: {
    name: "reply_with_mentions",
    description: "Send your final answer with Telegram tags for specific participants. This ends the turn. Do not print the IDs in the answer.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "Exact visible reply, in plain text" },
        mentions: { type: "array", minItems: 1, maxItems: MAX_MENTIONS, items: {
          type: "object",
          properties: {
            user_id: { type: "integer", description: "Known Telegram user ID (not message ID)" },
            label: { type: "string", description: "Exact display name or @username as it appears once in text" },
          },
          required: ["user_id", "label"], additionalProperties: false,
        } },
      },
      required: ["text", "mentions"], additionalProperties: false,
    },
  },
};

function overlaps(a: { offset: number; length: number }, b: { offset: number; length: number }) {
  return a.offset < b.offset + b.length && b.offset < a.offset + a.length;
}

export function parseMentionReply(raw: string, targets: ReadonlyMap<number, MemberIdentity>, visibleText?: string): AiReply | undefined {
  try {
    const value = JSON.parse(raw) as { text?: unknown; mentions?: unknown } | null;
    if (typeof value?.text !== "string") return;
    const text = visibleText ?? value.text;
    const mentions: ReplyMention[] = [];
    for (const entry of Array.isArray(value.mentions) ? value.mentions.slice(0, MAX_MENTIONS) : []) {
      const label = entry?.label;
      if (!isUserId(entry?.user_id) || typeof label !== "string" || !label || label.length > 128 || label !== label.trim()) continue;
      const target = targets.get(entry.user_id);
      if (!target || mentions.some((m) => m.target.user_id === target.user_id)) continue;
      const offset = text.indexOf(label);
      const length = label.length;
      if (offset < 0 || text.indexOf(label, offset + 1) >= 0) continue;
      const handle = /^@[a-zA-Z0-9_]{1,32}$/u.test(label);
      if (handle ? label.slice(1).toLowerCase() !== target.username?.toLowerCase()
        : label.includes("@") || text[offset - 1] === "@" || (label !== target.name && !target.name.startsWith(`${label} `))) continue;
      if (WORD_END.test(text.slice(0, offset)) || WORD_START.test(text.slice(offset + length))) continue;
      const mention = { target, offset, length };
      if (!mentions.some((other) => overlaps(other, mention))) mentions.push(mention);
    }
    return { text, mentions };
  } catch {
    return;
  }
}

async function verifyMention(api: Api, chatId: number, { target, offset, length }: ReplyMention) {
  try {
    const { user, ...member } = await api.getChatMember(chatId, target.user_id);
    const inChat = member.status === "member" || (member.status === "restricted" && member.is_member) ||
      ((member.status === "creator" || member.status === "administrator") && !member.is_anonymous);
    if (!inChat || user.id !== target.user_id || user.is_bot) return;
    // The request may have selected this ID by its handle, even if the answer uses a name.
    if (target.username && target.username.toLowerCase() !== user.username?.toLowerCase()) return;
    return { type: "text_mention", offset, length, user } satisfies MessageEntity;
  } catch {
    // getChatMember isn't guaranteed for other users unless the bot is an admin.
    return;
  }
}

export async function babbleReplyEntities(env: Env, chatId: number, { text, mentions }: AiReply): Promise<MessageEntity[] | undefined> {
  const entities: MessageEntity[] = [];
  if (mentions?.length) {
    const api = new Api(env.BOT_TOKEN, { apiRoot: env.TELEGRAM_API_ROOT, timeoutSeconds: 2 });
    const verified = await Promise.all(mentions.map((mention) => verifyMention(api, chatId, mention)));
    for (const entity of verified) if (entity) entities.push(entity);
  }
  // Telegram auto-links bare @handles. Keep unverified ones as text, without changing the reply string.
  for (const match of text.matchAll(HANDLE)) {
    const code = { type: "code", offset: match.index, length: match[0].length } as const;
    if (!entities.some((entity) => overlaps(entity, code))) entities.push(code);
  }
  return entities.length ? entities.sort((a, b) => a.offset - b.offset) : undefined;
}
