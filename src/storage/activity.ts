import { DurableObject } from "cloudflare:workers";
import { TOP_HISTORY_DAYS, TOP_MINIMUMS, TOP_PAGE_SIZE, TOP_WINDOWS, utcDay } from "../activity-view";
import type { TopOptions } from "../activity-view";
import { BABBLE_RECENT_REPLIES, chooseBabble, emptyBabbleModel, trainBabble } from "../babble";
import type { BabbleMemory, BabbleModel } from "../babble";

// Telegram keeps pending updates for at most 24 hours. Keep extra margin for retries.
const DEDUP_WINDOW = 48 * 60 * 60 * 1000;
const PRUNE_INTERVAL = 60 * 60 * 1000;
const BABBLE_KEY = "babble:v1";
const BABBLE_RECENT_KEY = "babble:recent:v1";
const BABBLE_LEARNED_CHANCE = 0.5;

const LEADER_ORDERS = [
  "message_count DESC, user_id ASC",
  "message_count ASC, user_id ASC",
  "last_message_id DESC, user_id ASC",
  "ltrim(name, '@') COLLATE NOCASE ASC, user_id ASC",
  "ltrim(name, '@') COLLATE NOCASE DESC, user_id ASC",
];

type Leader = { name: string; message_count: number };

/** One SQLite-backed counter per Telegram group. */
export class ChatActivity extends DurableObject<unknown> {
  private nextPrune = 0;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS activity (
        user_id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        message_count INTEGER NOT NULL,
        last_message_id INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS activity_rank ON activity (message_count DESC, user_id);
      CREATE TABLE IF NOT EXISTS seen_messages (
        message_id INTEGER PRIMARY KEY,
        received_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS seen_by_time ON seen_messages (received_at);
      CREATE TABLE IF NOT EXISTS activity_daily (
        day INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        message_count INTEGER NOT NULL,
        PRIMARY KEY (day, user_id)
      );
    `);
  }

  /** Returns whether this is the first delivery of the message. */
  record(messageId: number, userId: number, name: string, sentAt: number, words?: string[]): boolean {
    const { storage } = this.ctx;
    const now = Date.now();
    const today = utcDay(now / 1000);
    const firstDay = today - TOP_HISTORY_DAYS + 1;

    // Avoid scheduled requests: trim retry IDs only while the group is active.
    if (now >= this.nextPrune) {
      storage.sql.exec("DELETE FROM seen_messages WHERE received_at < ?", now - DEDUP_WINDOW);
      storage.sql.exec("DELETE FROM activity_daily WHERE day < ?", firstDay);
      this.nextPrune = now + PRUNE_INTERVAL;
    }

    return storage.transactionSync(() => {
      const added = storage.sql.exec(
        "INSERT OR IGNORE INTO seen_messages VALUES (?, ?)", messageId, now,
      ).rowsWritten;
      if (!added) return false;

      storage.sql.exec(`
        INSERT INTO activity (user_id, name, message_count, last_message_id) VALUES (?, ?, 1, ?)
        ON CONFLICT (user_id) DO UPDATE SET
          message_count = activity.message_count + 1,
          name = CASE WHEN excluded.last_message_id > activity.last_message_id
            THEN excluded.name ELSE activity.name END,
          last_message_id = MAX(activity.last_message_id, excluded.last_message_id)
      `, userId, name, messageId);

      const day = utcDay(sentAt);
      if (day >= firstDay && day <= today) {
        storage.sql.exec(`
          INSERT INTO activity_daily (day, user_id, message_count) VALUES (?, ?, 1)
          ON CONFLICT (day, user_id) DO UPDATE SET message_count = activity_daily.message_count + 1
        `, day, userId);
      }

      // One model write per sampled message, not one SQLite row per transition.
      // Use the activity dedup transaction so retried messages don't train twice.
      if (words) {
        const model = storage.kv.get<BabbleModel>(BABBLE_KEY);
        if (model) {
          trainBabble(model, words);
          storage.kv.put(BABBLE_KEY, model);
        }
      }
      return true;
    });
  }

  setBabbleLearning(enabled: boolean): void {
    const { kv } = this.ctx.storage;
    if (!enabled) kv.delete(BABBLE_KEY);
    else if (!kv.get(BABBLE_KEY)) kv.put(BABBLE_KEY, emptyBabbleModel());
  }

  babble(question = ""): string {
    const { kv } = this.ctx.storage;
    const tryModel = question !== "" || Math.random() < BABBLE_LEARNED_CHANCE;
    const model = tryModel ? kv.get<BabbleModel>(BABBLE_KEY) : undefined;
    const recent = kv.get<BabbleMemory[]>(BABBLE_RECENT_KEY) ?? [];
    const { text, memory } = chooseBabble(recent, model, Math.random, question);
    kv.put(BABBLE_RECENT_KEY, [...recent, memory].slice(-BABBLE_RECENT_REPLIES));
    return text;
  }

  top(options: TopOptions, requester: number): Leader[] {
    const days = TOP_WINDOWS[options.window].days;
    const today = utcDay();
    const source = days === 0 ? "activity" : `(
      SELECT a.user_id, a.name, a.last_message_id, SUM(d.message_count) AS message_count
      FROM activity_daily AS d JOIN activity AS a ON a.user_id = d.user_id
      WHERE d.day BETWEEN ? AND ?
      GROUP BY a.user_id
    )`;
    const scope = options.mine ? "AND user_id = ?" : "";
    return this.ctx.storage.sql.exec<Leader>(`
      SELECT name, message_count FROM ${source}
      WHERE message_count >= ? ${scope}
      ORDER BY ${LEADER_ORDERS[options.sort]}
      LIMIT ? OFFSET ?
    `, ...(days === 0 ? [] : [today - days + 1, today]), TOP_MINIMUMS[options.minimum],
    ...(options.mine ? [requester] : []), TOP_PAGE_SIZE + 1, options.page * TOP_PAGE_SIZE).toArray();
  }
}
