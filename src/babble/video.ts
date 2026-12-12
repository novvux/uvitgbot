import { Api } from "grammy";
import type { PhotoSize } from "grammy/types";
import type { Env } from "../types";
import { BabbleAiError, babbleAiFailure } from "./ai";

/** Clef-Omni is the only Workers AI model that accepts video today. */
export const DEFAULT_BABBLE_VIDEO_MODEL = "@cf/cloudflare/clef-omni";
/** The model accepts at most 16 MiB, but base64 and JSON copies must fit a 128 MB isolate. */
export const MAX_VIDEO_BYTES = 8 * 1024 * 1024;
export const MAX_VIDEO_SECONDS = 60;
/** Distinct clips per chat per UTC day. Cached repeats do not count. */
export const VIDEO_CHAT_DAILY_LIMIT = 12;
const VIDEO_CACHE_LIMIT = 128;
const VIDEO_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 15_000;

export type BabbleVideo = {
  file_id: string;
  file_unique_id: string;
  duration?: number;
  width?: number;
  height?: number;
  file_size?: number;
  mime_type?: string;
  file_name?: string;
  thumbnail?: PhotoSize;
};

export class BabbleVideoError extends Error {
  readonly reason: "too_large" | "download" | "invalid_video" | "timeout" | "limit";

  constructor(reason: BabbleVideoError["reason"]) {
    super(reason);
    this.reason = reason;
  }
}

export function babbleVideoModel(env: Env): string | undefined {
  // Only Clef-Omni understands the typed question schema used below.
  return env.BABBLE_VIDEO_MODEL?.trim().toLowerCase() === "off" ? undefined : DEFAULT_BABBLE_VIDEO_MODEL;
}

const SETTING_LABELS: Record<string, string> = {
  indoor: "в помещении", outdoor: "на улице", screen: "экран или запись экрана",
  animation: "анимация", object: "предмет или текст", other: "другое",
};
const ACTION_LABELS: Record<string, string> = {
  talking: "разговор", moving: "движение", demonstrating: "демонстрация",
  performing: "выступление", static: "почти статичная сцена", other: "другое",
};
const TONE_LABELS: Record<string, string> = {
  funny: "смешное", serious: "серьёзное", emotional: "эмоциональное",
  instructional: "обучающее", neutral: "нейтральное", other: "другое",
};

// Keep the schema small and generic: Clef returns typed answers, not a free-form caption.
const VIDEO_QUESTIONS = {
  setting: {
    type: "choice",
    instructions: "What is the main setting or format of the video?",
    criteria: {
      indoor: "a real indoor scene", outdoor: "a real outdoor scene",
      screen: "a screen recording, gameplay, or a computer/phone display",
      animation: "animation, cartoon, or computer-generated imagery",
      object: "a product, object, or text is the main subject", other: "none of the above",
    },
  },
  action: {
    type: "choice",
    instructions: "What best describes the main action?",
    criteria: {
      talking: "a person talking to the camera or a conversation",
      moving: "walking, driving, sports, dancing, or other physical movement",
      demonstrating: "a tutorial, cooking, repair, or hands-on demonstration",
      performing: "music, comedy, or a stage performance",
      static: "mostly a static scene with little action", other: "none of the above",
    },
  },
  tone: {
    type: "choice",
    instructions: "What is the overall tone of the video?",
    criteria: {
      funny: "funny, playful, or a meme", serious: "serious or informational",
      emotional: "emotional or dramatic", instructional: "instructional or educational",
      neutral: "neutral", other: "none of the above",
    },
  },
  people: { type: "noul", instructions: "Are one or more people clearly visible?" },
  animal: { type: "noul", instructions: "Is an animal clearly visible?" },
  speech: { type: "noul", instructions: "Is intelligible human speech audible?" },
  music: { type: "noul", instructions: "Is music audible?" },
  on_screen_text: { type: "noul", instructions: "Is readable text visible on screen?" },
} as const;

type VideoResult = { description: string } | { visionError: BabbleVideoError["reason"] }
  | { aiError: ReturnType<typeof babbleAiFailure> } | undefined;

function toBase64(bytes: Uint8Array): string {
  const native = bytes as Uint8Array & { toBase64?: () => string };
  if (native.toBase64) return native.toBase64();
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x4000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x4000));
  }
  return btoa(binary);
}

async function readVideo(response: Response): Promise<Uint8Array> {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new BabbleVideoError("download");
  }
  if (Number(response.headers.get("content-length")) > MAX_VIDEO_BYTES) {
    await response.body.cancel();
    throw new BabbleVideoError("too_large");
  }
  const bytes = new Uint8Array(MAX_VIDEO_BYTES);
  const reader = response.body.getReader();
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, size);
      if (size + value.length > MAX_VIDEO_BYTES) {
        await reader.cancel();
        throw new BabbleVideoError("too_large");
      }
      bytes.set(value, size);
      size += value.length;
    }
  } finally {
    reader.releaseLock();
  }
}

function videoContentType(bytes: Uint8Array): string | undefined {
  // Most MP4 files put `ftyp` at offset 4, but a leading free/skip box is legal.
  if (bytes.length >= 12 && String.fromCharCode(...bytes.subarray(0, Math.min(64, bytes.length))).includes("ftyp")) {
    return "video/mp4";
  }
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return "video/webm";
  }
}

/** Download one bounded video. Telegram's Bot API caps downloads at 20 MB anyway. */
export async function loadBabbleVideo(api: Api, env: Env, video: BabbleVideo): Promise<{ bytes: Uint8Array; contentType: string }> {
  if ((video.file_size ?? 0) > MAX_VIDEO_BYTES || (video.duration ?? 0) > MAX_VIDEO_SECONDS) {
    throw new BabbleVideoError("too_large");
  }
  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const download = async () => {
    // The Workers build uses the native signal; grammY's Node declarations use a shim.
    const file = await api.getFile(video.file_id, signal as unknown as Parameters<Api["getFile"]>[1]);
    if ((file.file_size ?? 0) > MAX_VIDEO_BYTES) throw new BabbleVideoError("too_large");
    const path = file.file_path;
    if (!path || path.split("/").some((part) => part === "." || part === ".." || !/^[\w.-]+$/u.test(part))) {
      throw new BabbleVideoError("download");
    }
    const root = (env.TELEGRAM_API_ROOT ?? "https://api.telegram.org").replace(/\/+$/u, "");
    const response = await fetch(`${root}/file/bot${env.BOT_TOKEN}/${path}`, { signal, redirect: "manual" });
    const bytes = await readVideo(response);
    const contentType = videoContentType(bytes);
    if (!contentType) throw new BabbleVideoError("invalid_video");
    return { bytes, contentType };
  };
  try {
    return await download();
  } catch (error) {
    // Fetch and Telegram errors can contain the bot token, file ID, or URL.
    if (error instanceof BabbleVideoError) throw error;
    throw new BabbleVideoError(signal.aborted ? "timeout" : "download");
  }
}

function answerMap(output: unknown): Record<string, unknown> {
  const root = output as { answers?: unknown; response?: { answers?: unknown }; result?: { answers?: unknown } } | null;
  const answers = root?.answers ?? root?.response?.answers ?? root?.result?.answers;
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) throw new BabbleAiError("invalid_output");
  return answers as Record<string, unknown>;
}

function choiceAnswer(answers: Record<string, unknown>, key: string, labels: Record<string, string>): string | undefined {
  const raw = answers[key];
  if (!raw || typeof raw !== "object") return;
  const { choice, confidence } = raw as { choice?: unknown; confidence?: unknown };
  if (typeof choice !== "string" || !(choice in labels)) return;
  const uncertain = typeof confidence === "number" && confidence < 0.55 ? "возможно, " : "";
  return `${uncertain}${labels[choice]}`;
}

function yesNoAnswer(answers: Record<string, unknown>, key: string): "да" | "нет" | undefined {
  const raw = answers[key];
  if (!raw || typeof raw !== "object") return;
  const probability = (raw as { noul?: unknown }).noul;
  if (typeof probability !== "number") return;
  if (probability >= 0.65) return "да";
  if (probability <= 0.35) return "нет";
}

function durationText(seconds?: number): string {
  if (!seconds || seconds <= 0) return "";
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

export function videoLabel(video: BabbleVideo): string {
  const duration = durationText(video.duration);
  const size = video.width && video.height ? `${video.width}×${video.height}` : "";
  const meta = [duration, size].filter(Boolean).join(", ");
  return `Видео${meta ? ` ${meta}` : ""}`;
}

function formatVideoFacts(output: unknown, video: BabbleVideo): string {
  const answers = answerMap(output);
  const parts: string[] = [];
  parts.push(`${videoLabel(video)}.`);
  const setting = choiceAnswer(answers, "setting", SETTING_LABELS);
  const action = choiceAnswer(answers, "action", ACTION_LABELS);
  const tone = choiceAnswer(answers, "tone", TONE_LABELS);
  if (setting) parts.push(`Сцена: ${setting}.`);
  if (action) parts.push(`Действие: ${action}.`);
  if (tone) parts.push(`Тон: ${tone}.`);
  for (const [key, label] of [["people", "Люди"], ["animal", "Животные"], ["speech", "Речь"],
    ["music", "Музыка"], ["on_screen_text", "Текст на экране"]] as const) {
    const value = yesNoAnswer(answers, key);
    if (value) parts.push(`${label}: ${value}.`);
  }
  return parts.join(" ").slice(0, 500);
}

export async function describeBabbleVideo(
  ai: Ai, model: string, bytes: Uint8Array, contentType: string, video: BabbleVideo, deadline: number,
): Promise<string> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new BabbleAiError("timeout");
  // The request is small, but the base64 body is ~1.34x the video size.
  const input = {
    model: "clef-omni",
    state: JSON.stringify({ task: "describe_video", duration_seconds: video.duration, width: video.width, height: video.height }),
    questions: VIDEO_QUESTIONS,
    videos: [{ content_type: contentType, base64: toBase64(bytes) }],
  };
  const inference = ai.run(model, input);
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new BabbleAiError("timeout")), remaining);
  });
  const output = await Promise.race([inference, timeout]).finally(() => clearTimeout(timer));
  return formatVideoFacts(output, video);
}

/** One bounded cache per chat. Store typed facts, not videos or Telegram download IDs. */
export class VideoCache {
  private storage: DurableObjectStorage;
  private pending = new Map<string, Promise<VideoResult>>();
  private generation = 0;

  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS babble_video_cache (
        cache_key TEXT PRIMARY KEY, description TEXT NOT NULL, expires_at INTEGER NOT NULL
      ) WITHOUT ROWID
    `);
  }

  clear(): void {
    this.generation++;
    this.pending.clear();
    this.storage.sql.exec("DELETE FROM babble_video_cache");
  }

  async describe(env: Env, ai: Ai, model: string, video: BabbleVideo, deadline: number, enabled: () => boolean): Promise<VideoResult> {
    if (!enabled()) return;
    const id = video.file_unique_id;
    if (!id || id.length > 128) return this.claim() ? this.infer(env, ai, model, video, deadline, enabled) : { visionError: "limit" };
    const key = `v1:${model}:${id}`;
    const saved = this.storage.sql.exec<{ description: string }>(
      "SELECT description FROM babble_video_cache WHERE cache_key = ? AND expires_at > ?", key, Date.now(),
    ).toArray()[0];
    if (saved) return saved;
    const running = this.pending.get(key);
    if (running) return running;
    if (!this.claim()) return { visionError: "limit" };

    const generation = this.generation;
    const current = () => generation === this.generation && enabled();
    // Concurrent requests to the same chat can share this video inference.
    const result = this.infer(env, ai, model, video, deadline, current).then((value) => {
      if (!current()) return;
      if (value && "description" in value) this.save(key, value.description);
      return value;
    });
    this.pending.set(key, result);
    try {
      return await result;
    } finally {
      if (this.pending.get(key) === result) this.pending.delete(key);
    }
  }

  private async infer(env: Env, ai: Ai, model: string, video: BabbleVideo, deadline: number, enabled: () => boolean): Promise<VideoResult> {
    try {
      const api = new Api(env.BOT_TOKEN, { apiRoot: env.TELEGRAM_API_ROOT, timeoutSeconds: 5 });
      const { bytes, contentType } = await loadBabbleVideo(api, env, video);
      if (!enabled()) return;
      const description = await describeBabbleVideo(ai, model, bytes, contentType, video, deadline);
      return enabled() ? { description } : undefined;
    } catch (error) {
      // Custom Error fields do not survive Durable Object RPC; return only safe failure metadata.
      return error instanceof BabbleVideoError ? { visionError: error.reason }
        : error instanceof BabbleAiError && error.reason === "timeout" ? { visionError: "timeout" }
          : { aiError: babbleAiFailure(error) };
    }
  }

  private claim(): boolean {
    const { kv } = this.storage;
    const key = "babble:video:daily:v1";
    const day = Math.floor(Date.now() / 86_400_000);
    const previous = kv.get<{ day: number; count: number }>(key);
    const count = previous?.day === day ? previous.count : 0;
    if (count >= VIDEO_CHAT_DAILY_LIMIT) return false;
    kv.put(key, { day, count: count + 1 });
    return true;
  }

  private save(key: string, description: string): void {
    const now = Date.now();
    const { sql } = this.storage;
    this.storage.transactionSync(() => {
      sql.exec("DELETE FROM babble_video_cache WHERE expires_at <= ?", now);
      sql.exec("INSERT OR REPLACE INTO babble_video_cache VALUES (?, ?, ?)", key, description, now + VIDEO_CACHE_TTL_MS);
      sql.exec(`DELETE FROM babble_video_cache WHERE cache_key IN (
        SELECT cache_key FROM babble_video_cache ORDER BY expires_at DESC, cache_key LIMIT -1 OFFSET ?
      )`, VIDEO_CACHE_LIMIT);
    });
  }
}
