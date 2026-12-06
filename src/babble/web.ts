export const WEB_READ_CHAT_LIMIT = 12;
export const WEB_READ_BOT_LIMIT = 60;
export const WEB_READ_EXCERPT_BYTES = 12 * 1024;
const WEB_READ_TIMEOUT_MS = 5000;
const RAW_HOST = "raw.githubusercontent.com";

export type GitHubFileUrl = `https://${typeof RAW_HOST}/${string}`;
export type WebSource = { url: GitHubFileUrl; text: string; truncated: boolean };

export class WebReadError extends Error {
  readonly reason: "download" | "not_text" | "timeout";

  constructor(reason: WebReadError["reason"]) {
    super(reason);
    this.reason = reason;
  }
}

/** Only accept links to public repository files, not arbitrary hosts or GitHub API routes. */
export function githubFileUrl(input: string): GitHubFileUrl | undefined {
  if (!/^https:\/\//iu.test(input) || input.length > 1200 || /[\\\s\x00-\x1f\x7f]/u.test(input)) return;
  try {
    const url = new URL(input);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.search) return;
    const [owner, repo, ...parts] = url.pathname.slice(1).split("/").map(decodeURIComponent);
    if (!owner || !/^[\da-z][\da-z-]{0,38}$/iu.test(owner) || !repo || !/^[\w.-]{1,100}$/u.test(repo) || /^\.{1,2}$/u.test(repo)) return;
    if (url.hostname === "github.com") {
      if (parts.shift() !== "blob") return;
    } else if (url.hostname !== RAW_HOST) return;
    // A ref and at least one file component are required. Re-encode components independently.
    if (parts.length < 2 || parts.some((part) => !part || /^\.{1,2}$/u.test(part) || /[\\/\x00-\x1f\x7f]/u.test(part))) return;
    return `https://${RAW_HOST}/${[owner, repo, ...parts].map(encodeURIComponent).join("/")}`;
  } catch {
    return;
  }
}

async function readExcerpt(response: Response): Promise<Omit<WebSource, "url">> {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new WebReadError("download");
  }
  const mime = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (!mime || !(mime.startsWith("text/") && mime !== "text/html" || /^application\/(?:json|xml|yaml|javascript)$/u.test(mime))) {
    await response.body.cancel();
    throw new WebReadError("not_text");
  }
  const buffer = new Uint8Array(WEB_READ_EXCERPT_BYTES);
  const reader = response.body.getReader();
  let size = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const copy = value.subarray(0, buffer.length - size);
      buffer.set(copy, size);
      size += copy.length;
      if (size === buffer.length) {
        truncated = true;
        await reader.cancel();
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  let text: string;
  try {
    // Drop any partial UTF-8 code point at the end of a capped excerpt.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buffer.subarray(0, size), { stream: truncated });
  } catch {
    throw new WebReadError("not_text");
  }
  if (!text.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(text)) throw new WebReadError("not_text");
  return { text, truncated };
}

export async function readGitHubFile(url: GitHubFileUrl): Promise<WebSource> {
  const signal = AbortSignal.timeout(WEB_READ_TIMEOUT_MS);
  try {
    // Only the canonical URL goes to GitHub. No Telegram headers, data, or credentials.
    const response = await fetch(url, { method: "GET", redirect: "manual", signal, headers: { Accept: "text/plain" } });
    return { url, ...await readExcerpt(response) };
  } catch (error) {
    if (error instanceof WebReadError) throw error;
    throw new WebReadError(signal.aborted ? "timeout" : "download");
  }
}
