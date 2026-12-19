import { PREFERENCE_TTL_MS } from "./preferences.ts";
import { PRIVATE_TEXT, scrub } from "./thread.ts";
import type { HistoryMessage } from "./thread.ts";

export const PROFILE_BATCH_LIMIT = 6;
export const PROFILE_TEXT_LIMIT = 160;
export const PROFILE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const MAX_PROFILE_FACTS_PER_USER = 8;
const MAX_PROFILE_FACTS = 2_000;
const REPLY_PREFERENCE_SCHEMA = "babble:profiles:reply-preference-ttl:v1";
// The subject is always the author of the source message. These patterns only decide
// whether a short excerpt is a first-person self-report, not who it describes.
const END = String.raw`(?=\s|[.,;:!?]|$)`;
const SELF_REPORT = {
  interest: new RegExp(`^(?:я\\s+)?(?:увлекаюсь|интересуюсь|люблю|играю\\s+в|занимаюсь|коллекционирую|читаю|смотрю|слушаю|рисую|фотографирую|путешествую|i\\s+(?:like|love|enjoy|play|collect|am\\s+(?:into|interested\\s+in))|my\\s+hobb(?:y\\s+is|ies\\s+are))${END}`, "iu"),
  project: new RegExp(`^(?:я\\s+)?(?:работаю\\s+над|помогаю\\s+с|поддерживаю|веду|делаю|разрабатываю|тестирую|пишу|собираю|строю|i\\s+(?:work\\s+on|am\\s+(?:working\\s+on|building)|maintain|help\\s+with|build|develop|test|write))${END}`, "iu"),
  reply_preference: new RegExp(`^(?:мне\\s+(?:удобнее|нравится|нравятся|лучше)|я\\s+предпочитаю|i\\s+prefer|my\\s+preference\\s+is)${END}`, "iu"),
  role: new RegExp(`^(?:я\\s+)?(?:работаю|учусь|студент\\p{L}*|разработчик\\p{L}*|инженер\\p{L}*|дизайнер\\p{L}*|учитель\\p{L}*|врач\\p{L}*|i\\s+(?:work\\s+as|am\\s+a|study))${END}`, "iu"),
  skill: new RegExp(`^(?:я\\s+)?(?:умею|знаю|владею|разбираюсь\\s+в|i\\s+(?:can|know|am\\s+good\\s+at))${END}`, "iu"),
  preference: new RegExp(`^(?:я\\s+)?(?:предпочитаю|люблю|не\\s+люблю|выбираю|i\\s+(?:prefer|like|dislike|choose))${END}`, "iu"),
} as const;

const QUOTED_TEXT = /["«»„“”]/u;
const PRIVATE_DETAIL = /@|(?:^|[^\p{L}])(?:паспорт\p{L}*|телефон\p{L}*|адрес\p{L}*|парол\p{L}*|диагноз\p{L}*|здоровь\p{L}*|зарплат\p{L}*|религи\p{L}*|политик\p{L}*|возраст\p{L}*|passport|phone|address|passwords?|diagnos\p{L}*|health|salary|religio\p{L}*|politic\p{L}*|age)(?!\p{L})/iu;

export type ProfileKind = keyof typeof SELF_REPORT;
export type ProfileFact = { kind: ProfileKind; text: string };
export type ProfileObservation = ProfileFact & { sourceId: number; key?: string };
export type ProfileContext = { facts: ProfileFact[]; settingId: number; expiredReplyPreference?: true };
export type RelatedProfile = ProfileContext & { user_id: number };
type Preference = { enabled: boolean; messageId: number };
const preferenceKey = (authorId: number) => `babble:profile:preference:v1:${authorId}`;
const KINDS = new Set<string>(Object.keys(SELF_REPORT));
const KEY_LIMIT = 32;

function validKey(key: string): boolean {
  return key.length <= KEY_LIMIT && /^[\p{L}\p{N}][\p{L}\p{M}\p{N}_-]*$/u.test(key);
}

export function parseProfileObservations(input: unknown): ProfileObservation[] {
  if (!Array.isArray(input)) return [];
  const result: ProfileObservation[] = [];
  for (const entry of input.slice(0, PROFILE_BATCH_LIMIT)) {
    if (!entry || typeof entry !== "object") continue;
    const { source_id, kind, text, key } = entry as { source_id?: unknown; kind?: unknown; text?: unknown; key?: unknown };
    if (typeof source_id !== "number" || !Number.isSafeInteger(source_id) || source_id <= 0 || typeof text !== "string") continue;
    if (typeof kind !== "string" || !KINDS.has(kind)) continue;
    const excerpt = scrub(text);
    if (excerpt.length > PROFILE_TEXT_LIMIT || !SELF_REPORT[kind as ProfileKind].test(excerpt) ||
        PRIVATE_TEXT.test(excerpt) || PRIVATE_DETAIL.test(excerpt)) continue;
    const id = typeof key === "string" ? key.trim().toLowerCase() : kind;
    if (!validKey(id)) continue;
    result.push({ sourceId: source_id, kind: kind as ProfileKind, text: excerpt, key: id });
  }
  return result;
}

/** Sourced, short-lived member context; a store belongs to exactly one chat. */
export class ChatProfiles {
  readonly retentionChanged: boolean;
  private readonly storage: DurableObjectStorage;

  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
    storage.transactionSync(() => this.migrate());
    this.retentionChanged = !storage.kv.get(REPLY_PREFERENCE_SCHEMA) && storage.transactionSync(() => {
      // Legacy preferences used the same 30-day clock as profile facts; recover their original save time.
      const changed = storage.sql.exec("UPDATE babble_profiles SET expires_at = expires_at - ? WHERE kind = 'reply_preference'",
        PROFILE_TTL_MS - PREFERENCE_TTL_MS).rowsWritten > 0;
      if (changed) this.expire(Date.now());
      storage.kv.put(REPLY_PREFERENCE_SCHEMA, true);
      return changed;
    });
  }

  private createTable(): void {
    this.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS babble_profiles (
        user_id INTEGER NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
        source_id INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, key)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS babble_profiles_expiry ON babble_profiles (expires_at);
    `);
  }

  private migrate(): void {
    const { sql } = this.storage;
    const columns = new Set(sql.exec<{ name: string }>("PRAGMA table_info(babble_profiles)").toArray().map(({ name }) => name));
    if (!columns.size) {
      this.createTable();
      return;
    }
    if (columns.has("key")) {
      sql.exec("CREATE INDEX IF NOT EXISTS babble_profiles_expiry ON babble_profiles (expires_at)");
      return;
    }
    // One row per category was the old schema. Preserve those rows as one fact per key.
    sql.exec("DROP INDEX IF EXISTS babble_profiles_expiry");
    sql.exec("ALTER TABLE babble_profiles RENAME TO babble_profiles_legacy");
    this.createTable();
    sql.exec(`
      INSERT INTO babble_profiles (user_id, key, kind, text, source_id, expires_at)
      SELECT user_id, kind, kind, text, source_id, expires_at FROM babble_profiles_legacy
    `);
    sql.exec("DROP TABLE babble_profiles_legacy");
  }

  forSpeaker(authorId: number, now: number): ProfileContext | undefined {
    const entries = this.storage.sql.exec<ProfileFact>(`
      SELECT kind, CASE WHEN expires_at > ? THEN text ELSE '' END AS text FROM babble_profiles
      WHERE user_id = ? AND (expires_at > ? OR kind = 'reply_preference') ORDER BY expires_at DESC, kind
    `, now, authorId, now).toArray();
    if (!entries.length) return;
    const preference = this.storage.kv.get<Preference>(preferenceKey(authorId));
    if (preference?.enabled === false) return;
    const facts = entries.filter(({ text }) => text).slice(0, MAX_PROFILE_FACTS_PER_USER);
    const expiredReplyPreference = entries.some(({ kind, text }) => kind === "reply_preference" && !text) || undefined;
    return { facts, settingId: preference?.messageId ?? 0, expiredReplyPreference };
  }

  forUsers(authorIds: readonly number[], now: number): RelatedProfile[] {
    const result: RelatedProfile[] = [];
    for (const authorId of new Set(authorIds)) {
      if (!Number.isSafeInteger(authorId) || authorId <= 0) continue;
      const context = this.forSpeaker(authorId, now);
      if (context?.facts.length) result.push({ user_id: authorId, ...context });
    }
    return result;
  }

  isCurrent(authorId: number, settingId: number): boolean {
    const preference = this.storage.kv.get<Preference>(preferenceKey(authorId));
    return preference?.enabled !== false && (preference?.messageId ?? 0) === settingId;
  }

  learn(observations: readonly ProfileObservation[], sources: ReadonlyMap<number, HistoryMessage>, now: number): void {
    const { kv, sql } = this.storage;
    let saved = false;
    const affected = new Set<number>();
    for (const { sourceId, kind, text, key } of observations) {
      const source = sources.get(sourceId);
      if (!source || (source.kind !== "user" && source.kind !== "prompt") ||
          source.author_id === null || source.author_id <= 0 || QUOTED_TEXT.test(source.text) ||
          PRIVATE_TEXT.test(source.text) || PRIVATE_DETAIL.test(source.text)) continue;
      const offset = source.text.indexOf(text);
      if (offset < 0 || (offset > 0 && !/[,;.!?…:—]\s*$/u.test(source.text.slice(0, offset))) ||
          /^[\p{L}\p{M}\p{N}]/u.test(source.text.slice(offset + text.length))) continue;
      // The model selects evidence, not a target user. Never use a mentioned user's ID.
      const authorId = source.author_id;
      const preference = kv.get<Preference>(preferenceKey(authorId));
      if (preference && (!preference.enabled || sourceId <= preference.messageId)) continue;
      const id = key ?? kind;
      if (!validKey(id)) continue;
      const row = sql.exec(`
        INSERT INTO babble_profiles (user_id, key, kind, text, source_id, expires_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (user_id, key) DO UPDATE SET kind = excluded.kind, text = excluded.text,
          source_id = excluded.source_id, expires_at = excluded.expires_at
        WHERE excluded.source_id > babble_profiles.source_id
      `, authorId, id, kind, text, sourceId, now + (kind === "reply_preference" ? PREFERENCE_TTL_MS : PROFILE_TTL_MS));
      if (row.rowsWritten > 0) {
        saved = true;
        affected.add(authorId);
      }
    }
    if (!saved) return;
    // Keep a bounded, relevant set per person and for the whole group.
    for (const authorId of affected) {
      sql.exec(`
        DELETE FROM babble_profiles WHERE user_id = ? AND key IN (
          SELECT key FROM babble_profiles WHERE user_id = ?
          ORDER BY expires_at DESC, source_id DESC LIMIT -1 OFFSET ?
        )
      `, authorId, authorId, MAX_PROFILE_FACTS_PER_USER);
    }
    sql.exec(`
      DELETE FROM babble_profiles WHERE (user_id, key) IN (
        SELECT user_id, key FROM babble_profiles ORDER BY expires_at DESC, user_id DESC, key DESC LIMIT -1 OFFSET ?
      )
    `, MAX_PROFILE_FACTS);
  }

  configure(authorId: number, messageId: number, enabled: boolean): boolean {
    const { kv, sql } = this.storage;
    const key = preferenceKey(authorId);
    const previous = kv.get<Preference>(key);
    if (previous && previous.messageId >= messageId) return previous.enabled;
    kv.put(key, { enabled, messageId });
    if (!enabled) sql.exec("DELETE FROM babble_profiles WHERE user_id = ?", authorId);
    return enabled;
  }

  clear(): void {
    // Individual opt-outs survive a group memory reset.
    this.storage.sql.exec("DELETE FROM babble_profiles");
  }

  expire(now: number): void {
    const { sql } = this.storage;
    // Preserve only an empty marker for old reply preferences, never the wording.
    sql.exec("UPDATE babble_profiles SET text = '' WHERE expires_at <= ? AND kind = 'reply_preference' AND text != ''", now);
    sql.exec("DELETE FROM babble_profiles WHERE expires_at <= ? AND kind != 'reply_preference'", now);
  }

  nextExpiry(): number | null {
    return this.storage.sql.exec<{ oldest: number | null }>("SELECT MIN(expires_at) AS oldest FROM babble_profiles WHERE text != ''").one().oldest;
  }
}
