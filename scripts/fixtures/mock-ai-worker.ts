import worker, { ChatActivity as AppChatActivity } from "../../src/index";
import { emptyBabbleModel, trainBabble } from "../../src/babble/markov";
import { ChatMemory, HISTORY_TTL_MS } from "../../src/babble/memory";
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
  return {
    async run(model: string, input: unknown) {
      const response = await fetch(`${env.TELEGRAM_API_ROOT}/test/ai`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, input }),
      });
      if (!response.ok) throw new Error(`${response.headers.get("x-test-ai-code") ?? response.status}: mock inference error`);
      return response.json();
    },
  } as Ai;
}

export class ChatActivity extends AppChatActivity {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, { ...env, AI: mockAi(env) });
  }

  testAlarmTime(): Promise<number | null> {
    return this.ctx.storage.getAlarm();
  }

  async runTestAlarm(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await super.alarm();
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

  expireTestNote(key: string): void {
    this.ctx.storage.sql.exec("UPDATE babble_notes SET expires_at = ? WHERE key = ?", Date.now() - 1000, key);
  }

  expireTestHistory(): void {
    this.ctx.storage.sql.exec("UPDATE babble_history SET saved_at = ?", Date.now() - HISTORY_TTL_MS - 1000);
  }
  seedLegacyBabble(mode: string, samples: number): void {
    const { kv } = this.ctx.storage;
    kv.put("babble:ai:mode:v1", mode);
    if (samples) {
      const model = emptyBabbleModel();
      for (let i = 0; i < samples; i++) trainBabble(model, ["кот", "считает", "облака"]);
      delete model.transitionCount;
      kv.put("babble:v1", model);
    }
  }
}

export default {
  async fetch(request: Request, env: Env, execution: ExecutionContext) {
    const path = new URL(request.url).pathname;
    if (["/test/legacy", "/test/memory-alarm", "/test/next-alarm", "/test/expire-history", "/test/legacy-history", "/test/notes", "/test/expire-note"].includes(path)) {
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) return new Response(null, { status: 403 });
      const { chatId, mode, samples, key } = await request.json<{ chatId: number; mode: string; samples: number; key: string }>();
      const namespace = env.CHAT_ACTIVITY as DurableObjectNamespace<ChatActivity>;
      const activity = namespace.getByName(String(chatId));
      if (path === "/test/legacy") await activity.seedLegacyBabble(mode, samples);
      else if (path === "/test/memory-alarm") await activity.runTestAlarm();
      else if (path === "/test/next-alarm") return Response.json(await activity.testAlarmTime());
      else if (path === "/test/legacy-history") await activity.testLegacyHistoryUpgrade();
      else if (path === "/test/notes") return Response.json(await activity.testNotes());
      else if (path === "/test/expire-note") await activity.expireTestNote(key);
      else await activity.expireTestHistory();
      return new Response();
    }
    githubMockOrigin = env.TELEGRAM_API_ROOT;
    const setup = request.headers.get("x-test-ai-setup");
    return worker.fetch(request, {
      ...env,
      AI: setup === "missing" ? undefined : mockAi(env),
      BABBLE_AI_MODEL: setup === "disabled" ? "off" : setup === "text-only" ? "@cf/meta/llama-3.2-3b-instruct" : env.BABBLE_AI_MODEL,
    }, execution);
  },
};
