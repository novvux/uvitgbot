import { DurableObject } from "cloudflare:workers";
import type { Sticker } from "grammy/types";
import { TOP_HISTORY_DAYS, TOP_MINIMUMS, TOP_PAGE_SIZE, TOP_WINDOWS, utcDay } from "../activity-view";
import type { TopOptions } from "../activity-view";
import { configureBabbleVision, getBabbleMode, migrateBabbleMode, setBabbleMode } from "../babble/storage";
import type { BabbleMode, BabbleSettings } from "../babble/storage";
import { ChatMemory } from "../babble/memory";
import type { FilterAction, FilterOutcome, FilterTrigger, KeywordAction } from "../babble/filters";
import type { HistoryQuery, MemoryAction, MemoryContext, MemoryMode } from "../babble/memory";
import { mergePreferenceExpiry, PREFERENCE_TTL_MS } from "../babble/preferences";
import type { HistoryMessage, MemberIdentity, MemoryInput, ReplyAnchor, Speaker } from "../babble/thread";
import type { MentionReferences } from "../babble/mentions";
import { babbleAiModel } from "../babble/ai";
import { babbleVisionModel, supportsBabbleVision } from "../babble/models.ts";
import { addDailyNeurons, readDailyNeurons, trackedBabbleAi } from "../babble/usage";
import { babbleReaderModel, runMemoryAlarm } from "../babble/reader";
import { ChatRequestedMemory } from "../babble/rules";
import type { RememberChange, RememberResult, RememberSettingsAction } from "../babble/rules";
import { StickerCache } from "../babble/stickers";
import { VideoCache, babbleVideoModel } from "../babble/video";
import type { BabbleVideo } from "../babble/video";
import type { MediaReactionClaim } from "../babble/vision";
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
type BabbleStatus = BabbleSettings & { memory: MemoryMode; pollMinutes: number } & Pick<MemoryContext, "style" | "expiredStyle">;

/** One SQLite-backed counter per Telegram group. */
export class ChatActivity extends DurableObject<Env> {
  private nextPrune = 0;
  #memory: ChatMemory;
  #requestedMemory?: ChatRequestedMemory;
  #stickers?: StickerCache;
  #videos?: VideoCache;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#memory = new ChatMemory(ctx.storage, () => this.requestedMemoryIfStored());
    // Upgrade on first access without dropping any unrelated per-chat state.
    const now = Date.now();
    const upgraded = ctx.storage.transactionSync(() => {
      if (!migrateBabbleMode(ctx.storage.kv)) return false;
      this.#memory.migrateRetention(now);
      return true;
    });
    if (upgraded || this.#memory.profileRetentionChanged) {
      // A previously scheduled alarm may still use the old, longer retention window.
      ctx.waitUntil(this.#memory.planNext(now, false).catch(() => console.warn("Babble cleanup alarm scheduling failed")));
    }
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS activity (
        user_id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        message_count INTEGER NOT NULL,
        last_message_id INTEGER NOT NULL,
        username TEXT,
        identity_message_id INTEGER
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
    const columns = new Set(ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(activity)").toArray().map(({ name }) => name));
    // Old `name` values may be handles or display names; never guess a username from them.
    if (!columns.has("username")) ctx.storage.sql.exec("ALTER TABLE activity ADD COLUMN username TEXT");
    if (!columns.has("identity_message_id")) ctx.storage.sql.exec("ALTER TABLE activity ADD COLUMN identity_message_id INTEGER");
    ctx.storage.sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS activity_username ON activity (username COLLATE NOCASE) WHERE username IS NOT NULL");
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
    return !!(this.env.AI && babbleAiModel(this.env.BABBLE_AI_MODEL) && babbleReaderModel(this.env.BABBLE_READER_MODEL));
  }

  /** Returns whether this is the first delivery of the message. */
  async record(
    messageId: number, { user_id: userId, name, username }: MemberIdentity, sentAt: number,
    history?: MemoryInput, fullText?: string, tryFollowUp = false,
  ): Promise<{ added: boolean; filter?: FilterTrigger; follows?: number }> {
    const { storage } = this.ctx;
    const now = Date.now();
    const today = utcDay(now / 1000);
    const firstDay = today - TOP_HISTORY_DAYS + 1;

    this.prune(now, firstDay);

    let saved = false;
    let follows: number | undefined;
    const added = storage.transactionSync(() => {
      const firstDelivery = storage.sql.exec(
        "INSERT OR IGNORE INTO seen_messages VALUES (?, ?)", messageId, now,
      ).rowsWritten;
      if (!firstDelivery) return false;

      // A recycled username belongs to the newest observed sender, not to both IDs.
      if (username) {
        const [owner] = storage.sql.exec<{ user_id: number }>(`
          SELECT user_id FROM activity WHERE username = ? COLLATE NOCASE AND user_id != ?
        `, username, userId).toArray();
        // Advance the old owner's identity watermark without changing their activity rank.
        if (owner && !storage.sql.exec(`
          UPDATE activity SET username = NULL, identity_message_id = ?
          WHERE user_id = ? AND identity_message_id < ? AND NOT EXISTS (
            SELECT 1 FROM activity WHERE user_id = ? AND COALESCE(identity_message_id, last_message_id) >= ?
          )
        `, messageId, owner.user_id, messageId, userId, messageId).rowsWritten) username = null;
      }
      const freshIdentity = "excluded.identity_message_id > COALESCE(activity.identity_message_id, activity.last_message_id)";
      storage.sql.exec(`
        INSERT INTO activity (user_id, name, message_count, last_message_id, username, identity_message_id) VALUES (?, ?, 1, ?, ?, ?)
        ON CONFLICT (user_id) DO UPDATE SET
          message_count = activity.message_count + 1,
          name = CASE WHEN excluded.last_message_id > activity.last_message_id THEN excluded.name ELSE activity.name END,
          username = CASE WHEN ${freshIdentity} THEN excluded.username ELSE activity.username END,
          identity_message_id = CASE WHEN ${freshIdentity} THEN excluded.identity_message_id ELSE activity.identity_message_id END,
          last_message_id = MAX(activity.last_message_id, excluded.last_message_id)
      `, userId, name, messageId, username, messageId);

      const day = utcDay(sentAt);
      if (day >= firstDay && day <= today) {
        storage.sql.exec(`
          INSERT INTO activity_daily (day, user_id, message_count) VALUES (?, ?, 1)
          ON CONFLICT (day, user_id) DO UPDATE SET message_count = activity_daily.message_count + 1
        `, day, userId);
      }

      if (history) {
        if (tryFollowUp) follows = this.#memory.botFollowUp(userId, history.topic, messageId, sentAt * 1000, now);
        const turn: MemoryInput = follows === undefined ? history : { ...history, kind: "prompt", reply_to_id: follows };
        saved = this.#memory.record(messageId, turn, now, sentAt > 0 ? sentAt * 1000 : undefined);
      }
      return true;
    });
    const readerInput = saved && follows === undefined && history?.kind === "user" ? fullText ?? history.text : undefined;
    if (saved) await this.#memory.scheduleHistory(now, this.readerAvailable()).catch(() => console.warn("Babble memory alarm scheduling failed"));
    return { added, follows, filter: readerInput === undefined ? undefined : this.#memory.match(readerInput, now) };
  }

  babbleSettings(mode?: BabbleMode): BabbleStatus {
    const { storage } = this.ctx;
    return storage.transactionSync(() => {
      if (mode && mode !== getBabbleMode(storage.kv)) {
        setBabbleMode(storage.kv, mode);
        this.#memory.invalidate();
      }
      return this.babbleStatus();
    });
  }

  private babbleStatus(): BabbleStatus {
    return { ...configureBabbleVision(this.ctx.storage.kv), memory: this.#memory.mode(),
      pollMinutes: this.#memory.readerInterval(), ...this.#memory.style() };
  }

  babbleEnabled(): boolean {
    return getBabbleMode(this.ctx.storage.kv) === "ai";
  }

  /** Shared daily Workers AI neuron usage, stored on the singleton usage Durable Object. */
  babbleDailyNeurons(now = Date.now()): number {
    return readDailyNeurons(this.ctx.storage.kv, now);
  }

  recordBabbleNeurons(neurons: number, now = Date.now()): number {
    return addDailyNeurons(this.ctx.storage.kv, neurons, now);
  }

  private requestedMemory(): ChatRequestedMemory {
    return this.#requestedMemory ??= new ChatRequestedMemory(this.ctx.storage);
  }

  private requestedMemoryIfStored(): ChatRequestedMemory | undefined {
    if (this.#requestedMemory) return this.#requestedMemory;
    const exists = this.ctx.storage.sql.exec(`
      SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name IN ('babble_remembered', 'babble_reply_rules') LIMIT 1
    `).toArray().length;
    if (exists) return this.requestedMemory();
  }

  async changeBabbleRemembered(messageId: number, request: string, change: RememberChange): Promise<RememberResult> {
    if (!this.babbleEnabled()) return "inactive";
    const now = Date.now();
    const result = this.requestedMemory().change(messageId, request, change, now);
    if (result === "saved" && change.op === "remember" && change.entry.kind === "style") {
      await this.#memory.schedulePreference(now + PREFERENCE_TTL_MS).catch(() => console.warn("Babble preference expiry alarm scheduling failed"));
    }
    return result;
  }

  babbleRememberSettings(action?: RememberSettingsAction, messageId?: number) {
    return this.requestedMemory().settings(action, messageId);
  }

  private stickerCache(): StickerCache {
    return this.#stickers ??= new StickerCache(this.ctx.storage);
  }

  private videoCache(): VideoCache {
    return this.#videos ??= new VideoCache(this.ctx.storage);
  }

  babbleVisionSettings(enabled?: boolean) {
    const settings = configureBabbleVision(this.ctx.storage.kv, enabled);
    if (enabled === false) {
      this.stickerCache().clear();
      this.videoCache().clear();
    }
    return settings;
  }

  babbleVideoSettings(enabled?: boolean) {
    const settings = configureBabbleVision(this.ctx.storage.kv, undefined, enabled);
    if (enabled === false) this.videoCache().clear();
    return settings;
  }

  claimBabbleMediaReaction(id: number, sentAt: number): number | undefined {
    return configureBabbleVision(this.ctx.storage.kv).vision ? this.#memory.claimMediaReaction(id, sentAt) : undefined;
  }

  babbleMediaReactionCurrent(revision: number, sentAt: number, kind: "photo" | "video" = "photo"): boolean {
    const { vision, video } = configureBabbleVision(this.ctx.storage.kv);
    return vision && (kind !== "video" || video) && this.#memory.mediaReactionCurrent(revision, sentAt);
  }

  babbleStickerDescription(sticker: Sticker, privateChat: boolean, deadline: number, claim?: MediaReactionClaim) {
    const ai = trackedBabbleAi(this.env);
    const model = babbleVisionModel(this.env);
    if (!ai || !model || !supportsBabbleVision(model)) return;
    const enabled = () => {
      if (privateChat) return true;
      if (claim) return this.babbleMediaReactionCurrent(claim.revision, claim.sentAt);
      const { mode, vision } = this.babbleVisionSettings();
      return mode === "ai" && vision;
    };
    if (!enabled()) return;
    return this.stickerCache().describe(this.env, ai, model, sticker, deadline, enabled);
  }

  babbleVideoDescription(video: BabbleVideo, privateChat: boolean, deadline: number, claim?: MediaReactionClaim) {
    const ai = trackedBabbleAi(this.env);
    const model = babbleVideoModel(this.env);
    if (!ai || !model) return;
    const enabled = () => {
      if (privateChat) return true;
      if (claim) return this.babbleMediaReactionCurrent(claim.revision, claim.sentAt, "video");
      const { mode, vision, video: videoEnabled } = this.babbleVisionSettings();
      return mode === "ai" && vision && videoEnabled;
    };
    if (!enabled()) return;
    return this.videoCache().describe(this.env, ai, model, video, deadline, enabled);
  }

  async babbleMemorySettings(chatId: number, action?: MemoryAction): Promise<BabbleStatus> {
    const settings = this.ctx.storage.transactionSync(() => {
      if (action && (action === "off" || action === "clear" || this.babbleEnabled())) this.#memory.configure(chatId, action);
      return this.babbleStatus();
    });
    if ((action === "on" || action === "proactive") && settings.mode === "ai" && this.readerAvailable()) {
      await this.#memory.scheduleHistory(Date.now(), true);
    }
    return settings;
  }

  babblePromptContext(topic: number, beforeId: number, input: {
    request: string; anchor?: ReplyAnchor; replyOnly?: boolean; profileAuthorId?: number;
    current: Speaker; quote?: HistoryMessage; tags?: MentionReferences;
  }) {
    if (!this.babbleEnabled()) return;
    const { request, anchor, replyOnly, profileAuthorId, current, quote, tags } = input;
    const references: MemberIdentity[] = [];
    if (tags?.handles.length) references.push(...this.ctx.storage.sql.exec<MemberIdentity>(`
      SELECT user_id, name, username FROM activity
      WHERE username IS NOT NULL AND username COLLATE NOCASE IN (${tags.handles.map(() => "?").join(", ")})
    `, ...tags.handles).toArray());
    if (tags?.userIds.length) references.push(...this.ctx.storage.sql.exec<MemberIdentity>(`
      SELECT user_id, name, username FROM activity WHERE identity_message_id IS NOT NULL
        AND user_id IN (${tags.userIds.map(() => "?").join(", ")})
    `, ...tags.userIds).toArray());
    const relatedAuthorIds = [
      current.author_id, quote?.author_id, ...references.map(({ user_id }) => user_id),
    ].filter((id): id is number => id !== null && id !== undefined && Number.isSafeInteger(id) && id > 0 && id !== profileAuthorId);
    return {
      memory: this.#memory.context(topic, beforeId, request, anchor, replyOnly, profileAuthorId, relatedAuthorIds),
      requested: this.requestedMemory().context(),
      current: this.#memory.latestSpeaker(current),
      quote: quote && this.#memory.latestSpeaker(quote),
      tagTargets: tags && references,
    };
  }

  configureBabbleProfile(authorId: number, messageId: number, enabled: boolean): boolean {
    return this.ctx.storage.transactionSync(() => this.#memory.configureProfile(authorId, messageId, enabled));
  }

  babbleWebContext() {
    if (!this.babbleEnabled()) return;
    const requested = this.requestedMemory().context();
    const { style, expiredStyle } = this.#memory.style();
    return { style, remembered: requested.entries, expiredPreferences: mergePreferenceExpiry(requested.expiredPreferences, expiredStyle) };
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

  babbleMemoryCurrent(revision: number, profile?: { authorId: number; settingId: number }): boolean {
    return this.#memory.replyCurrent(revision, profile);
  }

  async alarm(): Promise<void> {
    await runMemoryAlarm(this.#memory, this.env, () => this.requestedMemory().context());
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
    const name = "COALESCE('@' || a.username, a.name) AS name";
    const source = days === 0 ? `(SELECT a.user_id, ${name}, a.last_message_id, a.message_count FROM activity AS a)` : `(
      SELECT a.user_id, ${name}, a.last_message_id, SUM(d.message_count) AS message_count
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
