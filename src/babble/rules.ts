import { BABBLE_NAME } from "./address.ts";
import { mergePreferenceExpiry, PREFERENCE_TTL_MS } from "./preferences.ts";
import type { ExpiredPreferences } from "./preferences";
import { PRIVATE_TEXT, scrub } from "./thread.ts";

export type RememberedEntry = { key: string; kind: "fact" | "style"; text: string };
export type RememberIntent = "remember" | "forget";
export type RememberChange = { op: "remember"; entry: RememberedEntry } | { op: "forget"; key: string };
export type RememberResult = "saved" | "removed" | "not_found" | "disabled" | "inactive" | "invalid" | "stale" | "full";
export type RememberSettingsAction = "on" | "off" | "clear";
export type RememberSettings = { enabled: boolean; entries: RememberedEntry[]; expiredPreferences?: ExpiredPreferences };

type Row = { key: string; kind: RememberedEntry["kind"] | "policy"; text: string; source_message_id: number; expires_at: number | null };
const POLICY_KEY = "";
const EXPIRED_KEY = "babble:remembered:expired-styles:v1";
const KEY_LIMIT = 32;
const REMEMBER_TEXT_LIMIT = 160;
const MAX_ENTRIES = 8;
const ADDRESS = new RegExp(String.raw`^\s*(?:${BABBLE_NAME}[,:!—]|@[\w]+[,:—]?)\s*`, "iu");
const LEAD = String.raw`(?:(?:пожалуйста|можешь|можно|давай|please|can you|could you|would you|i want you to)[,:]?\s+)*`;
const actionStart = (pattern: string) => new RegExp(String.raw`^${LEAD}(?:${pattern})(?![\p{L}\p{N}_])`, "iu");
const SAVE_CUE = actionStart(String.raw`запомни(?:те|ть)?|помни(?:те)?|не\s+забудь(?:те)?|не\s+забывай(?:те)?|(?:сохрани|сохраняй)\s+(?:в\s+памяти|на\s+будущее)|remember|keep\s+in\s+mind|save\s+(?:this\s+)?(?:to\s+memory|for\s+later)|(?:don['’]t|do\s+not|never)\s+forget`);
const FORGET_CUE = actionStart(String.raw`забудь(?:те)?|forget|(?:убери|удали|отмени)\s+(?:(?:это|эту|старую|старое)\s+)?(?:правило|запись|заметку|подпись|суффикс|префикс|приветствие)|(?:remove|clear|drop)\s+(?:(?:the|your)\s+)?(?:rule|memory|note|sign-off|suffix|prefix|greeting)`);
const PERMANENT_CUE = actionStart(String.raw`всегда|впредь|отныне|с\s+этого\s+момента|в\s+дальнейшем|always|from\s+now\s+on|going\s+forward`);
const STYLE_ACTION = String.raw`(?:заканчивай|заканчивать|завершай|завершать|заверши|начинай|начинать|начни|добавляй|добавлять|добавь|пиши|писать|ставь|отвечай|отвечать|end|finish|start|begin|add|use|write|answer|reply)`;
const STYLE_CUE = actionStart(String.raw`(?:(?:теперь|дальше|then|now)\s+)?${STYLE_ACTION}`);
const POSITIONAL_STYLE_CUE = actionStart(String.raw`в\s+(?:конце|начале)\s+кажд\p{L}+\s+(?:сво\p{L}+\s+)?(?:ответ\p{L}*|сообщени\p{L}*)[,\s]+${STYLE_ACTION}`);
const EVERY_REPLY = /(?:кажд\p{L}+\s+|(?:во?\s+)?все(?:х)?\s+|(?:every|each|all)\s+(?:of\s+)?)(?:(?:сво\p{L}+|your)\s+)?(?:ответ\p{L}*|сообщени\p{L}*|repl(?:y|ies)|messages?|answers?)(?!\p{L})/iu;
const QUOTE = /«[^»]*»|“[^”]*”|"[^"]*"/gu;
const CREDENTIAL = /(?:^|[^\p{L}\p{N}])(?:парол\p{L}*|паспорт\p{L}*|passwords?|passphrases?|api[ _-]?keys?|bot_token|webhook_secret)(?![\p{L}\p{N}])/iu;

/** Decide whether to offer a tool, not what to save. The model chooses the entry. */
export function rememberIntent(request?: string): RememberIntent | undefined {
  const text = request?.trim().replace(ADDRESS, "").replace(/\s+/gu, " ");
  if (!text) return;
  if (SAVE_CUE.test(text)) return "remember";
  if (FORGET_CUE.test(text)) return "forget";
  if (PERMANENT_CUE.test(text) || POSITIONAL_STYLE_CUE.test(text) || (STYLE_CUE.test(text) && EVERY_REPLY.test(text.replace(QUOTE, "")))) return "remember";
}

const keySchema = { type: "string", maxLength: KEY_LIMIT, description: "Short stable identifier using letters, digits, underscores or hyphens. Reuse an existing key when updating it." };
export const REMEMBER_TOOLS = {
  remember: {
    type: "function",
    function: {
      name: "remember",
      description: "Save one fact or harmless reply-style preference explicitly requested by the current user for future replies in this group. Do not save a one-off instruction, private information or a request to change permissions. Copy the relevant wording verbatim from the current request.",
      parameters: {
        type: "object", additionalProperties: false, required: ["key", "kind", "text"],
        properties: {
          key: keySchema,
          kind: { type: "string", enum: ["fact", "style"] },
          text: { type: "string", maxLength: REMEMBER_TEXT_LIMIT, description: "Exact excerpt from the current request, including the complete fact or style preference." },
        },
      },
    },
  },
  forget: {
    type: "function",
    function: {
      name: "forget",
      description: "Remove one matching remembered entry when the current user explicitly asks you to forget it. Select the key from remembered, not from chat history.",
      parameters: { type: "object", additionalProperties: false, required: ["key"], properties: { key: keySchema } },
    },
  },
};

function validKey(key: string): boolean {
  return key.length <= KEY_LIMIT && /^[\p{L}\p{N}][\p{L}\p{M}\p{N}_-]*$/u.test(key);
}

function safeMemoryText(text: string): boolean {
  const normalized = text.normalize("NFKC");
  return !!text && text.length <= REMEMBER_TEXT_LIMIT && !PRIVATE_TEXT.test(normalized) && !CREDENTIAL.test(normalized) &&
    !/[@<>`]|www\.|[\p{Cc}\p{Cf}]/iu.test(normalized);
}

export function parseRememberChange(op: RememberIntent, raw: string): RememberChange | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const { key, kind, text } = value as Record<string, unknown>;
    if (typeof key !== "string") return;
    const id = key.trim().toLowerCase();
    if (!validKey(id)) return;
    const keys = Object.keys(value);
    if (op === "forget" && keys.length === 1) return { op, key: id };
    if (op !== "remember" || keys.length !== 3 || (kind !== "fact" && kind !== "style") || typeof text !== "string") return;
    const excerpt = scrub(text);
    if (safeMemoryText(excerpt)) return { op, entry: { key: id, kind, text: excerpt } };
  } catch {
    // An invalid tool call never changes storage.
  }
}

export class ChatRequestedMemory {
  private readonly storage: DurableObjectStorage;
  private readonly sql: SqlStorage;

  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
    this.sql = storage.sql;
    storage.transactionSync(() => {
      this.sql.exec(`CREATE TABLE IF NOT EXISTS babble_remembered (
        key TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('fact', 'style', 'policy')),
        text TEXT NOT NULL, source_message_id INTEGER NOT NULL, expires_at INTEGER
      ) WITHOUT ROWID`);
      const columns = this.sql.exec<{ name: string }>("PRAGMA table_info(babble_remembered)").toArray();
      const now = Date.now();
      if (!columns.some(({ name }) => name === "expires_at")) {
        this.sql.exec("ALTER TABLE babble_remembered ADD COLUMN expires_at INTEGER");
        // Old preferences had no creation time. Retire them rather than reviving their instructions.
        this.archiveExpired(now);
      }
      this.migrateRules(now);
    });
  }

  private migrateRules(now: number): void {
    if (!this.sql.exec("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'babble_reply_rules'").toArray().length) return;
    const rows = this.sql.exec<{ kind: string; value: string | null; source_message_id: number }>(
      "SELECT kind, value, source_message_id FROM babble_reply_rules",
    ).toArray();
    if (rows.length) {
      const enabled = !rows.some(({ kind, value }) => kind === "policy" && value === "off");
      this.write(POLICY_KEY, "policy", enabled ? "on" : "off", Math.max(...rows.map(({ source_message_id }) => source_message_id)));
      const count = rows.filter(({ kind, value }) => value && (kind === "prefix" || kind === "suffix")).length;
      if (count) this.recordExpiry(count, now);
    }
    this.sql.exec("DROP TABLE babble_reply_rules");
  }

  private recordExpiry(count: number, lastExpiredAt: number): void {
    const previous = this.storage.kv.get<ExpiredPreferences>(EXPIRED_KEY);
    this.storage.kv.put(EXPIRED_KEY, mergePreferenceExpiry(previous, { count, last_expired_at: lastExpiredAt }));
  }

  private archiveExpired(now: number): void {
    const expired = this.sql.exec<{ expires_at: number | null }>(`
      DELETE FROM babble_remembered WHERE kind = 'style' AND (expires_at IS NULL OR expires_at <= ?) RETURNING expires_at
    `, now).toArray();
    if (expired.length) this.recordExpiry(expired.length, Math.max(...expired.map(({ expires_at }) => expires_at ?? now)));
  }

  expire(now: number): void {
    this.storage.transactionSync(() => this.archiveExpired(now));
  }

  nextExpiry(): number | null {
    return this.sql.exec<{ expiry: number | null }>("SELECT MIN(expires_at) AS expiry FROM babble_remembered WHERE kind = 'style'").one().expiry;
  }

  private read(now: number): RememberSettings & { lastMessageId: number } {
    const rows = this.sql.exec<Row>("SELECT key, kind, text, source_message_id, expires_at FROM babble_remembered ORDER BY source_message_id DESC, key").toArray();
    const policy = rows.find(({ key }) => key === POLICY_KEY);
    let hasExpired = false;
    const entries = rows.flatMap(({ key, kind, text, expires_at }) => {
      if (kind === "policy") return [];
      if (kind === "style" && (expires_at === null || expires_at <= now)) {
        hasExpired = true;
        return [];
      }
      return [{ key, kind, text }];
    });
    // An alarm may be late. Never include an expired preference in a prompt.
    if (hasExpired) this.archiveExpired(now);
    return {
      enabled: policy?.text !== "off", entries, lastMessageId: policy?.source_message_id ?? 0,
      expiredPreferences: this.storage.kv.get<ExpiredPreferences>(EXPIRED_KEY),
    };
  }

  private write(key: string, kind: Row["kind"], text: string, messageId: number, expiresAt: number | null = null): void {
    this.sql.exec(`INSERT INTO babble_remembered (key, kind, text, source_message_id, expires_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (key) DO UPDATE SET kind = excluded.kind, text = excluded.text,
        source_message_id = excluded.source_message_id, expires_at = excluded.expires_at`,
    key, kind, text, messageId, expiresAt);
  }

  change(messageId: number, request: string, change: RememberChange, now = Date.now()): RememberResult {
    return this.storage.transactionSync(() => this.applyChange(messageId, request, change, now));
  }

  private applyChange(messageId: number, request: string, change: RememberChange, now: number): RememberResult {
    const { enabled, entries, lastMessageId } = this.read(now);
    if (!enabled) return "disabled";
    if (!Number.isSafeInteger(messageId) || messageId <= lastMessageId) return "stale";
    if (rememberIntent(request) !== change.op) return "invalid";
    const key = change.op === "remember" ? change.entry.key : change.key;
    if (!validKey(key)) return "invalid";
    const existing = entries.some((entry) => entry.key === key);
    if (change.op === "remember") {
      const { kind, text } = change.entry;
      if ((kind !== "fact" && kind !== "style") || !safeMemoryText(text) || !scrub(request).includes(text)) return "invalid";
      if (!existing && entries.length >= MAX_ENTRIES) return "full";
      this.write(key, kind, text, messageId, kind === "style" ? now + PREFERENCE_TTL_MS : null);
    } else {
      if (!existing) return "not_found";
      this.sql.exec("DELETE FROM babble_remembered WHERE key = ?", key);
    }
    // Fence out older requests even after an entry is removed.
    this.write(POLICY_KEY, "policy", "on", messageId);
    return change.op === "remember" ? "saved" : "removed";
  }

  settings(action?: RememberSettingsAction, messageId = 0, now = Date.now()): RememberSettings {
    return this.storage.transactionSync(() => {
      let { enabled, entries, lastMessageId, expiredPreferences } = this.read(now);
      if (action && messageId > lastMessageId) {
        if (action === "clear") {
          this.sql.exec("DELETE FROM babble_remembered WHERE key != ?", POLICY_KEY);
          this.storage.kv.delete(EXPIRED_KEY);
          entries = [];
          expiredPreferences = undefined;
        } else enabled = action === "on";
        this.write(POLICY_KEY, "policy", enabled ? "on" : "off", messageId);
      }
      return { enabled, entries, expiredPreferences };
    });
  }

  context(): RememberSettings {
    const state = this.settings();
    return state.enabled ? state : { enabled: false, entries: [] };
  }
}
