import type { Context } from "grammy";
import type { TargetUser } from "./user";
import { userName } from "./user";

/**
 * Resolve the target of a moderation command, in priority order:
 *   1. a replied-to message → its author
 *   2. a numeric user ID as the first argument
 * Telegram's Bot API doesn't resolve a group member by @username.
 */
export function resolveTarget(ctx: Context, args: string): TargetUser | null {
  const reply = ctx.msg?.reply_to_message;
  if (reply) {
    return reply.from && !reply.sender_chat
      ? { id: reply.from.id, name: userName(reply.from) }
      : null;
  }

  const [firstToken] = splitArgs(args);
  const id = Number(firstToken);
  if (/^\d+$/.test(firstToken) && Number.isSafeInteger(id) && id > 0) {
    return { id, name: `user ${id}` };
  }

  return null;
}

/**
 * Split command arguments into [first token, remainder].
 * Used to peel the target off before handing the rest to the handler.
 */
export function splitArgs(args: string): [string, string] {
  const trimmed = args.trim();
  const spaceIndex = trimmed.search(/\s/);
  if (spaceIndex === -1) return [trimmed, ""];
  return [
    trimmed.slice(0, spaceIndex),
    trimmed.slice(spaceIndex + 1).trim(),
  ];
}
