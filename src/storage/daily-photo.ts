import { DurableObject } from "cloudflare:workers";
import { Api, GrammyError, InputFile } from "grammy";
import { randomPhoto } from "../nextcloud";
import type { Env } from "../types";

/** One SQLite-backed posting ledger per destination chat, keyed by scheduled UTC slot. */
export class DailyPhoto extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // The `day` column name stays for compatibility with existing Durable Objects;
    // it stores the scheduled UTC minute (e.g. "2026-12-26T09:00").
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS attempts (day TEXT PRIMARY KEY)");
  }

  async post(slot: string): Promise<void> {
    const { DAILY_PHOTO_CHAT_ID: chatId, NEXTCLOUD_SHARE_URL: share, BOT_TOKEN, TELEGRAM_API_ROOT } = this.env;
    if (!chatId || !share) return;

    const { storage } = this.ctx;
    if (storage.sql.exec("SELECT 1 FROM attempts WHERE day = ?", slot).toArray().length) return;

    const photo = await randomPhoto(share);
    if (!photo) {
      console.warn("Daily photo: no eligible JPEG or PNG in the Nextcloud share");
      return;
    }

    // Claim atomically after downloading, but commit before contacting Telegram.
    // Retain the claim even on timeout: Telegram may already have posted it.
    const claim = storage.sql.exec("INSERT OR IGNORE INTO attempts (day) VALUES (?)", slot);
    if (!claim.rowsWritten) return;
    await storage.sync();

    const api = new Api(BOT_TOKEN, {
      apiRoot: TELEGRAM_API_ROOT,
      baseFetchConfig: { redirect: "manual" },
      timeoutSeconds: 60,
    });
    try {
      await api.sendPhoto(chatId, new InputFile(photo.bytes, photo.filename));
    } catch (err) {
      if (err instanceof GrammyError) {
        throw new Error(`Daily photo: Telegram rejected sendPhoto (${err.error_code}): ${err.description}`);
      }
      throw new Error("Daily photo: could not confirm Telegram delivery; not retrying this date");
    }
  }
}
