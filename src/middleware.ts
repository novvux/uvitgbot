import type { MiddlewareFn } from "grammy";
import type { BotContext } from "./commands/types";

/**
 * Gate a command to chat administrators (native Telegram admins, including
 * the group creator). Anonymous admins post as GroupAnonymousBot, so their
 * `from` is the bot itself with `status: "administrator"` — getChatMember
 * resolves that correctly.
 *
 * Non-admins get their command message silently deleted (when the bot has
 * delete rights); the bot stays quiet to avoid group noise.
 */
export const requireAdmin: MiddlewareFn<BotContext> = async (ctx, next) => {
  if (!ctx.chat || !ctx.from || ctx.chat.type === "private") return;

  try {
    const member = await ctx.getChatMember(ctx.from.id);
    if (member.status === "creator" || member.status === "administrator") {
      return next();
    }
    await ctx.deleteMessage();
  } catch {
    // Missing delete rights or API failure — ignore, stay silent.
  }
};
