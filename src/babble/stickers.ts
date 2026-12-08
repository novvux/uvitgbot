import { Api } from "grammy";
import type { Sticker } from "grammy/types";
import type { Env } from "../types";
import { babbleAiFailure, describeBabbleSticker } from "./ai";
import { BabbleVisionError, loadBabbleImage } from "./vision";

const STICKER_CACHE_LIMIT = 256;
const STICKER_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

type StickerResult = { description: string } | { visionError: BabbleVisionError["reason"] }
  | { aiError: ReturnType<typeof babbleAiFailure> } | undefined;

/** One bounded cache per chat. Store descriptions, not previews or Telegram download IDs. */
export class StickerCache {
  private storage: DurableObjectStorage;
  private pending = new Map<string, Promise<StickerResult>>();
  private generation = 0;

  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS babble_sticker_cache (
        cache_key TEXT PRIMARY KEY, description TEXT NOT NULL, expires_at INTEGER NOT NULL
      ) WITHOUT ROWID
    `);
  }

  clear(): void {
    this.generation++;
    this.pending.clear();
    this.storage.sql.exec("DELETE FROM babble_sticker_cache");
  }

  async describe(env: Env, ai: Ai, model: string, sticker: Sticker, deadline: number, enabled: () => boolean): Promise<StickerResult> {
    if (!enabled()) return;
    const id = sticker.file_unique_id;
    if (!id || id.length > 128) return this.infer(env, ai, model, sticker, deadline, enabled);
    const key = `v1:${model}:${id}`;
    const saved = this.storage.sql.exec<{ description: string }>(
      "SELECT description FROM babble_sticker_cache WHERE cache_key = ? AND expires_at > ?", key, Date.now(),
    ).toArray()[0];
    if (saved) return saved;
    const running = this.pending.get(key);
    if (running) return running;

    const generation = this.generation;
    const current = () => generation === this.generation && enabled();
    // Concurrent requests to the same chat can share this vision inference.
    const result = this.infer(env, ai, model, sticker, deadline, current).then((value) => {
      if (!current()) return;
      if (value && "description" in value) this.save(key, value.description);
      return value;
    });
    this.pending.set(key, result);
    try {
      return await result;
    } finally {
      if (this.pending.get(key) === result) this.pending.delete(key);
    }
  }

  private async infer(env: Env, ai: Ai, model: string, sticker: Sticker, deadline: number, enabled: () => boolean): Promise<StickerResult> {
    try {
      const api = new Api(env.BOT_TOKEN, { apiRoot: env.TELEGRAM_API_ROOT, timeoutSeconds: 5 });
      const url = await loadBabbleImage(api, env, { kind: "sticker", sticker });
      if (!enabled()) return;
      const description = await describeBabbleSticker(ai, model, url, deadline);
      return enabled() ? { description } : undefined;
    } catch (error) {
      // Custom Error fields do not survive Durable Object RPC; return only safe failure metadata.
      return error instanceof BabbleVisionError ? { visionError: error.reason } : { aiError: babbleAiFailure(error) };
    }
  }

  private save(key: string, description: string): void {
    const now = Date.now();
    const { sql } = this.storage;
    this.storage.transactionSync(() => {
      sql.exec("DELETE FROM babble_sticker_cache WHERE expires_at <= ?", now);
      sql.exec("INSERT OR REPLACE INTO babble_sticker_cache VALUES (?, ?, ?)", key, description, now + STICKER_CACHE_TTL_MS);
      sql.exec(`DELETE FROM babble_sticker_cache WHERE cache_key IN (
        SELECT cache_key FROM babble_sticker_cache ORDER BY expires_at DESC, cache_key LIMIT -1 OFFSET ?
      )`, STICKER_CACHE_LIMIT);
    });
  }
}
