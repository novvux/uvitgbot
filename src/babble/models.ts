import type { Env } from "../types";

/** Fast text model for ordinary chat turns. Media turns stay on the vision model. */
export const DEFAULT_BABBLE_AI_MODEL = "@cf/openai/gpt-oss-20b";
/** Stronger chat model used automatically while the daily neuron budget has headroom. */
export const PREMIUM_BABBLE_AI_MODEL = "@cf/openai/gpt-oss-120b";
/** Gemma remains the image/sticker/video-thumbnail model. */
export const DEFAULT_BABBLE_VISION_MODEL = "@cf/google/gemma-4-26b-a4b-it";

export type BabbleModelProfile = {
  maxTokens: number;
  maxTokensField: "max_tokens" | "max_completion_tokens";
  chatTemplateKwargs?: Record<string, unknown>;
  reasoningEffort?: string;
  vision: boolean;
  /** Some bindings accept `tools` but reject `tool_choice`/`parallel_tool_calls`. */
  toolControl?: boolean;
};

// Workers AI models do not share one completion-parameter shape. Keep the
// differences here instead of spreading model IDs through the prompt code.
const PROFILES: Record<string, BabbleModelProfile> = {
  [DEFAULT_BABBLE_AI_MODEL]: {
    maxTokens: 1024, maxTokensField: "max_tokens", reasoningEffort: "medium", vision: false, toolControl: false,
  },
  [DEFAULT_BABBLE_VISION_MODEL]: {
    maxTokens: 384, maxTokensField: "max_completion_tokens",
    chatTemplateKwargs: { enable_thinking: false }, vision: true,
  },
  // gpt-oss counts hidden reasoning tokens against max_tokens. Medium effort improves
  // answer quality; the larger cap and length-extension retry leave room for both.
  "@cf/openai/gpt-oss-120b": {
    maxTokens: 1024, maxTokensField: "max_tokens", reasoningEffort: "medium", vision: false, toolControl: false,
  },
  "@cf/zai-org/glm-4.7-flash": { maxTokens: 512, maxTokensField: "max_completion_tokens", vision: false },
  "@cf/qwen/qwen3.8-27b": {
    maxTokens: 512, maxTokensField: "max_completion_tokens", reasoningEffort: "low", vision: true,
  },
  "@cf/meta/llama-4-scout-17b-16e-instruct": {
    maxTokens: 512, maxTokensField: "max_completion_tokens", vision: true,
  },
  "@cf/mistralai/mistral-small-3.1-24b-instruct": {
    maxTokens: 512, maxTokensField: "max_completion_tokens", vision: true,
  },
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast": {
    maxTokens: 512, maxTokensField: "max_completion_tokens", vision: false,
  },
};

const FALLBACK_PROFILE: BabbleModelProfile = { maxTokens: 256, maxTokensField: "max_tokens", vision: false };

export function babbleAiModel(override?: string): string | undefined {
  const model = override?.trim() ?? DEFAULT_BABBLE_AI_MODEL;
  return model && model.toLowerCase() !== "off" ? model : undefined;
}

/** Empty defaults to Gemma; "off" disables photo/sticker analysis. */
export function babbleVisionModel(env: Env): string | undefined {
  const configured = env.BABBLE_VISION_MODEL?.trim();
  if (configured?.toLowerCase() === "off") return;
  return configured || DEFAULT_BABBLE_VISION_MODEL;
}

export function babbleModelProfile(model: string): BabbleModelProfile {
  return PROFILES[model] ?? FALLBACK_PROFILE;
}

export function supportsBabbleVision(model?: string): boolean {
  return !!model && babbleModelProfile(model).vision;
}

export function toolSelectionOptions(model: string): Record<string, unknown> {
  const profile = babbleModelProfile(model);
  return profile.toolControl === false ? {} : { tool_choice: "auto", parallel_tool_calls: false };
}

export function modelTokenOptions(model: string, maxTokens?: number): Record<string, unknown> {
  const profile = babbleModelProfile(model);
  const options: Record<string, unknown> = { [profile.maxTokensField]: maxTokens ?? profile.maxTokens };
  if (profile.chatTemplateKwargs) options.chat_template_kwargs = profile.chatTemplateKwargs;
  if (profile.reasoningEffort) options.reasoning_effort = profile.reasoningEffort;
  return options;
}
