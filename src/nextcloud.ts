import { SaxesParser } from "saxes";

const DAV = "DAV:";
const PHOTO_LIMIT = 10_000_000; // Telegram sendPhoto upload limit.
const LISTING_LIMIT = 8_000_000;
const PROPFIND = `<d:propfind xmlns:d="DAV:"><d:prop>
  <d:resourcetype/><d:getcontenttype/><d:getcontentlength/>
</d:prop></d:propfind>`;

function parseUrl(value: string, base?: URL): URL | undefined {
  try {
    return new URL(value, base);
  } catch {
    return undefined;
  }
}

function publicDavUrl(link: string): URL {
  const url = parseUrl(link);
  const match = url && /^(.*?)(?:\/index\.php)?\/s\/([\w-]+)\/?$/.exec(url.pathname);
  const local = url?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!url || !match || url.username || url.password || (url.protocol !== "https:" && !local)) {
    throw new Error("NEXTCLOUD_SHARE_URL must be a Nextcloud public folder link");
  }
  url.pathname = `${match[1]}/public.php/dav/files/${match[2]}/`;
  url.search = "";
  url.hash = "";
  return url;
}

function listedPhotos(xml: string, folder: URL): string[] {
  const photos = new Set<string>();
  let href = "";
  let eligible = false;
  let props: { directory: boolean; type: string; length: string; status: string } | undefined;
  let depth = 0;
  let listing = false;
  let text = "";
  const parser = new SaxesParser({ xmlns: true });
  // DAV multistatus > response > propstat > prop > property.
  parser.on("opentag", ({ local, uri }) => {
    depth++;
    text = "";
    if (depth === 1) listing = uri === DAV && local === "multistatus";
    if (!listing || uri !== DAV) return;
    if (depth === 2 && local === "response") {
      href = "";
      eligible = false;
    } else if (depth === 3 && local === "propstat") {
      props = { directory: false, type: "", length: "", status: "" };
    } else if (depth === 6 && local === "collection" && props) {
      props.directory = true;
    }
  });
  parser.on("text", (chunk) => { text += chunk; });
  parser.on("cdata", (chunk) => { text += chunk; });
  parser.on("closetag", ({ local, uri }) => {
    if (listing && uri === DAV) {
      if (depth === 2 && local === "response" && eligible && href) {
        const url = parseUrl(href, folder);
        if (url && url.origin === folder.origin && !url.username && !url.password &&
          !url.search && !url.hash && url.pathname.startsWith(folder.pathname)) {
          const child = url.pathname.slice(folder.pathname.length);
          if (child && !/\/|%2f|%5c/i.test(child)) photos.add(url.href);
        }
      } else if (depth === 3 && local === "href") {
        href = text.trim();
      } else if (props) {
        if (depth === 4 && local === "status") props.status = text.trim();
        if (depth === 5 && local === "getcontenttype") props.type = text.trim();
        if (depth === 5 && local === "getcontentlength") props.length = text.trim();
        if (depth === 3 && local === "propstat") {
          const bytes = Number(props.length);
          eligible ||= !props.directory && /^HTTP\/\S+ 200\b/.test(props.status) &&
            (props.type === "image/jpeg" || props.type === "image/png") &&
            Number.isSafeInteger(bytes) && bytes > 0 && bytes <= PHOTO_LIMIT;
          props = undefined;
        }
      }
    }
    depth--;
    text = "";
  });
  try {
    parser.write(xml).close();
  } catch {
    throw new Error("Nextcloud returned an invalid WebDAV listing");
  }
  if (!listing) throw new Error("Nextcloud did not return a WebDAV listing");
  return Array.from(photos);
}

async function request(url: URL, init: RequestInit, action: string): Promise<Response> {
  try {
    return await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(30_000) });
  } catch {
    // Don't expose the private share token in logs.
    throw new Error(`Nextcloud ${action} request failed`);
  }
}

async function readBody(response: Response, limit: number): Promise<Uint8Array> {
  if (!response.body) throw new Error("Nextcloud response has no body");
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body.cancel();
    throw new Error("Nextcloud response exceeds size limit");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        throw new Error("Nextcloud response exceeds size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

export async function randomPhoto(link: string): Promise<{ bytes: Uint8Array; filename: string } | undefined> {
  const folder = publicDavUrl(link);
  const listing = await request(folder, {
    method: "PROPFIND",
    headers: {
      Depth: "1",
      "X-Requested-With": "XMLHttpRequest",
      "Content-Type": "application/xml; charset=utf-8",
    },
    body: PROPFIND,
  }, "listing");
  if (listing.status !== 207) {
    await listing.body?.cancel();
    throw new Error(`Nextcloud listing failed (HTTP ${listing.status})`);
  }
  const photos = listedPhotos(new TextDecoder().decode(await readBody(listing, LISTING_LIMIT)), folder);
  if (!photos.length) return;

  const chosen = new URL(photos[Math.floor(Math.random() * photos.length)]);
  const file = await request(chosen, {}, "download");
  if (file.status !== 200) {
    await file.body?.cancel();
    throw new Error(`Nextcloud image download failed (HTTP ${file.status})`);
  }
  const type = file.headers.get("content-type")?.split(";", 1)[0].trim();
  if (type !== "image/jpeg" && type !== "image/png") {
    await file.body?.cancel();
    throw new Error("Nextcloud download did not return a JPEG or PNG");
  }
  const bytes = await readBody(file, PHOTO_LIMIT);
  if (!bytes.length) throw new Error("Nextcloud returned an empty image");
  return { bytes, filename: type === "image/png" ? "photo.png" : "photo.jpg" };
}
