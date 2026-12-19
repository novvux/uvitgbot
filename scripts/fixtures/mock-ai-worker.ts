import worker, { ChatActivity as AppChatActivity } from "../../src/index";
import { ChatMemory, HISTORY_TTL_MS, MAX_NOTES } from "../../src/babble/memory";
import { DEFAULT_BABBLE_AI_MODEL, DEFAULT_BABBLE_VISION_MODEL } from "../../src/babble/models.ts";
import { BABBLE_USAGE_DO, BABBLE_USAGE_KEY, dayNumber } from "../../src/babble/usage";
import type { Env } from "../../src/types";

export { DailyPhoto } from "../../src/index";

// Only the test worker rewrites the fixed GitHub origin. Production always uses HTTPS to GitHub.
const fetchUpstream = globalThis.fetch;
let githubMockOrigin: string | undefined;
globalThis.fetch = (input, init) => {
  if (typeof input === "string" && input.startsWith("https://raw.githubusercontent.com/")) {
    if (!githubMockOrigin) throw new Error("Missing GitHub mock");
    return fetchUpstream(`${githubMockOrigin}/test/github${new URL(input).pathname}`, init);
  }
  return fetchUpstream(input, init);
};

function mockAi(env: Env): Ai {
  const binding = {
    async run(model: string, input: unknown) {
      if ((this as unknown) !== binding) throw new Error("AI binding method lost its receiver");
      const response = await fetch(`${env.TELEGRAM_API_ROOT}/test/ai`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, input }),
      });
      if (!response.ok) throw new Error(`${response.headers.get("x-test-ai-code") ?? response.status}: mock inference error`);
      return response.json();
    },
  };
  return binding as unknown as Ai;
}

export class ChatActivity extends AppChatActivity {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, { ...env, AI: mockAi(env), BABBLE_AI_MODEL: DEFAULT_BABBLE_AI_MODEL, BABBLE_VISION_MODEL: DEFAULT_BABBLE_VISION_MODEL, BABBLE_VIDEO_MODEL: "on" });
  }

  testAlarmTime(): Promise<number | null> {
    return this.ctx.storage.getAlarm();
  }

  testSetDailyNeurons(neurons: number): number {
    const { kv } = this.ctx.storage;
    kv.delete(BABBLE_USAGE_KEY);
    if (neurons > 0) kv.put(BABBLE_USAGE_KEY, { day: dayNumber(), neurons });
    return this.babbleDailyNeurons();
  }

  async runTestAlarm(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await super.alarm();
  }

  testLegacyActivity(userId: number): void {
    const { sql } = this.ctx.storage;
    sql.exec(`
      DROP TABLE activity;
      CREATE TABLE activity (user_id INTEGER PRIMARY KEY, name TEXT NOT NULL, message_count INTEGER NOT NULL, last_message_id INTEGER NOT NULL);
      INSERT INTO activity VALUES (?, '@legacy_handle', 7, 1);
    `, userId);
    new AppChatActivity(this.ctx, this.env);
  }

  testActivity() {
    return this.ctx.storage.sql.exec("SELECT user_id, name, username, message_count FROM activity ORDER BY user_id").toArray();
  }

  testLegacyHistoryUpgrade(): void {
    const { storage } = this.ctx;
    storage.sql.exec(`
      ALTER TABLE babble_history DROP COLUMN kind;
      ALTER TABLE babble_history DROP COLUMN reply_to_id;
      ALTER TABLE babble_history DROP COLUMN author_id;
      ALTER TABLE babble_history DROP COLUMN sent_at;
    `);
    new ChatMemory(storage);
  }

  testNotes() {
    return this.ctx.storage.sql.exec<{ key: string; source_id: number; expires_at: number }>(
      "SELECT key, source_id, expires_at FROM babble_notes ORDER BY key",
    ).toArray();
  }

  testLearnedStyle(expire = false) {
    const { kv } = this.ctx.storage;
    const key = "babble:style:v1";
    const state = kv.get<{ active: Record<string, { expiresAt: number }> }>(key);
    if (state && expire) {
      for (const entry of Object.values(state.active)) entry.expiresAt = Date.now() - 1000;
      kv.put(key, state);
    }
    return state ?? null;
  }

  testProfiles(expireUserId?: number, expireReplyPreference = false) {
    const { sql } = this.ctx.storage;
    if (expireUserId !== undefined) {
      sql.exec(`UPDATE babble_profiles SET expires_at = ? WHERE user_id = ? AND (? = 0 OR kind = 'reply_preference')`,
        Date.now() - 1000, expireUserId, Number(expireReplyPreference));
    }
    return sql.exec("SELECT user_id, kind, text, source_id, expires_at FROM babble_profiles ORDER BY user_id, kind").toArray();
  }

  testRemembered(expireKey?: string) {
    const { sql } = this.ctx.storage;
    if (expireKey !== undefined) sql.exec("UPDATE babble_remembered SET expires_at = ? WHERE key = ? AND kind = 'style'", Date.now() - 1000, expireKey);
    return sql.exec("SELECT key, kind, text, expires_at FROM babble_remembered WHERE kind != 'policy' ORDER BY key").toArray();
  }

  hasTestTurn(messageId: number): boolean {
    return !!this.ctx.storage.sql.exec("SELECT 1 FROM babble_history WHERE message_id = ?", messageId).toArray().length;
  }

  testLegacyReplyRules(): void {
    this.ctx.storage.sql.exec(`CREATE TABLE babble_reply_rules (
      kind TEXT PRIMARY KEY, value TEXT, source_message_id INTEGER NOT NULL
    ) WITHOUT ROWID; INSERT INTO babble_reply_rules VALUES ('suffix', 'увы', 1), ('policy', 'off', 2);`);
  }

  expireTestNote(key: string): void {
    this.ctx.storage.sql.exec("UPDATE babble_notes SET expires_at = ? WHERE key = ?", Date.now() - 1000, key);
  }

  expireTestHistory(): void {
    this.ctx.storage.sql.exec("UPDATE babble_history SET saved_at = ?", Date.now() - HISTORY_TTL_MS - 1000);
  }

  expireTestStickers(): void {
    this.ctx.storage.sql.exec("UPDATE babble_sticker_cache SET expires_at = ?", Date.now() - 1000);
  }

  testLegacyBabble(mode: string, previous?: string, seedMemory = false) {
    const { kv, sql } = this.ctx.storage;
    kv.delete("babble:mode:v3");
    if (previous) kv.put("babble:mode:v2", previous);
    kv.put("babble:ai:mode:v1", mode);
    const legacyKeys = ["babble:v1", "babble:recent:v1", "babble:ai:usage:v1"];
    for (const key of legacyKeys) kv.put(key, { legacy: true });
    if (seedMemory) {
      const now = Date.now();
      sql.exec(`INSERT INTO babble_history (message_id, topic, author, text, search, saved_at) VALUES
        (1, 0, 'User', 'Expired', 'expired', ?), (2, 0, 'User', 'Recent', 'recent', ?)
      `, now - HISTORY_TTL_MS - 1000, now - 30 * 60_000);
      sql.exec(`WITH RECURSIVE ids(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM ids WHERE id < ?)
        INSERT INTO babble_notes (topic, key, text, source_id, expires_at)
        SELECT 0, 'note-' || id, 'Legacy note', 2, ? + id FROM ids
      `, MAX_NOTES + 10, now + 86_400_000);
      sql.exec("INSERT INTO babble_notes (topic, key, text, source_id, expires_at) VALUES (0, 'expired', 'Expired note', 1, ?)", now - 1000);
    }
    // Run the production constructor against the legacy storage snapshot.
    new AppChatActivity(this.ctx, this.env);
    return {
      remainingKeys: [...legacyKeys, "babble:mode:v2", "babble:ai:mode:v1"].filter((key) => kv.get(key) !== undefined),
      history: sql.exec<{ message_id: number }>("SELECT message_id FROM babble_history ORDER BY message_id").toArray().map(({ message_id }) => message_id),
      notes: sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM babble_notes").one().count,
    };
  }
}

export default {
  async fetch(request: Request, env: Env, execution: ExecutionContext) {
    const path = new URL(request.url).pathname;
    if (["/test/legacy", "/test/memory-alarm", "/test/next-alarm", "/test/expire-history", "/test/legacy-history", "/test/notes",
      "/test/expire-note", "/test/expire-stickers", "/test/profiles", "/test/legacy-rules", "/test/remembered", "/test/history-row",
      "/test/learned-style", "/test/legacy-activity", "/test/activity", "/test/ai-usage"].includes(path)) {
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) return new Response(null, { status: 403 });
      const { chatId, mode, previous, seedMemory, key, expireUserId, expireReplyPreference, expireStyle, expireKey, messageId, userId, set, add } = await request.json<{
        chatId: number; mode: string; previous?: string; seedMemory?: boolean; key: string; messageId: number; userId: number;
        expireUserId?: number; expireReplyPreference?: boolean; expireStyle?: boolean; expireKey?: string; set?: number; add?: number;
      }>();
      const namespace = env.CHAT_ACTIVITY as DurableObjectNamespace<ChatActivity>;
      if (path === "/test/ai-usage") {
        const usage = namespace.getByName(BABBLE_USAGE_DO);
        if (typeof set === "number") return Response.json({ neurons: await usage.testSetDailyNeurons(set) });
        if (typeof add === "number") return Response.json({ neurons: await usage.recordBabbleNeurons(add) });
        return Response.json({ neurons: await usage.babbleDailyNeurons() });
      }
      const activity = namespace.getByName(String(chatId));
      if (path === "/test/legacy") return Response.json(await activity.testLegacyBabble(mode, previous, seedMemory));
      else if (path === "/test/memory-alarm") await activity.runTestAlarm();
      else if (path === "/test/next-alarm") return Response.json(await activity.testAlarmTime());
      else if (path === "/test/legacy-history") await activity.testLegacyHistoryUpgrade();
      else if (path === "/test/legacy-activity") await activity.testLegacyActivity(userId);
      else if (path === "/test/activity") return Response.json(await activity.testActivity());
      else if (path === "/test/legacy-rules") await activity.testLegacyReplyRules();
      else if (path === "/test/notes") return Response.json(await activity.testNotes());
      else if (path === "/test/learned-style") return Response.json(await activity.testLearnedStyle(expireStyle));
      else if (path === "/test/profiles") return Response.json(await activity.testProfiles(expireUserId, expireReplyPreference));
      else if (path === "/test/remembered") return Response.json(await activity.testRemembered(expireKey));
      else if (path === "/test/history-row") return Response.json(await activity.hasTestTurn(messageId));
      else if (path === "/test/expire-note") await activity.expireTestNote(key);
      else if (path === "/test/expire-stickers") await activity.expireTestStickers();
      else await activity.expireTestHistory();
      return new Response();
    }
    githubMockOrigin = env.TELEGRAM_API_ROOT;
    const setup = request.headers.get("x-test-ai-setup");
    return worker.fetch(request, {
      ...env,
      AI: setup === "missing" ? undefined : mockAi(env),
      BABBLE_AI_MODEL: setup === "disabled" ? "off" : setup === "text-only" ? "@cf/meta/llama-3.2-3b-instruct" : DEFAULT_BABBLE_AI_MODEL,
      BABBLE_VISION_MODEL: setup === "vision-off" ? "off" : DEFAULT_BABBLE_VISION_MODEL,
      BABBLE_VIDEO_MODEL: setup === "video-off" ? "off" : "on",
    }, execution);
  },
};
