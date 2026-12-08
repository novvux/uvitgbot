import { PREFERENCE_TTL_MS } from "./preferences.ts";
import { PRIVATE_TEXT, scrub } from "./thread.ts";
import type { HistoryMessage } from "./thread";

export const PROFILE_BATCH_LIMIT = 6;
export const PROFILE_TEXT_LIMIT = 120;
export const PROFILE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PROFILE_FACTS = 600;
const REPLY_PREFERENCE_SCHEMA = "babble:profiles:reply-preference-ttl:v1";
const SELF_REPORT = {
  interest: /^(?:я (?:увлекаюсь|интересуюсь|люблю|играю в|занимаюсь|коллекционирую)|мне нрав(?:ится|ятся)|i (?:like|love|enjoy|play|collect|am (?:into|interested in))|i['’]m (?:into|interested in)|my hobb(?:y is|ies are))\s/iu,
  project: /^(?:я (?:работаю над|занимаюсь|помогаю с|поддерживаю|веду|делаю|разрабатываю|тестирую|пишу|собираю)|i (?:work on|am (?:working on|building)|maintain|help with|build|develop|test|write)|i['’]m (?:working on|building))\s/iu,
  reply_preference: /^(?:мне (?:удобнее|нравится|нравятся|лучше)|я предпочитаю|i prefer|my preference is)\s/iu,
};
const QUOTED_TEXT = /["«»„“”]/u;
const PRIVATE_DETAIL = /@|(?:^|[^\p{L}])(?:паспорт\p{L}*|телефон\p{L}*|адрес\p{L}*|парол\p{L}*|диагноз\p{L}*|здоровь\p{L}*|зарплат\p{L}*|религи\p{L}*|политик\p{L}*|passport|phone|address|passwords?|diagnos\p{L}*|health|salary|religio\p{L}*|politic\p{L}*)(?!\p{L})/iu;

type ProfileKind = keyof typeof SELF_REPORT;
export type ProfileFact = { kind: ProfileKind; text: string };
export type ProfileObservation = ProfileFact & { sourceId: number };
export type ProfileContext = { facts: ProfileFact[]; settingId: number; expiredReplyPreference?: true };
type Preference = { enabled: boolean; messageId: number };
const preferenceKey = (authorId: number) => `babble:profile:preference:v1:${authorId}`;

export function parseProfileObservations(input: unknown): ProfileObservation[] {
  if (!Array.isArray(input)) return [];
  const result: ProfileObservation[] = [];
  for (const entry of input.slice(0, PROFILE_BATCH_LIMIT)) {
    if (!entry || typeof entry !== "object") continue;
    const { source_id, kind, text } = entry as { source_id?: unknown; kind?: unknown; text?: unknown };
    if (typeof source_id !== "number" || !Number.isSafeInteger(source_id) || source_id <= 0 || typeof text !== "string") continue;
    if (kind !== "interest" && kind !== "project" && kind !== "reply_preference") continue;
    const excerpt = scrub(text);
    if (excerpt.length > PROFILE_TEXT_LIMIT || !SELF_REPORT[kind].test(excerpt) ||
        PRIVATE_TEXT.test(excerpt) || PRIVATE_DETAIL.test(excerpt)) continue;
    result.push({ sourceId: source_id, kind, text: excerpt });
  }
  return result;
}

/** Sourced, short-lived member context; a store belongs to exactly one chat. */
export class ChatProfiles {
  readonly retentionChanged: boolean;
  private readonly storage: DurableObjectStorage;

  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS babble_profiles (
        user_id INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
        source_id INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, kind)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS babble_profiles_expiry ON babble_profiles (expires_at);
    `);
    this.retentionChanged = !storage.kv.get(REPLY_PREFERENCE_SCHEMA) && storage.transactionSync(() => {
      // Legacy preferences used the same 30-day clock as profile facts; recover their original save time.
      const changed = storage.sql.exec("UPDATE babble_profiles SET expires_at = expires_at - ? WHERE kind = 'reply_preference'",
        PROFILE_TTL_MS - PREFERENCE_TTL_MS).rowsWritten > 0;
      if (changed) this.expire(Date.now());
      storage.kv.put(REPLY_PREFERENCE_SCHEMA, true);
      return changed;
    });
  }

  forSpeaker(authorId: number, now: number): ProfileContext | undefined {
    const entries = this.storage.sql.exec<ProfileFact>(`
      SELECT kind, CASE WHEN expires_at > ? THEN text ELSE '' END AS text FROM babble_profiles
      WHERE user_id = ? AND (expires_at > ? OR kind = 'reply_preference') ORDER BY kind
    `, now, authorId, now).toArray();
    if (entries.length) {
      const preference = this.storage.kv.get<Preference>(preferenceKey(authorId));
      if (preference?.enabled !== false) return {
        facts: entries.filter(({ text }) => text),
        settingId: preference?.messageId ?? 0,
        expiredReplyPreference: entries.some(({ kind, text }) => kind === "reply_preference" && !text) || undefined,
      };
    }
  }

  isCurrent(authorId: number, settingId: number): boolean {
    const preference = this.storage.kv.get<Preference>(preferenceKey(authorId));
    return preference?.enabled !== false && (preference?.messageId ?? 0) === settingId;
  }

  learn(observations: readonly ProfileObservation[], sources: ReadonlyMap<number, HistoryMessage>, now: number): void {
    const { kv, sql } = this.storage;
    let saved = false;
    for (const { sourceId, kind, text } of observations) {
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
      const row = sql.exec(`
        INSERT INTO babble_profiles (user_id, kind, text, source_id, expires_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (user_id, kind) DO UPDATE SET text = excluded.text, source_id = excluded.source_id, expires_at = excluded.expires_at
        WHERE excluded.source_id > babble_profiles.source_id
      `, authorId, kind, text, sourceId, now + (kind === "reply_preference" ? PREFERENCE_TTL_MS : PROFILE_TTL_MS));
      saved ||= row.rowsWritten > 0;
    }
    if (saved) sql.exec(`
      DELETE FROM babble_profiles WHERE (user_id, kind) IN (
        SELECT user_id, kind FROM babble_profiles ORDER BY expires_at DESC, user_id DESC, kind DESC LIMIT -1 OFFSET ?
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
