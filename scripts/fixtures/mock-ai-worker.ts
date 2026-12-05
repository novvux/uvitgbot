import worker, { ChatActivity as AppChatActivity } from "../../src/index";
import { emptyBabbleModel, trainBabble } from "../../src/babble/markov";
import type { Env } from "../../src/types";

export { DailyPhoto } from "../../src/index";

export class ChatActivity extends AppChatActivity {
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
    if (new URL(request.url).pathname === "/test/legacy") {
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) return new Response(null, { status: 403 });
      const { chatId, mode, samples } = await request.json<{ chatId: number; mode: string; samples: number }>();
      const namespace = env.CHAT_ACTIVITY as DurableObjectNamespace<ChatActivity>;
      await namespace.getByName(String(chatId)).seedLegacyBabble(mode, samples);
      return new Response();
    }
    const mock = {
      async run(model: string, input: unknown) {
        const response = await fetch(`${env.TELEGRAM_API_ROOT}/test/ai`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model, input }),
        });
        if (!response.ok) throw new Error(`${response.headers.get("x-test-ai-code") ?? response.status}: mock inference error`);
        return response.json();
      },
    };
    const setup = request.headers.get("x-test-ai-setup");
    return worker.fetch(request, {
      ...env,
      AI: setup === "missing" ? undefined : mock as Ai,
      BABBLE_AI_MODEL: setup === "disabled" ? "off" : env.BABBLE_AI_MODEL,
    }, execution);
  },
};
