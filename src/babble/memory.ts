import { getBabbleMode } from "./storage";
import { matchReactionEmoji } from "./reactions";
import type { ReactionEmoji } from "./reactions";
import { editFilter, listFilters, matchesKeyword, matchFilter, normalizeKeyword } from "./filters";
import type { FilterAction, FilterOutcome, FilterResult, FilterTrigger, KeywordAction, KeywordFilter } from "./filters";
import { PRIVATE_TEXT, REPLY_CHAIN_LIMIT, scrub } from "./thread";
import type { HistoryMessage, MemoryInput, ReplyAnchor } from "./thread";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
export const HISTORY_TTL_MS = 24 * HOUR_MS;
export const DEFAULT_NOTE_TTL_HOURS = 24;
export const MAX_NOTE_TTL_HOURS = 30 * 24;
export const DEFAULT_READER_POLL_MINUTES = 5;
export const MIN_READER_POLL_MINUTES = 2;
export const MAX_READER_POLL_MINUTES = 20;
const MAX_READER_BATCHES = HISTORY_TTL_MS / (DEFAULT_READER_POLL_MINUTES * MINUTE_MS);
const MAX_BATCH_MESSAGES = 240;
const MAX_BATCH_TEXT = 32_000;
const MAX_HISTORY_PAGE = 6;
const MAX_NOTES = 200;
const MAX_ENGAGEMENT_AGE_MS = 7 * MINUTE_MS;
const MIN_WAKE_INTERVAL_MS = HOUR_MS;
const MAX_WAKES_PER_DAY = 6;
const MIN_REACTION_INTERVAL_MS = 5 * MINUTE_MS;
const MAX_REACTIONS_PER_DAY = 12;
const MAX_FILTER_CHECKS_PER_DAY = 24;
const MAX_FILTER_POSTS_PER_DAY = 12;
const MIN_FILTER_POST_INTERVAL_MS = 60 * 1000;
const MAX_CHECKED_IDS = MAX_FILTER_CHECKS_PER_DAY + MAX_WAKES_PER_DAY + MAX_REACTIONS_PER_DAY;

export type MemoryMode = "off" | "on" | "proactive";
export type MemoryAction = MemoryMode | "clear";
export type HistoryQuery = { message_id?: number; before_id?: number; query?: string };
export type MemoryContext = { revision: number; recent: HistoryMessage[]; chain?: HistoryMessage[]; notes: string[]; filters?: KeywordFilter[] };
export type MemoryNote = { key: string; text: string; source_id: number; ttl_hours?: number };
export type ReaderResult = {
  notes: MemoryNote[];
  pollMinutes?: number;
  wake?: { message_id: number; reason: string };
  reaction?: { message_id: number; emoji: string };
};
export type ReaderAction = { kind: "wake"; target: Row; reason: string } | { kind: "reaction"; target: Row; emoji: ReactionEmoji };

type Row = HistoryMessage & { saved_at: number; sent_at: number | null };
type State = { mode: MemoryMode; chatId: number; revision: number; pollMinutes?: number };
type Cursor = { time: number; id: number };
type FilterRun = { id: number; at: number; outcome: FilterOutcome };
type Daily = {
  day: number; batches: number; wakes: number; lastWake?: number;
  reactions?: number; lastReaction?: number;
  filterChecks?: number; filterPosts?: number; lastFilterPost?: number; lastFilterRun?: FilterRun;
  checkedIds?: number[]; filteredIds?: number[]; // filteredIds is the legacy list.
};
export type ReaderBatch = {
  state: State; messages: Row[]; engageable: Set<number>; mayWake: boolean; mayReact: boolean; pollMinutes: number;
};

const STATE = "babble:memory:state:v1";
const CURSOR = "babble:memory:cursor:v1";
const DAILY = "babble:memory:daily:v1";

const normalize = (text: string) => text.toLowerCase().replace(/ё/gu, "е");
const dayFor = (now: number) => Math.floor(now / HISTORY_TTL_MS);
const nextHour = (at: number) => (Math.floor(at / HOUR_MS) + 1) * HOUR_MS;
const noteTtlMs = (hours?: number) => (hours !== undefined && Number.isSafeInteger(hours) && hours > 0
  ? Math.min(hours, MAX_NOTE_TTL_HOURS) : DEFAULT_NOTE_TTL_HOURS) * HOUR_MS;
const fresh = (row: Row, now: number) => row.sent_at !== null && now - Math.min(row.sent_at, row.saved_at) <= MAX_ENGAGEMENT_AGE_MS;
const messageColumns = "message_id, topic, author, author_id, text, reply_to_id, kind";

export class ChatMemory {
  private storage: DurableObjectStorage;
  private alarmAt?: number;

  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS babble_history (
        message_id INTEGER PRIMARY KEY, topic INTEGER NOT NULL, author TEXT NOT NULL, author_id INTEGER,
        text TEXT NOT NULL, search TEXT NOT NULL, saved_at INTEGER NOT NULL,
        reply_to_id INTEGER, kind TEXT NOT NULL DEFAULT 'user', sent_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS babble_notes (
        topic INTEGER NOT NULL, key TEXT NOT NULL, text TEXT NOT NULL,
        source_id INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        PRIMARY KEY (topic, key)
      ) WITHOUT ROWID;
    `);
    const columns = new Set(storage.sql.exec<{ name: string }>("PRAGMA table_info(babble_history)").toArray().map(({ name }) => name));
    if (!columns.has("reply_to_id")) storage.sql.exec("ALTER TABLE babble_history ADD COLUMN reply_to_id INTEGER");
    if (!columns.has("kind")) storage.sql.exec("ALTER TABLE babble_history ADD COLUMN kind TEXT NOT NULL DEFAULT 'user'");
    if (!columns.has("author_id")) storage.sql.exec("ALTER TABLE babble_history ADD COLUMN author_id INTEGER");
    if (!columns.has("sent_at")) storage.sql.exec("ALTER TABLE babble_history ADD COLUMN sent_at INTEGER");
  }

  private state(): State | undefined {
    return this.storage.kv.get<State>(STATE);
  }

  mode(): MemoryMode {
    return this.state()?.mode ?? "off";
  }

  private active(): State | undefined {
    const state = this.state();
    return state && state.mode !== "off" && getBabbleMode(this.storage.kv) === "ai" ? state : undefined;
  }

  current(revision: number): State | undefined {
    const state = this.active();
    return state?.revision === revision ? state : undefined;
  }

  invalidate(): void {
    const state = this.state();
    if (state) this.storage.kv.put(STATE, { ...state, revision: state.revision + 1 });
  }

  configure(chatId: number, action: MemoryAction): MemoryMode {
    const state = this.state();
    if (action === "clear") {
      this.storage.sql.exec("DELETE FROM babble_history; DELETE FROM babble_notes;");
      this.storage.kv.delete(CURSOR);
      editFilter(this.storage.kv, { op: "clear" }, "admin", Date.now());
      this.invalidate();
      return state?.mode ?? "off";
    }
    if (state?.mode !== action) {
      this.storage.kv.put(STATE, { ...state, chatId, mode: action, revision: (state?.revision ?? 0) + 1 });
    }
    return action;
  }

  readerInterval(): number {
    return this.state()?.pollMinutes ?? DEFAULT_READER_POLL_MINUTES;
  }

  tuneReader(revision: number, minutes?: number): boolean {
    const state = this.current(revision);
    if (!state || minutes === undefined || !Number.isInteger(minutes) || minutes < MIN_READER_POLL_MINUTES ||
        minutes > MAX_READER_POLL_MINUTES || minutes === (state.pollMinutes ?? DEFAULT_READER_POLL_MINUTES)) return false;
    this.storage.kv.put(STATE, { ...state, pollMinutes: minutes });
    return true;
  }

  record(id: number, input: MemoryInput, savedAt: number, sentAt?: number): boolean {
    if (!this.active()) return false;
    this.storage.sql.exec(`
      INSERT OR IGNORE INTO babble_history (${messageColumns}, search, saved_at, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, id, input.topic, input.author, input.author_id, input.text, input.reply_to_id, input.kind, normalize(input.text), savedAt, sentAt ?? null);
    return true;
  }

  filters(action?: FilterAction) {
    const { kv } = this.storage;
    const now = Date.now();
    const result = action && editFilter(kv, action, "admin", now);
    const daily = this.daily(now);
    const nextPostAt = daily.lastFilterPost === undefined ? 0 : daily.lastFilterPost + MIN_FILTER_POST_INTERVAL_MS;
    return {
      filters: listFilters(kv, now), result,
      active: this.active()?.mode === "proactive",
      checksLeft: Math.max(0, MAX_FILTER_CHECKS_PER_DAY - (daily.filterChecks ?? 0)),
      postsLeft: Math.max(0, MAX_FILTER_POSTS_PER_DAY - (daily.filterPosts ?? 0)),
      nextPostAt: nextPostAt > now ? nextPostAt : undefined,
      lastRun: daily.lastFilterRun,
    };
  }

  modelFilter(revision: number, source: "reader" | "chat", action: KeywordAction, evidence: string[], triggeringKeyword?: string): FilterResult {
    if (this.current(revision)?.mode !== "proactive") return "inactive";
    const keyword = normalizeKeyword(action.keyword);
    if (!keyword) return "invalid_keyword";
    if (action.op === "remove" && keyword === triggeringKeyword) return "triggering_filter";
    if (action.op === "add" && !evidence.some((text) => matchesKeyword(text, keyword))) return "not_observed";
    return editFilter(this.storage.kv, action, source, Date.now());
  }

  match(text: string, now: number): FilterTrigger | undefined {
    const state = this.active();
    if (state?.mode !== "proactive") return;
    const filter = matchFilter(this.storage.kv, text, now);
    if (filter) return { keyword: filter.keyword, context: filter.context, revision: state.revision };
  }

  private filterAvailable(trigger: FilterTrigger, now: number): boolean {
    return this.current(trigger.revision)?.mode === "proactive" &&
      listFilters(this.storage.kv, now).some(({ keyword, context }) => keyword === trigger.keyword && context === trigger.context);
  }

  private mayFilterPost(daily: Daily, now: number): boolean {
    return (daily.filterPosts ?? 0) < MAX_FILTER_POSTS_PER_DAY &&
      now - (daily.lastFilterPost ?? -Infinity) >= MIN_FILTER_POST_INTERVAL_MS;
  }

  claimFilter(id: number, trigger: FilterTrigger): boolean {
    const now = Date.now();
    if (!this.filterAvailable(trigger, now)) return false;
    const daily = this.daily(now);
    const checked = this.checked(daily);
    if (!this.mayFilterPost(daily, now) || (daily.filterChecks ?? 0) >= MAX_FILTER_CHECKS_PER_DAY || checked.includes(id)) return false;
    this.storage.kv.put(DAILY, {
      ...daily, filterChecks: (daily.filterChecks ?? 0) + 1,
      checkedIds: [...checked, id].slice(-2 * MAX_CHECKED_IDS),
      lastFilterRun: { id, at: now, outcome: "checking" },
    });
    return true;
  }

  claimFilterPost(id: number, trigger: FilterTrigger): boolean {
    const now = Date.now();
    if (!this.filterAvailable(trigger, now)) return false;
    const daily = this.daily(now);
    if (!this.checked(daily).includes(id) || !this.mayFilterPost(daily, now)) return false;
    this.storage.kv.put(DAILY, { ...daily, lastFilterPost: now, filterPosts: (daily.filterPosts ?? 0) + 1 });
    return true;
  }

  finishFilter(id: number, outcome: FilterOutcome): void {
    const daily = this.daily(Date.now());
    if (daily.lastFilterRun?.id !== id || daily.lastFilterRun.outcome !== "checking") return;
    this.storage.kv.put(DAILY, { ...daily, lastFilterRun: { ...daily.lastFilterRun, outcome } });
  }

  private replyChain(topic: number, beforeId: number, anchor: ReplyAnchor, cutoff: number): HistoryMessage[] {
    const chain: HistoryMessage[] = [];
    let id = anchor?.id;
    let inline = anchor?.inline;
    while (id && id < beforeId && chain.length < REPLY_CHAIN_LIMIT) {
      const [saved] = this.storage.sql.exec<HistoryMessage>(`
        SELECT ${messageColumns} FROM babble_history WHERE message_id = ? AND topic = ? AND saved_at > ?
      `, id, topic, cutoff).toArray();
      const turn = saved ?? inline;
      if (!turn) break;
      chain.push(turn);
      beforeId = id;
      id = turn.reply_to_id ?? inline?.reply_to_id ?? undefined;
      inline = undefined;
    }
    return chain.reverse();
  }

  context(topic: number, beforeId: number, request: string, anchor?: ReplyAnchor, replyOnly = false): MemoryContext | undefined {
    const state = this.active();
    if (!state) return;
    const now = Date.now();
    const { sql } = this.storage;
    const cutoff = now - HISTORY_TTL_MS;
    const chain = anchor === undefined && !replyOnly ? undefined : this.replyChain(topic, beforeId, anchor ?? null, cutoff);
    const filters = state.mode === "proactive" ? listFilters(this.storage.kv, now) : undefined;
    if (replyOnly) return { revision: state.revision, recent: [], chain, notes: [], filters };
    const recent = chain ? [] : sql.exec<HistoryMessage>(`
      SELECT ${messageColumns} FROM babble_history
      WHERE topic = ? AND message_id < ? AND saved_at > ? ORDER BY message_id DESC LIMIT 4
    `, topic, beforeId, cutoff).toArray().reverse();
    const conversation = `${request} ${chain?.map(({ text }) => text).join(" ") ?? ""}`;
    const words = new Set(normalize(conversation).match(/[\p{L}\p{N}]{3,}/gu)?.slice(0, 30));
    const candidates = sql.exec<{ topic: number; key: string; text: string }>(`
      SELECT topic, key, text FROM babble_notes WHERE expires_at > ? ORDER BY expires_at DESC LIMIT ?
    `, now, MAX_NOTES).toArray();
    const notes = candidates.map((note) => {
      const matches = normalize(`${note.key} ${note.text}`).match(/[\p{L}\p{N}]{3,}/gu)?.filter((w) => words.has(w)).length ?? 0;
      return { text: note.text, matches, sameTopic: note.topic === topic };
    }).filter(({ sameTopic, matches }) => (!chain && sameTopic) || matches > 0)
      .sort((a, b) => b.matches - a.matches || Number(b.sameTopic) - Number(a.sameTopic))
      .slice(0, 4).map(({ text }) => text);
    return { revision: state.revision, recent, chain, notes, filters };
  }

  lookup(revision: number, query: HistoryQuery): HistoryMessage[] {
    if (!this.current(revision)) return [];
    const { sql } = this.storage;
    const cutoff = Date.now() - HISTORY_TTL_MS;
    if (Number.isSafeInteger(query.message_id) && query.message_id! > 0) {
      return sql.exec<HistoryMessage>(`
        SELECT ${messageColumns} FROM babble_history WHERE message_id = ? AND saved_at > ?
      `, query.message_id!, cutoff).toArray();
    }
    const before = Number.isSafeInteger(query.before_id) && query.before_id! > 0 ? query.before_id! : Number.MAX_SAFE_INTEGER;
    const phrase = normalize(query.query?.trim().slice(0, 120) ?? "");
    return sql.exec<HistoryMessage>(`
      SELECT ${messageColumns} FROM babble_history
      WHERE message_id < ? AND saved_at > ? AND (? = '' OR instr(search, ?) > 0)
      ORDER BY message_id DESC LIMIT ?
    `, before, cutoff, phrase, phrase, MAX_HISTORY_PAGE).toArray();
  }

  private cursor(): Cursor {
    return this.storage.kv.get<Cursor>(CURSOR) ?? { time: 0, id: 0 };
  }

  private daily(now: number): Daily {
    const saved = this.storage.kv.get<Daily>(DAILY);
    const day = dayFor(now);
    return saved?.day === day ? saved : {
      day, batches: 0, wakes: 0, lastWake: saved?.lastWake, lastReaction: saved?.lastReaction,
      checkedIds: saved && this.checked(saved).slice(-MAX_CHECKED_IDS),
      lastFilterPost: saved?.lastFilterPost, lastFilterRun: saved?.lastFilterRun,
    };
  }

  private checked(daily: Daily): number[] {
    return daily.checkedIds ?? daily.filteredIds ?? [];
  }

  private mayWake(daily: Daily, now: number): boolean {
    return daily.wakes < MAX_WAKES_PER_DAY && now - (daily.lastWake ?? -Infinity) >= MIN_WAKE_INTERVAL_MS;
  }

  private mayReact(daily: Daily, now: number): boolean {
    return (daily.reactions ?? 0) < MAX_REACTIONS_PER_DAY && now - (daily.lastReaction ?? -Infinity) >= MIN_REACTION_INTERVAL_MS;
  }

  private reserveReaction(daily: Daily, id: number, now: number): void {
    this.storage.kv.put(DAILY, {
      ...daily, lastReaction: now, reactions: (daily.reactions ?? 0) + 1,
      checkedIds: [...this.checked(daily), id].slice(-2 * MAX_CHECKED_IDS),
    });
  }

  private freshSticker(sentAt: number, now: number): boolean {
    return Number.isSafeInteger(sentAt) && sentAt > 0 && sentAt <= now + MINUTE_MS && now - sentAt <= MAX_ENGAGEMENT_AGE_MS;
  }

  claimStickerReaction(id: number, sentAt: number): number | undefined {
    const now = Date.now();
    const state = this.active();
    if (state?.mode !== "proactive" || !this.freshSticker(sentAt, now)) return;
    const daily = this.daily(now);
    if (!this.mayReact(daily, now) || this.checked(daily).includes(id)) return;
    // Reserve before buying a vision completion, even if it returns SKIP.
    this.reserveReaction(daily, id, now);
    return state.revision;
  }

  stickerReactionCurrent(revision: number, sentAt: number): boolean {
    return this.current(revision)?.mode === "proactive" && this.freshSticker(sentAt, Date.now());
  }

  takeBatch(now: number): ReaderBatch | undefined {
    const state = this.active();
    const daily = this.daily(now);
    if (!state || daily.batches >= MAX_READER_BATCHES) return;
    const cursor = this.cursor();
    // Arrival time, not Telegram IDs, handles updates delivered out of order.
    // Leave the current millisecond open so later appends cannot slip behind the cursor.
    const candidates = this.storage.sql.exec<Row>(`
      SELECT ${messageColumns}, saved_at, sent_at FROM babble_history
      WHERE kind = 'user' AND (saved_at, message_id) > (?, ?) AND saved_at > ? AND saved_at < ?
      ORDER BY saved_at, message_id LIMIT ?
    `, cursor.time, cursor.id, now - HISTORY_TTL_MS, now, MAX_BATCH_MESSAGES).toArray();
    const messages: Row[] = [];
    let size = 0;
    for (const row of candidates) {
      size += row.text.length + row.author.length + 60;
      if (size > MAX_BATCH_TEXT) break;
      messages.push(row);
    }
    const last = messages.at(-1);
    if (!last) return;
    // Claim before inference; a lost/failed read leaves the raw history available.
    this.storage.kv.put(CURSOR, { time: last.saved_at, id: last.message_id });
    this.storage.kv.put(DAILY, { ...daily, batches: daily.batches + 1 });
    const checked = this.checked(daily);
    const engageable = new Set(state.mode === "proactive"
      ? messages.filter((row) => fresh(row, now) && !checked.includes(row.message_id)).map(({ message_id }) => message_id) : []);
    return {
      state, messages, engageable, pollMinutes: state.pollMinutes ?? DEFAULT_READER_POLL_MINUTES,
      mayWake: engageable.size > 0 && this.mayWake(daily, now),
      mayReact: engageable.size > 0 && this.mayReact(daily, now),
    };
  }

  accept(batch: ReaderBatch, result: ReaderResult, now: number, emojis: readonly ReactionEmoji[]): ReaderAction | undefined {
    const state = this.current(batch.state.revision);
    if (!state) return;
    const sources = new Map(batch.messages.map((row) => [row.message_id, row]));
    const { sql } = this.storage;
    for (const note of result.notes) {
      const source = sources.get(note.source_id);
      const key = normalize(scrub(note.key)).slice(0, 60);
      const text = scrub(note.text).slice(0, 240);
      if (!source || !key || !text || PRIVATE_TEXT.test(`${key} ${text}`)) continue;
      // The reader chooses a duration, never an absolute Unix timestamp.
      const expiresAt = now + noteTtlMs(note.ttl_hours);
      sql.exec(`
        INSERT INTO babble_notes (topic, key, text, source_id, expires_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (topic, key) DO UPDATE SET text = excluded.text, source_id = excluded.source_id,
          expires_at = excluded.expires_at
      `, source.topic, key, text, source.message_id, expiresAt);
    }
    if (result.notes.length) sql.exec(`
      DELETE FROM babble_notes WHERE (topic, key) IN (
        SELECT topic, key FROM babble_notes ORDER BY expires_at DESC, topic, key LIMIT -1 OFFSET ?
      )
    `, MAX_NOTES);
    if (state.mode !== "proactive") return;
    const daily = this.daily(now);
    const checked = this.checked(daily);
    const eligible = (id: number) => {
      const row = sources.get(id);
      if (row && batch.engageable.has(id) && fresh(row, now) && !checked.includes(id) && !this.match(row.text, now)) return row;
    };
    if (result.reaction) {
      // A requested reaction is never translated into a text reply, even if the emoji is unavailable.
      if (!batch.mayReact || !this.mayReact(daily, now)) return;
      const emoji = matchReactionEmoji(result.reaction.emoji, emojis);
      const target = eligible(result.reaction.message_id);
      if (!emoji || !target) return;
      this.reserveReaction(daily, target.message_id, now);
      return { kind: "reaction", target, emoji };
    }
    if (!result.wake || !batch.mayWake || !this.mayWake(daily, now)) return;
    const target = eligible(result.wake.message_id);
    if (!target) return;
    // Reader replies, reactions and live filters share delivery deduplication, not budgets.
    this.storage.kv.put(DAILY, {
      ...daily, lastWake: now, wakes: daily.wakes + 1,
      checkedIds: [...checked, target.message_id].slice(-2 * MAX_CHECKED_IDS),
    });
    return { kind: "wake", target, reason: result.wake.reason };
  }

  canDeliverReaderAction(revision: number, target: Row, now: number): boolean {
    return this.current(revision)?.mode === "proactive" && fresh(target, now);
  }

  startAlarm(now: number): void {
    this.alarmAt = undefined;
    const { sql } = this.storage;
    sql.exec("DELETE FROM babble_history WHERE saved_at <= ?", now - HISTORY_TTL_MS);
    sql.exec("DELETE FROM babble_notes WHERE expires_at <= ?", now);
  }

  private nextReadAt(now: number): number {
    const daily = this.daily(now);
    return daily.batches < MAX_READER_BATCHES ? now + this.readerInterval() * MINUTE_MS : (daily.day + 1) * HISTORY_TTL_MS;
  }

  async scheduleHistory(now: number, readerAvailable: boolean): Promise<void> {
    const cleanup = nextHour(now + HISTORY_TTL_MS);
    await this.schedule(readerAvailable ? Math.min(this.nextReadAt(now), cleanup) : cleanup);
  }

  private async schedule(at: number, replace = false): Promise<void> {
    if (!replace) {
      if (this.alarmAt !== undefined && this.alarmAt <= at) return;
      const existing = await this.storage.getAlarm();
      if (this.alarmAt !== undefined && this.alarmAt <= at) return;
      if (existing !== null && existing <= at) { this.alarmAt = existing; return; }
    }
    this.alarmAt = at;
    try {
      await this.storage.setAlarm(at);
    } catch (error) {
      this.alarmAt = undefined;
      throw error;
    }
  }

  async planNext(now: number, readerAvailable: boolean, replace = false): Promise<void> {
    const { sql } = this.storage;
    const history = sql.exec<{ oldest: number | null }>("SELECT MIN(saved_at) AS oldest FROM babble_history").one().oldest;
    const notes = sql.exec<{ oldest: number | null }>("SELECT MIN(expires_at) AS oldest FROM babble_notes").one().oldest;
    // Batch raw history cleanup, but schedule note deletion for the earliest chosen expiry.
    let next = Math.min(history === null ? Infinity : nextHour(history + HISTORY_TTL_MS), notes ?? Infinity);
    if (history !== null && readerAvailable && this.active()) {
      const cursor = this.cursor();
      const unread = sql.exec(`SELECT 1 FROM babble_history WHERE kind = 'user' AND (saved_at, message_id) > (?, ?) LIMIT 1`, cursor.time, cursor.id).toArray().length;
      if (unread) next = Math.min(next, this.nextReadAt(now));
    }
    if (Number.isFinite(next)) await this.schedule(next, replace);
  }

  sync(): Promise<void> {
    return this.storage.sync();
  }
}
