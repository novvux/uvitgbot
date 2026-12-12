export type BabbleMode = "ai" | "off";
export type BabbleSettings = { mode: BabbleMode; vision: boolean; video: boolean };

type Store = DurableObjectStorage["kv"];
const MODE_KEY = "babble:mode:v3";
const VISION_KEY = "babble:vision:v1";
const VIDEO_KEY = "babble:video:v1";
const LEGACY_MODE_KEY = "babble:mode:v2";
const LEGACY_AI_MODE_KEY = "babble:ai:mode:v1";

export function migrateBabbleMode(kv: Store): boolean {
  if (kv.get(MODE_KEY) !== undefined) return false;

  // Preserve existing full AI opt-in, but don't enable AI in Markov or question-only chats.
  const previous = kv.get<string>(LEGACY_MODE_KEY);
  const migrated = previous === "ai" || (previous === undefined && kv.get(LEGACY_AI_MODE_KEY) === "all") ? "ai" : "off";
  kv.put(MODE_KEY, migrated);
  // Drop the old model and fingerprints without loading either blob.
  for (const key of [LEGACY_MODE_KEY, LEGACY_AI_MODE_KEY, "babble:v1", "babble:recent:v1", "babble:ai:usage:v1"]) kv.delete(key);
  return true;
}

export function getBabbleMode(kv: Store): BabbleMode {
  return kv.get<BabbleMode>(MODE_KEY) ?? "off";
}

const visionSetting = (kv: Store) => kv.get<boolean>(VISION_KEY) ?? true;
const videoSetting = (kv: Store) => kv.get<boolean>(VIDEO_KEY) ?? true;

export function configureBabbleVision(kv: Store, enabled?: boolean, video?: boolean): BabbleSettings {
  if (enabled !== undefined) kv.put(VISION_KEY, enabled);
  if (video !== undefined) kv.put(VIDEO_KEY, video);
  return { mode: getBabbleMode(kv), vision: visionSetting(kv), video: videoSetting(kv) };
}

export function setBabbleMode(kv: Store, mode: BabbleMode): void {
  kv.put(MODE_KEY, mode);
}
