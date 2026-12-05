import type { Message } from "grammy/types";
import { getBabbleMode } from "./storage";

export const HISTORY_TTL_MS = 24 * 60 * 60 * 1000;
export const NOTE_TTL_MS = 30 * HISTORY_TTL_MS;
export const READER_INTERVAL_MS = 20 * 60 * 1000;
const MAX_READER_BATCHES = 72;
const MAX_BATCH_MESSAGES = 240;
const MAX_BATCH_TEXT = 32_000;
const MAX_HISTORY_PAGE = 6;
const MAX_NOTES = 200;
const MAX_WAKE_AGE_MS = 45 * 60 * 1000;
const MIN_WAKE_INTERVAL_MS = 60 * 60 * 1000;
const MAX_WAKES_PER_DAY = 6;

export type MemoryMode = "off" | "on" | "proactive";
export type MemoryAction = MemoryMode | "clear";
export type MemoryInput = { topic: number; author: string; text: string };
export type HistoryMessage = MemoryInput & { message_id: number };
export type HistoryQuery = { message_id?: number; before_id?: number; query?: string };
export type MemoryContext = { revision: number; recent: HistoryMessage[]; notes: string[] };
export type MemoryNote = { key: string; text: string; source_id: number };
export type ReaderResult = { notes: MemoryNote[]; wake?: { message_id: number; reason: string } };

type Row = HistoryMessage & { saved_at: number };
type State = { mode: MemoryMode; chatId: number; revision: number };
type Cursor = { time: number; id: number };
type Daily = { day: number; batches: number; wakes: number; lastWake?: number };
export type ReaderBatch = { state: State; messages: Row[]; mayWake: boolean };

const STATE = "babble:memory:state:v1";
const CURSOR = "babble:memory:cursor:v1";
const DAILY = "babble:memory:daily:v1";

const PRIVATE_ENTITY = new Set(["url", "text_link", "email", "phone_number", "code", "pre", "spoiler"]);
const PRIVATE_TEXT = /https?:\/\/|tg:\/\/|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\d(?:[ ()-]*\d){8,}/iu;
const scrub = (text: string) => text.replace(/[\s\x00-\x1f]+/gu, " ").trim();
const normalize = (text: string) => text.toLowerCase().replace(/ё/gu, "е");

export function memoryInput(message: Message): MemoryInput | undefined {
  if (message.has_protected_content || message.forward_origin || message.via_bot) return;
  const entities = message.text === undefined ? message.caption_entities : message.entities;
  if (entities?.some(({ type }) => PRIVATE_ENTITY.has(type) || type === "bot_command")) return;
  const raw = message.text ?? message.caption;
  if (!raw || PRIVATE_TEXT.test(raw)) return;
  const text = scrub(raw).slice(0, 500);
  if (text) return {
    topic: message.is_topic_message ? (message.message_thread_id ?? 0) : 0,
    author: scrub(message.from?.first_name ?? "").slice(0, 60), text,
  };
}

const dayFor = (now: number) => Math.floor(now / HISTORY_TTL_MS);
const messageColumns = "message_id, topic, author, text";

export class ChatMemory {
  private storage: DurableObjectStorage;
  private alarmAt?: number;

  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS babble_history (
        message_id INTEGER PRIMARY KEY, topic INTEGER NOT NULL, author TEXT NOT NULL,
        text TEXT NOT NULL, search TEXT NOT NULL, saved_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS babble_notes (
        topic INTEGER NOT NULL, key TEXT NOT NULL, text TEXT NOT NULL,
        source_id INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        PRIMARY KEY (topic, key)
      ) WITHOUT ROWID;
    `);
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
      this.invalidate();
      return state?.mode ?? "off";
    }
    if (state?.mode !== action) {
      this.storage.kv.put(STATE, { chatId, mode: action, revision: (state?.revision ?? 0) + 1 });
    }
    return action;
  }

  record(id: number, input: MemoryInput, savedAt: number): boolean {
    if (!this.active()) return false;
    this.storage.sql.exec(
      "INSERT OR IGNORE INTO babble_history VALUES (?, ?, ?, ?, ?, ?)",
      id, input.topic, input.author, input.text, normalize(input.text), savedAt,
    );
    return true;
  }

  context(topic: number, beforeId: number, request: string): MemoryContext | undefined {
    const state = this.active();
    if (!state) return;
    const now = Date.now();
    const { sql } = this.storage;
    const recent = sql.exec<HistoryMessage>(`
      SELECT ${messageColumns} FROM babble_history
      WHERE topic = ? AND message_id < ? AND saved_at > ? ORDER BY message_id DESC LIMIT 4
    `, topic, beforeId, now - HISTORY_TTL_MS).toArray().reverse();
    const words = new Set(normalize(request).match(/[\p{L}\p{N}]{3,}/gu)?.slice(0, 30));
    const candidates = sql.exec<{ topic: number; key: string; text: string }>(`
      SELECT topic, key, text FROM babble_notes WHERE expires_at > ? ORDER BY expires_at DESC LIMIT ?
    `, now, MAX_NOTES).toArray();
    const notes = candidates.map((note) => {
      const matches = normalize(`${note.key} ${note.text}`).match(/[\p{L}\p{N}]{3,}/gu)?.filter((w) => words.has(w)).length ?? 0;
      return { text: note.text, matches, sameTopic: note.topic === topic };
    }).filter(({ sameTopic, matches }) => sameTopic || matches > 0)
      .sort((a, b) => b.matches - a.matches || Number(b.sameTopic) - Number(a.sameTopic))
      .slice(0, 4).map(({ text }) => text);
    return { revision: state.revision, recent, notes };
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
    return saved?.day === day ? saved : { day, batches: 0, wakes: 0, lastWake: saved?.lastWake };
  }

  private mayWake(state: State, daily: Daily, now: number): boolean {
    return state.mode === "proactive" && daily.wakes < MAX_WAKES_PER_DAY &&
      now - (daily.lastWake ?? -Infinity) >= MIN_WAKE_INTERVAL_MS;
  }

  takeBatch(now: number): ReaderBatch | undefined {
    const state = this.active();
    const daily = this.daily(now);
    if (!state || daily.batches >= MAX_READER_BATCHES) return;
    const cursor = this.cursor();
    // Arrival time, not Telegram IDs, handles updates delivered out of order.
    // Leave the current millisecond open so later appends cannot slip behind the cursor.
    const candidates = this.storage.sql.exec<Row>(`
      SELECT ${messageColumns}, saved_at FROM babble_history
      WHERE (saved_at, message_id) > (?, ?) AND saved_at > ? AND saved_at < ?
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
    return { state, messages, mayWake: this.mayWake(state, daily, now) };
  }

  accept(batch: ReaderBatch, result: ReaderResult, now: number): Row | undefined {
    const state = this.current(batch.state.revision);
    if (!state) return;
    const sources = new Map(batch.messages.map((row) => [row.message_id, row]));
    const { sql, kv } = this.storage;
    for (const note of result.notes) {
      const source = sources.get(note.source_id);
      const key = normalize(scrub(note.key)).slice(0, 60);
      const text = scrub(note.text).slice(0, 240);
      if (!source || !key || !text || PRIVATE_TEXT.test(`${key} ${text}`)) continue;
      sql.exec(`
        INSERT INTO babble_notes VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (topic, key) DO UPDATE SET text = excluded.text, source_id = excluded.source_id,
          expires_at = excluded.expires_at
      `, source.topic, key, text, source.message_id, now + NOTE_TTL_MS);
    }
    if (result.notes.length) sql.exec(`
      DELETE FROM babble_notes WHERE (topic, key) IN (
        SELECT topic, key FROM babble_notes ORDER BY expires_at DESC, topic, key LIMIT -1 OFFSET ?
      )
    `, MAX_NOTES);
    const daily = this.daily(now);
    const target = result.wake && sources.get(result.wake.message_id);
    if (!target || !batch.mayWake || now - target.saved_at > MAX_WAKE_AGE_MS || !this.mayWake(state, daily, now)) return;
    kv.put(DAILY, { ...daily, lastWake: now, wakes: daily.wakes + 1 });
    return target;
  }

  startAlarm(now: number): void {
    this.alarmAt = undefined;
    const { sql } = this.storage;
    sql.exec("DELETE FROM babble_history WHERE saved_at <= ?", now - HISTORY_TTL_MS);
    sql.exec("DELETE FROM babble_notes WHERE expires_at <= ?", now);
  }

  async schedule(at: number): Promise<void> {
    if (this.alarmAt !== undefined && this.alarmAt <= at) return;
    const existing = await this.storage.getAlarm();
    if (this.alarmAt !== undefined && this.alarmAt <= at) return;
    if (existing !== null && existing <= at) { this.alarmAt = existing; return; }
    this.alarmAt = at;
    try {
      await this.storage.setAlarm(at);
    } catch (error) {
      this.alarmAt = undefined;
      throw error;
    }
  }

  async planNext(now: number, readerAvailable: boolean): Promise<void> {
    const { sql } = this.storage;
    const history = sql.exec<{ oldest: number | null }>("SELECT MIN(saved_at) AS oldest FROM babble_history").one().oldest;
    const notes = sql.exec<{ oldest: number | null }>("SELECT MIN(expires_at) AS oldest FROM babble_notes").one().oldest;
    // Batch cleanup instead of scheduling an alarm for each individual expiration.
    const nextHour = (at: number) => (Math.floor(at / MIN_WAKE_INTERVAL_MS) + 1) * MIN_WAKE_INTERVAL_MS;
    let next = Math.min(history === null ? Infinity : nextHour(history + HISTORY_TTL_MS), notes === null ? Infinity : nextHour(notes));
    if (history !== null && readerAvailable && this.active()) {
      const cursor = this.cursor();
      const unread = sql.exec(`SELECT 1 FROM babble_history WHERE (saved_at, message_id) > (?, ?) LIMIT 1`, cursor.time, cursor.id).toArray().length;
      if (unread) {
        const daily = this.daily(now);
        next = Math.min(next, daily.batches < MAX_READER_BATCHES ? now + READER_INTERVAL_MS : (daily.day + 1) * HISTORY_TTL_MS);
      }
    }
    if (Number.isFinite(next)) await this.schedule(next);
  }

  sync(): Promise<void> {
    return this.storage.sync();
  }
}
