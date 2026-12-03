import type { KVNamespace } from "@cloudflare/workers-types";
import type { ChatActivity } from "./storage/activity";
import type { DailyPhoto } from "./storage/daily-photo";

/**
 * Bindings and secrets injected by Cloudflare Workers.
 *
 * Secrets (set with `npx wrangler secret put <NAME>`):
 *  - BOT_TOKEN: token from @BotFather
 *  - WEBHOOK_SECRET: random string passed to setWebhook, verified on every request
 *  - NEXTCLOUD_SHARE_URL: public folder link; optional, enables daily photos
 */
export interface Env {
  BOT_TOKEN: string;
  WEBHOOK_SECRET: string;
  /** KV namespace storing warnings, keyed per chat + user. */
  MODERATION: KVNamespace;
  /** SQLite-backed message counts and optional babble model, one Durable Object per group. */
  CHAT_ACTIVITY: DurableObjectNamespace<ChatActivity>;
  /** Persistent daily posting ledger, one Durable Object per destination chat. */
  DAILY_PHOTO: DurableObjectNamespace<DailyPhoto>;
  DAILY_PHOTO_CHAT_ID?: string;
  /** Optional secret: the public Nextcloud folder link, including its share token. */
  NEXTCLOUD_SHARE_URL?: string;
  /** Optional override of the Bot API root (e.g. a local mock for testing). */
  TELEGRAM_API_ROOT?: string;
}
