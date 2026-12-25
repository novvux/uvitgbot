import type { Env } from "../types";
import { babbleAiModel, DEFAULT_BABBLE_AI_MODEL, PREMIUM_BABBLE_AI_MODEL } from "./models.ts";

export type AiUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
};

type Price = { input: number; output: number };
type UsageStore = {
  get<T>(key: string): T | undefined;
  put(key: string, value: unknown): void;
};

// Cloudflare Workers AI free tier: 10,000 Neurons per UTC day, shared by all models.
export const FREE_DAILY_NEURONS = 10_000;
// Keep enough reserve for a few final premium replies before downgrading to gpt-oss-20b.
export const PREMIUM_AI_MIN_NEURONS = 2_000;
export const BABBLE_USAGE_DO = "babble:ai:usage";
export const BABBLE_USAGE_KEY = "babble:ai:usage:v2";
const UTC_DAY_MS = 86_400_000;

// Neurons per million tokens. Keep the models used by this bot here so the daily
// free-tier budget can be enforced without asking the dashboard after every call.
const PRICES: Record<string, Price> = {
  "@cf/openai/gpt-oss-20b": { input: 18_182, output: 27_273 },
  "@cf/openai/gpt-oss-120b": { input: 31_818, output: 68_182 },
  "@cf/zai-org/glm-4.7-flash": { input: 5_500, output: 36_400 },
  "@cf/qwen/qwen3-30b-a3b-fp8": { input: 4_625, output: 30_475 },
  "@cf/google/gemma-4-26b-a4b-it": { input: 9_091, output: 27_273 },
  "@cf/meta/llama-4-scout-17b-16e-instruct": { input: 24_545, output: 77_273 },
  "@cf/mistralai/mistral-small-3.1-24b-instruct": { input: 31_876, output: 50_488 },
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast": { input: 26_668, output: 204_805 },
  "@cf/cloudflare/clef-omni": { input: 13_636, output: 0 },
  "@cf/baai/bge-m3": { input: 1_075, output: 0 },
  "@cf/google/embeddinggemma-2": { input: 154, output: 0 },
};

const FALLBACK: Price = { input: 18_182, output: 27_273 };
const IMAGE_INPUT_TOKENS = 1_000;
const MIN_VIDEO_INPUT_TOKENS = 1_000;
const MAX_VIDEO_INPUT_TOKENS = 16_000;
const VIDEO_CHARS_PER_TOKEN = 120;

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function estimateNeurons(model: string, usage: AiUsage): number {
  const price = PRICES[model] ?? FALLBACK;
  const prompt = usage.prompt_tokens ?? 0;
  const completion = usage.completion_tokens ?? 0;
  return (prompt * price.input + completion * price.output) / 1_000_000;
}

function finiteTokens(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function usageFromOutput(output: unknown): AiUsage | undefined {
  if (!output || typeof output !== "object") return;
  const root = output as {
    usage?: unknown;
    result?: { usage?: unknown };
    choices?: { usage?: unknown }[];
  };
  for (const raw of [root.usage, root.result?.usage, root.choices?.[0]?.usage]) {
    if (!raw || typeof raw !== "object") continue;
    const candidate = raw as Record<string, unknown>;
    const prompt = finiteTokens(candidate.prompt_tokens);
    const completion = finiteTokens(candidate.completion_tokens);
    if (prompt !== undefined && completion !== undefined) {
      return { prompt_tokens: prompt, completion_tokens: completion };
    }
  }
}

function inputTokens(value: unknown, key?: string): number {
  if (typeof value === "string") {
    if (value.startsWith("data:image/")) return IMAGE_INPUT_TOKENS;
    if (key === "base64" || value.startsWith("data:video/")) {
      return Math.min(MAX_VIDEO_INPUT_TOKENS, Math.max(MIN_VIDEO_INPUT_TOKENS, Math.ceil(value.length / VIDEO_CHARS_PER_TOKEN)));
    }
    return Math.ceil(value.length / 4);
  }
  if (Array.isArray(value)) return value.reduce<number>((sum, item) => sum + inputTokens(item), 0);
  if (value && typeof value === "object") {
    return Object.entries(value).reduce<number>((sum, [name, item]) => sum + inputTokens(item, name), 0);
  }
  return 0;
}

/** Best-effort usage when the binding omits token counts (notably some vision models). */
export function completionNeuronCost(model: string, input: unknown, output: unknown): number {
  const actual = usageFromOutput(output);
  const usage = actual ?? {
    prompt_tokens: Math.max(1, inputTokens(input)),
    completion_tokens: Math.max(1, inputTokens(output)),
  };
  return estimateNeurons(model, usage);
}

export function dayNumber(now = Date.now()): number {
  return Math.floor(now / UTC_DAY_MS);
}

export function readDailyNeurons(kv: UsageStore, now = Date.now()): number {
  const saved = kv.get<{ day: number; neurons: number }>(BABBLE_USAGE_KEY);
  return saved?.day === dayNumber(now) && Number.isFinite(saved.neurons) && saved.neurons > 0 ? saved.neurons : 0;
}

export function addDailyNeurons(kv: UsageStore, neurons: number, now = Date.now()): number {
  if (!Number.isFinite(neurons) || neurons <= 0) return readDailyNeurons(kv, now);
  const next = readDailyNeurons(kv, now) + neurons;
  kv.put(BABBLE_USAGE_KEY, { day: dayNumber(now), neurons: next });
  return next;
}

/** Choose the stronger text model while the shared free daily quota has headroom. */
export async function resolveBabbleChatModel(env: Env, now = Date.now()): Promise<string | undefined> {
  const fallback = babbleAiModel(env.BABBLE_AI_MODEL);
  if (!fallback || fallback !== DEFAULT_BABBLE_AI_MODEL) return fallback;
  try {
    const used = await env.CHAT_ACTIVITY.getByName(BABBLE_USAGE_DO).babbleDailyNeurons(now);
    return used + PREMIUM_AI_MIN_NEURONS <= FREE_DAILY_NEURONS ? PREMIUM_BABBLE_AI_MODEL : fallback;
  } catch {
    // If usage storage is unavailable, conserve quota with the cheaper default model.
    return fallback;
  }
}

/** Wrap the Workers AI binding so every inference updates the shared daily neuron ledger. */
export function trackedBabbleAi(env: Env, ai: Ai | undefined = env.AI): Ai | undefined {
  if (!ai) return;
  return {
    run: async (model: string, input: unknown, options?: unknown) => {
      // Keep the original binding as the receiver; Workers AI rejects detached calls.
      const binding = ai as unknown as { run: (model: string, input: unknown, options?: unknown) => Promise<unknown> };
      const output = options === undefined ? await binding.run(model, input) : await binding.run(model, input, options);
      try {
        const cost = completionNeuronCost(model, input, output);
        if (cost > 0) await env.CHAT_ACTIVITY.getByName(BABBLE_USAGE_DO).recordBabbleNeurons(cost);
      } catch {
        // Usage accounting is best-effort and must never break an AI reply.
      }
      return output;
    },
  } as unknown as Ai;
}
