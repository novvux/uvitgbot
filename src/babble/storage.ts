import { BABBLE_RECENT_REPLIES, emptyBabbleModel, fingerprint, learnedBabble, trainBabble } from "./markov";
import type { BabbleModel } from "./markov";

export type BabbleMode = "markov" | "ai" | "off";
export type BabbleSetting = BabbleMode | "reset";
export type BabbleSettings = { mode: BabbleMode; samples: number; vision: boolean };
export type BabbleReply = { mode: "markov"; samples: number; text?: string } | { mode: "ai" | "off" };

type Store = DurableObjectStorage["kv"];
type Recent = { fingerprint: number };
const MODE_KEY = "babble:mode:v2";
const VISION_KEY = "babble:vision:v1";
const MODEL_KEY = "babble:v1";
const RECENT_KEY = "babble:recent:v1";
const LEGACY_AI_MODE_KEY = "babble:ai:mode:v1";
const LEGACY_AI_USAGE_KEY = "babble:ai:usage:v1";

export function getBabbleMode(kv: Store): BabbleMode {
  const mode = kv.get<BabbleMode>(MODE_KEY);
  if (mode) return mode;
  // Don't expand question-only AI to mentions/replies without an admin opting in.
  const migrated = kv.get<string>(LEGACY_AI_MODE_KEY) === "all" ? "ai" : kv.get(MODEL_KEY) ? "markov" : "off";
  kv.put(MODE_KEY, migrated);
  kv.delete(LEGACY_AI_USAGE_KEY);
  return migrated;
}

const visionSetting = (kv: Store) => kv.get<boolean>(VISION_KEY) ?? true;

export function configureBabbleVision(kv: Store, enabled?: boolean): { mode: BabbleMode; vision: boolean } {
  if (enabled !== undefined) kv.put(VISION_KEY, enabled);
  return { mode: getBabbleMode(kv), vision: visionSetting(kv) };
}

export function configureBabble(kv: Store, setting?: BabbleSetting): BabbleSettings {
  let mode = getBabbleMode(kv);
  if (setting === "reset") {
    kv.delete(MODEL_KEY);
    kv.delete(RECENT_KEY);
  } else if (setting && setting !== mode) {
    mode = setting;
    kv.put(MODE_KEY, mode);
  }
  return { mode, samples: mode === "markov" ? kv.get<BabbleModel>(MODEL_KEY)?.examples ?? 0 : 0,
    vision: visionSetting(kv) };
}

export function trainGroupBabble(kv: Store, words: string[]): void {
  if (getBabbleMode(kv) !== "markov") return;
  const model = kv.get<BabbleModel>(MODEL_KEY) ?? emptyBabbleModel();
  trainBabble(model, words);
  kv.put(MODEL_KEY, model);
}

export function generateGroupBabble(kv: Store, question: string): BabbleReply {
  const mode = getBabbleMode(kv);
  if (mode !== "markov") return { mode };
  const model = kv.get<BabbleModel>(MODEL_KEY);
  if (!model) return { mode, samples: 0 };
  const recent = kv.get<Recent[]>(RECENT_KEY) ?? [];
  const blocked = new Set(recent.map((entry) => entry.fingerprint));
  if (question) blocked.add(fingerprint(question));
  const text = learnedBabble(model, Math.random, question, (candidate) => !blocked.has(fingerprint(candidate)));
  if (text) kv.put(RECENT_KEY, [...recent, { fingerprint: fingerprint(text) }].slice(-BABBLE_RECENT_REPLIES));
  return { mode, samples: model.examples, text };
}
