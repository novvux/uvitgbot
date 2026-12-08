import type { Api } from "grammy";
import type { Document, Message, PhotoSize, Sticker } from "grammy/types";
import { imageSize } from "image-size";
import type { Env } from "../types";
import { BabbleAiError, babbleAiModel, supportsBabbleVision } from "./ai";

const MAX_IMAGE_EDGE = 1280;
const MAX_IMAGE_BYTES = 512 * 1024;
const DOWNLOAD_TIMEOUT_MS = 5000;
const PNG_HEADER = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

export type BabbleMedia = { kind: "photo"; sizes: readonly PhotoSize[] } | { kind: "document"; document: Document }
  | { kind: "sticker"; sticker: Sticker };
export type BabbleVisual = { kind: "photo"; url: string } | { kind: "sticker"; description: string };
export type MediaReactionClaim = { revision: number; sentAt: number };

export function babbleMedia(message?: Message): BabbleMedia | undefined {
  if (message?.photo?.length) return { kind: "photo", sizes: message.photo };
  if (message?.sticker) return { kind: "sticker", sticker: message.sticker };
  const document = message?.animation ? undefined : message?.document;
  if (!document) return;
  const mime = document.mime_type?.toLowerCase();
  const extension = /\.(?:jpe?g|png|webp)$/iu.test(document.file_name ?? "");
  if (IMAGE_MIME_TYPES.has(mime ?? "") || ((!mime || mime === "application/octet-stream") && extension)) {
    return { kind: "document", document };
  }
}

export function viewableUserMessage(message: Message): boolean {
  return !message.has_protected_content && !message.sender_chat && !message.via_bot && !!message.from && !message.from.is_bot;
}

export function canSeeIncomingMedia(message: Message, env: Env): boolean {
  return message.message_id > 0 && !message.forward_origin && viewableUserMessage(message) && !!babbleMedia(message) &&
    !!env.AI && supportsBabbleVision(babbleAiModel(env.BABBLE_AI_MODEL));
}

export class BabbleVisionError extends Error {
  readonly reason: "too_large" | "download" | "invalid_image" | "no_preview" | "timeout";

  constructor(reason: BabbleVisionError["reason"]) {
    super(reason);
    this.reason = reason;
  }
}

async function readImage(response: Response): Promise<Uint8Array> {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new BabbleVisionError("download");
  }
  if (Number(response.headers.get("content-length")) > MAX_IMAGE_BYTES) {
    await response.body.cancel();
    throw new BabbleVisionError("too_large");
  }
  const bytes = new Uint8Array(MAX_IMAGE_BYTES);
  const reader = response.body.getReader();
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, size);
      if (size + value.length > MAX_IMAGE_BYTES) {
        await reader.cancel();
        throw new BabbleVisionError("too_large");
      }
      bytes.set(value, size);
      size += value.length;
    }
  } finally {
    reader.releaseLock();
  }
}

function base64(bytes: Uint8Array): string {
  const native = bytes as Uint8Array & { toBase64?: () => string };
  if (native.toBase64) return native.toBase64();
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x4000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x4000));
  }
  return btoa(binary);
}

function fitsImage({ width, height, file_size }: Pick<PhotoSize, "width" | "height" | "file_size">): boolean {
  return width > 0 && height > 0 && Math.max(width, height) <= MAX_IMAGE_EDGE &&
    (file_size === undefined || file_size <= MAX_IMAGE_BYTES);
}

function previewFileId(media: BabbleMedia): string | undefined {
  if (media.kind === "photo") {
    return media.sizes.filter(fitsImage).sort((a, b) => b.width * b.height - a.width * a.height)[0]?.file_id;
  }
  if (media.kind === "document") {
    return (media.document.file_size ?? 0) <= MAX_IMAGE_BYTES ? media.document.file_id : undefined;
  }
  const { sticker } = media;
  if (sticker.thumbnail && fitsImage(sticker.thumbnail)) return sticker.thumbnail.file_id;
  if (!sticker.is_animated && !sticker.is_video && fitsImage(sticker)) return sticker.file_id;
}

function imageType(bytes: Uint8Array, allowWebp: boolean): string | undefined {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (PNG_HEADER.every((byte, index) => bytes[index] === byte)) return "image/png";
  if (allowWebp && bytes.length >= 21 && String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" &&
      /^WEBPVP8[ LX]$/u.test(String.fromCharCode(...bytes.subarray(8, 16))) &&
      // VP8X can describe animations; only accept still images.
      (bytes[15] !== 0x58 || (bytes[20] & 0x02) === 0)) return "image/webp";
}

function checkImageDimensions(bytes: Uint8Array): void {
  let size: ReturnType<typeof imageSize>;
  try {
    size = imageSize(bytes);
  } catch {
    throw new BabbleVisionError("invalid_image");
  }
  const { width, height } = size;
  if (!(width > 0 && height > 0)) throw new BabbleVisionError("invalid_image");
  if (Math.max(width, height) > MAX_IMAGE_EDGE) throw new BabbleVisionError("too_large");
}

/** Download one bounded still image, with a thumbnail fallback for large image files. */
export async function loadBabbleImage(api: Api, env: Env, media: BabbleMedia): Promise<string> {
  const thumbnail = media.kind === "document" ? media.document.thumbnail : undefined;
  const fallbackId = thumbnail && fitsImage(thumbnail) ? thumbnail.file_id : undefined;
  const fileId = previewFileId(media) ?? fallbackId;
  if (!fileId) throw new BabbleVisionError(media.kind === "sticker" ? "no_preview" : "too_large");

  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const download = async (id: string) => {
    // The Workers build uses the native signal; grammY's Node declarations use a shim.
    const file = await api.getFile(id, signal as unknown as Parameters<Api["getFile"]>[1]);
    if ((file.file_size ?? 0) > MAX_IMAGE_BYTES) throw new BabbleVisionError("too_large");
    const path = file.file_path;
    if (!path || path.split("/").some((part) => part === "." || part === ".." || !/^[\w.-]+$/u.test(part))) {
      throw new BabbleVisionError("download");
    }
    const root = (env.TELEGRAM_API_ROOT ?? "https://api.telegram.org").replace(/\/+$/u, "");
    const response = await fetch(`${root}/file/bot${env.BOT_TOKEN}/${path}`, { signal, redirect: "manual" });
    const bytes = await readImage(response);
    const type = imageType(bytes, media.kind !== "photo");
    if (!type) throw new BabbleVisionError("invalid_image");
    // Telegram supplies dimensions for photos and stickers but not for documents.
    if (media.kind === "document") checkImageDimensions(bytes);
    return `data:${type};base64,${base64(bytes)}`;
  };
  try {
    return await download(fileId).catch((error: unknown) => {
      if (error instanceof BabbleVisionError && error.reason === "too_large" && fallbackId && fallbackId !== fileId && !signal.aborted) {
        return download(fallbackId);
      }
      throw error;
    });
  } catch (error) {
    // Fetch and Telegram errors can contain the bot token, file ID, or URL.
    if (error instanceof BabbleVisionError) throw error;
    throw new BabbleVisionError(signal.aborted ? "timeout" : "download");
  }
}

/** Photos are ephemeral; sticker descriptions can be reused by both chat and reaction turns. */
export async function prepareBabbleVisual(
  api: Api, env: Env, chatId: number, privateChat: boolean, media: BabbleMedia, deadline: number, claim?: MediaReactionClaim,
): Promise<BabbleVisual | undefined> {
  if (media.kind !== "sticker") return { kind: "photo", url: await loadBabbleImage(api, env, media) };
  const activity = env.CHAT_ACTIVITY.getByName(String(chatId));
  const result = await activity.babbleStickerDescription(media.sticker, privateChat, deadline, claim);
  if (!result) return;
  if ("visionError" in result) throw new BabbleVisionError(result.visionError);
  if ("aiError" in result) throw new BabbleAiError(result.aiError.reason, result.aiError.code);
  return { kind: "sticker", description: result.description };
}
