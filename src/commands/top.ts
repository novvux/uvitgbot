import { GrammyError, InlineKeyboard } from "grammy";
import type { Context } from "grammy";
import { DEFAULT_TOP, TOP_MAX_PAGE, TOP_MINIMUMS, TOP_PAGE_SIZE, TOP_SORTS, TOP_WINDOWS } from "../activity-view";
import type { TopOptions } from "../activity-view";
import type { Env } from "../types";
import type { Command } from "./types";

const TOP_LIFETIME_MINUTES = 30;
const START_HINT = "Run /top in a group to show the leaderboard there, or /top private to get it here.";
export const TOP_CALLBACK_PREFIX = "top:";

function minute(): number {
  return Math.floor(Date.now() / 60_000);
}

// Bind buttons to both the requester and the destination chat, not just the group being ranked.
async function sign(scope: string, userId: number, chatId: number, secret: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  // The DM chat ID is already the user ID; keep existing private buttons working until they expire.
  const audience = chatId === userId ? `${userId}` : `${userId}:${chatId}`;
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(`${scope}:${audience}`));
  return btoa(String.fromCharCode(...new Uint8Array(signature, 0, 12))).replace(/\+/g, "-").replace(/\//g, "_");
}

function equalSignature(a: string, b: string): boolean {
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function readCallback(data: string, userId: number, chatId: number, secret: string) {
  const match = /^(top:([0-9a-z]{1,11}):([0-9a-z]{1,8})):([\w-]{16}):([0-3])([0-4])([0-3])([01])([0-9a-z]{1,3})$/u.exec(data);
  if (!match) return;
  const [, scope, group, expires, signature, window, sort, minimum, mine, page] = match;
  const groupId = -parseInt(group, 36);
  const options: TopOptions = { window: +window, sort: +sort, minimum: +minimum, mine: mine === "1", page: parseInt(page, 36) };
  if (!Number.isSafeInteger(groupId) || groupId >= 0 || parseInt(expires, 36) <= minute() || options.page > TOP_MAX_PAGE) return;
  if (chatId !== userId && chatId !== groupId) return;
  if (!equalSignature(signature, await sign(scope, userId, chatId, secret))) return;
  return { groupId, options, prefix: `${scope}:${signature}:` };
}

function plain(value: string): string {
  return value.replace(/^@/u, "").replace(/@/gu, "＠").replace(/\s+/gu, " ").trim().slice(0, 120);
}

async function dashboard(
  env: Env, userId: number, groupId: number, header: string, prefix: string, options: TopOptions, isPrivate: boolean,
) {
  const rows = await env.CHAT_ACTIVITY.getByName(String(groupId)).top(options, userId);
  const page = options.page;
  const window = TOP_WINDOWS[options.window];
  const min = TOP_MINIMUMS[options.minimum];
  const sort = TOP_SORTS[options.sort];
  const lines = rows.slice(0, TOP_PAGE_SIZE).map(({ name, message_count: count }, i) =>
    `${page * TOP_PAGE_SIZE + i + 1}. ${plain(name) || "unknown"} — ${count} ${count === 1 ? "message" : "messages"}`,
  );
  const audience = options.mine ? (isPrivate ? "Only you" : "Requester only") : "Everyone";
  const text = [header, `${window.label} · ${sort} · Min ${min} · ${audience}`,
    `Page ${page + 1}`, "", ...(lines.length ? lines : ["No matching users."])].join("\n");

  const data = (patch: Partial<TopOptions>) => {
    const next = { ...options, ...patch };
    return `${prefix}${next.window}${next.sort}${next.minimum}${+next.mine}${next.page.toString(36)}`;
  };
  const reply_markup = new InlineKeyboard();
  TOP_WINDOWS.forEach(({ button }, i) => reply_markup.text(`${i === options.window ? "✓ " : ""}${button}`, data({ window: i, page: 0 })));
  reply_markup.row().text(`Sort: ${sort} ↻`, data({ sort: (options.sort + 1) % TOP_SORTS.length, page: 0 }));
  reply_markup.row()
    .text(`Min: ${min} ↻`, data({ minimum: (options.minimum + 1) % TOP_MINIMUMS.length, page: 0 }))
    .text(options.mine ? "Show everyone" : "Only me", data({ mine: !options.mine, page: 0 }));
  reply_markup.row();
  if (page > 0) reply_markup.text("‹ Back", data({ page: page - 1 }));
  reply_markup.text("Refresh", data({}));
  if (rows.length > TOP_PAGE_SIZE && page < TOP_MAX_PAGE) reply_markup.text("Next ›", data({ page: page + 1 }));
  return { text, reply_markup, link_preview_options: { is_disabled: true } };
}

export const topCommand: Command = {
  name: "top",
  description: "Show the activity leaderboard here, or /top private for a DM",
  adminOnly: false,

  handler: async (ctx, env) => {
    const chat = ctx.chat;
    const user = ctx.from;
    if (chat?.type === "private") {
      await ctx.reply(START_HINT);
      return;
    }
    if ((chat?.type !== "group" && chat?.type !== "supergroup") || !user || user.is_bot || ctx.msg?.sender_chat) return;

    const mode = ctx.match.trim().toLowerCase();
    if (mode !== "" && mode !== "private") {
      await ctx.reply("Use /top to show the leaderboard here, or /top private for a DM.", { disable_notification: true });
      return;
    }
    const isPrivate = mode === "private";
    const destination = isPrivate ? user.id : chat.id;
    const scope = `${TOP_CALLBACK_PREFIX}${(-chat.id).toString(36)}:${(minute() + TOP_LIFETIME_MINUTES).toString(36)}`;
    const prefix = `${scope}:${await sign(scope, user.id, destination, env.WEBHOOK_SECRET)}:`;
    const header = `Activity · ${plain(chat.title)}`;
    const { text, ...options } = await dashboard(env, user.id, chat.id, header, prefix, DEFAULT_TOP, isPrivate);
    if (!isPrivate) {
      await ctx.reply(text, { ...options, disable_notification: true });
      return;
    }
    try {
      await ctx.api.sendMessage(destination, text, { ...options, protect_content: true });
    } catch (err) {
      // There is deliberately no group fallback when Telegram cannot open a private chat.
      if (err instanceof GrammyError && (err.error_code === 403 ||
        (err.error_code === 400 && /chat not found/i.test(err.description)))) return;
      throw err;
    }
  },
};

export const startCommand: Command = {
  name: "start",
  description: "Start the bot for private rankings",
  adminOnly: false,
  handler: async (ctx) => {
    if (ctx.chat?.type === "private") await ctx.reply(START_HINT);
  },
};

export async function handleTopCallback(ctx: Context, env: Env): Promise<void> {
  const query = ctx.callbackQuery;
  const message = query?.message;
  if (!query?.data || !message || !("text" in message) || !message.text || message.from?.id !== ctx.me.id) {
    await ctx.answerCallbackQuery({ text: "Open a leaderboard with /top in the group." });
    return;
  }
  const chat = message.chat;
  const isPrivate = chat.type === "private";
  if (isPrivate ? chat.id !== query.from.id : chat.type !== "group" && chat.type !== "supergroup") {
    await ctx.answerCallbackQuery({ text: "Open a leaderboard with /top in the group." });
    return;
  }
  const view = await readCallback(query.data, query.from.id, chat.id, env.WEBHOOK_SECRET);
  if (!view) {
    await ctx.answerCallbackQuery({ text: "Only the requester can use these buttons. Run /top for a fresh leaderboard." });
    return;
  }
  // Stop the spinner without making a late or rejected acknowledgement block the edit.
  const acknowledgement = ctx.answerCallbackQuery().catch((err: unknown) => {
    console.warn("Could not acknowledge leaderboard click:", err instanceof GrammyError ? err.description : "Telegram API request failed");
  });
  try {
    const header = message.text.split("\n", 1)[0];
    const { text, ...options } = await dashboard(env, query.from.id, view.groupId, header, view.prefix, view.options, isPrivate);
    await ctx.api.editMessageText(chat.id, message.message_id, text, options);
  } catch (err) {
    if (err instanceof GrammyError && err.error_code === 400 && /message is not modified/i.test(err.description)) return;
    throw err;
  } finally {
    await acknowledgement;
  }
}
