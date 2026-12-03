import type { User } from "grammy/types";

export interface TargetUser {
  id: number;
  /** Display name used in replies. */
  name: string;
}

/** HTML link pointing at a user's account. */
export function mention(user: TargetUser): string {
  return `<a href="tg://user?id=${user.id}">${escapeHtml(user.name)}</a>`;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Best-effort display name for a Telegram user. */
export function userName(user: User): string {
  return user.username
    ? `@${user.username}`
    : [user.first_name, user.last_name].filter(Boolean).join(" ") || "unknown";
}
