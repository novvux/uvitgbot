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
  /** Hosted inference, optional in offline development. */
  AI?: Ai;
  /** Empty or "off" disables inference globally. Otherwise override the chat model ID. */
  BABBLE_AI_MODEL?: string;
  /** Image/sticker/video-thumbnail model. Empty defaults to Gemma; "off" disables media vision. */
  BABBLE_VISION_MODEL?: string;
  /** Model that reads chat batches. Empty or "off" disables background reading. */
  BABBLE_READER_MODEL?: string;
  /** Set to "off" to disable Clef-Omni video analysis without disabling chat inference. */
  BABBLE_VIDEO_MODEL?: string;
  /** KV namespace storing warnings, keyed per chat + user. */
  MODERATION: KVNamespace;
  /** SQLite-backed group activity and Babble state, keyed by Telegram chat ID. */
  CHAT_ACTIVITY: DurableObjectNamespace<ChatActivity>;
  /** Persistent daily posting ledger, one Durable Object per destination chat. */
  DAILY_PHOTO: DurableObjectNamespace<DailyPhoto>;
  DAILY_PHOTO_CHAT_ID?: string;
  /** Optional secret: the public Nextcloud folder link, including its share token. */
  NEXTCLOUD_SHARE_URL?: string;
  /** Optional override of the Bot API root (e.g. a local mock for testing). */
  TELEGRAM_API_ROOT?: string;
}
