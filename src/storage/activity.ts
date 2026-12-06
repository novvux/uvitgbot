import { DurableObject } from "cloudflare:workers";
import { TOP_HISTORY_DAYS, TOP_MINIMUMS, TOP_PAGE_SIZE, TOP_WINDOWS, utcDay } from "../activity-view";
import type { TopOptions } from "../activity-view";
import { configureBabble, configureBabbleVision, generateGroupBabble, getBabbleMode, trainGroupBabble } from "../babble/storage";
import type { BabbleReply, BabbleSetting, BabbleSettings } from "../babble/storage";
import { ChatMemory } from "../babble/memory";
import type { FilterAction, FilterOutcome, FilterTrigger, KeywordAction } from "../babble/filters";
import type { HistoryQuery, MemoryAction, MemoryContext, MemoryMode } from "../babble/memory";
import type { HistoryMessage, MemoryInput, ReplyAnchor } from "../babble/thread";
import { babbleReaderModel, runMemoryAlarm } from "../babble/reader";
import { WEB_READ_BOT_LIMIT, WEB_READ_CHAT_LIMIT } from "../babble/web";
import type { Env } from "../types";

// Telegram keeps pending updates for at most 24 hours. Keep extra margin for retries.
const DEDUP_WINDOW = 48 * 60 * 60 * 1000;
const PRUNE_INTERVAL = 60 * 60 * 1000;

const LEADER_ORDERS = [
  "message_count DESC, user_id ASC",
  "message_count ASC, user_id ASC",
  "last_message_id DESC, user_id ASC",
  "ltrim(name, '@') COLLATE NOCASE ASC, user_id ASC",
  "ltrim(name, '@') COLLATE NOCASE DESC, user_id ASC",
];

type Leader = { name: string; message_count: number };
type BabbleStatus = BabbleSettings & { memory: MemoryMode; pollMinutes: number };

/** One SQLite-backed counter per Telegram group. */
export class ChatActivity extends DurableObject<Env> {
  private nextPrune = 0;
  #memory: ChatMemory;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#memory = new ChatMemory(ctx.storage);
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

  private prune(now: number, firstDay: number): void {
    // Avoid scheduled requests: trim retry IDs only while the chat is active.
    if (now < this.nextPrune) return;
    const { sql } = this.ctx.storage;
    sql.exec("DELETE FROM seen_messages WHERE received_at < ?", now - DEDUP_WINDOW);
    sql.exec("DELETE FROM activity_daily WHERE day < ?", firstDay);
    this.nextPrune = now + PRUNE_INTERVAL;
  }

  private readerAvailable(): boolean {
    return !!(this.env.AI && babbleReaderModel(this.env.BABBLE_READER_MODEL));
  }

  /** Returns whether this is the first delivery of the message. */
  async record(messageId: number, userId: number, name: string, sentAt: number, words?: string[], history?: MemoryInput, fullText?: string): Promise<{ added: boolean; filter?: FilterTrigger }> {
    const { storage } = this.ctx;
    const now = Date.now();
    const today = utcDay(now / 1000);
    const firstDay = today - TOP_HISTORY_DAYS + 1;

    this.prune(now, firstDay);

    let saved = false;
    const added = storage.transactionSync(() => {
      const firstDelivery = storage.sql.exec(
        "INSERT OR IGNORE INTO seen_messages VALUES (?, ?)", messageId, now,
      ).rowsWritten;
      if (!firstDelivery) return false;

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
      if (words) trainGroupBabble(storage.kv, words);
      if (history) saved = this.#memory.record(messageId, history, now, sentAt > 0 ? sentAt * 1000 : undefined);
      return true;
    });
    if (saved) await this.#memory.scheduleHistory(now, this.readerAvailable()).catch(() => console.warn("Babble memory alarm scheduling failed"));
    return { added, filter: saved && history ? this.#memory.match(fullText ?? history.text, now) : undefined };
  }

  babbleSettings(setting?: BabbleSetting): BabbleStatus {
    const { storage } = this.ctx;
    return storage.transactionSync(() => {
      const previous = getBabbleMode(storage.kv);
      const settings = configureBabble(storage.kv, setting);
      if (settings.mode !== previous) this.#memory.invalidate();
      return { ...settings, memory: this.#memory.mode(), pollMinutes: this.#memory.readerInterval() };
    });
  }

  babbleVisionSettings(enabled?: boolean) {
    return configureBabbleVision(this.ctx.storage.kv, enabled);
  }

  claimBabbleStickerReaction(id: number, sentAt: number): number | undefined {
    return configureBabbleVision(this.ctx.storage.kv).vision ? this.#memory.claimStickerReaction(id, sentAt) : undefined;
  }

  babbleStickerReactionCurrent(revision: number, sentAt: number): boolean {
    return configureBabbleVision(this.ctx.storage.kv).vision && this.#memory.stickerReactionCurrent(revision, sentAt);
  }

  async babbleMemorySettings(chatId: number, action?: MemoryAction): Promise<BabbleStatus> {
    const settings = this.ctx.storage.transactionSync(() => {
      const current = configureBabble(this.ctx.storage.kv);
      const memory = action && (action === "off" || action === "clear" || current.mode === "ai")
        ? this.#memory.configure(chatId, action)
        : this.#memory.mode();
      return { ...current, memory, pollMinutes: this.#memory.readerInterval() };
    });
    if ((action === "on" || action === "proactive") && settings.mode === "ai" && this.readerAvailable()) {
      await this.#memory.scheduleHistory(Date.now(), true);
    }
    return settings;
  }

  babbleMemoryContext(topic: number, beforeId: number, request: string, anchor?: ReplyAnchor, replyOnly = false): MemoryContext | undefined {
    return this.#memory.context(topic, beforeId, request, anchor, replyOnly);
  }

  babbleFilters(action?: FilterAction) {
    return this.#memory.filters(action);
  }

  babbleChatFilter(revision: number, action: KeywordAction, evidence: string[], triggeringKeyword?: string) {
    return this.#memory.modelFilter(revision, "chat", action, evidence, triggeringKeyword);
  }

  claimBabbleFilter(id: number, trigger: FilterTrigger): boolean {
    return this.#memory.claimFilter(id, trigger);
  }

  async claimBabbleFilterPost(id: number, trigger: FilterTrigger): Promise<boolean> {
    if (!this.#memory.claimFilterPost(id, trigger)) return false;
    await this.#memory.sync();
    return !!this.#memory.current(trigger.revision);
  }

  finishBabbleFilter(id: number, outcome: FilterOutcome): void {
    this.#memory.finishFilter(id, outcome);
  }

  async rememberBabbleTurns(revision: number, turns: HistoryMessage[]): Promise<void> {
    if (!this.#memory.current(revision)) return;
    const now = Date.now();
    for (const { message_id: id, ...turn } of turns) {
      if (Number.isSafeInteger(id) && id > 0) this.#memory.record(id, turn, now);
    }
    await this.#memory.scheduleHistory(now, false);
  }

  babbleHistory(revision: number, query: HistoryQuery): HistoryMessage[] {
    return this.#memory.lookup(revision, query);
  }

  babbleMemoryCurrent(revision: number): boolean {
    return !!this.#memory.current(revision);
  }

  async alarm(): Promise<void> {
    await runMemoryAlarm(this.#memory, this.env);
  }

  babbleReply(question: string): BabbleReply {
    return generateGroupBabble(this.ctx.storage.kv, question);
  }

  claimBabbleWebRead(scope: "group" | "private" | "bot"): "allowed" | "mode" | "limit" {
    const { kv } = this.ctx.storage;
    if (scope === "group" && getBabbleMode(kv) !== "ai") return "mode";
    const key = "babble:web:daily:v1";
    const day = utcDay();
    const previous = kv.get<{ day: number; count: number }>(key);
    const count = previous?.day === day ? previous.count : 0;
    if (count >= (scope === "bot" ? WEB_READ_BOT_LIMIT : WEB_READ_CHAT_LIMIT)) return "limit";
    kv.put(key, { day, count: count + 1 });
    return "allowed";
  }

  claimPrivateBabble(messageId: number): boolean {
    const now = Date.now();
    this.prune(now, utcDay(now / 1000) - TOP_HISTORY_DAYS + 1);
    return this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO seen_messages VALUES (?, ?)", messageId, now,
    ).rowsWritten > 0;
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
