import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unstable_dev } from "wrangler";

const chatId = "-1001234567890";
const folder = "/nextcloud/public.php/dav/files/test-share/";
const photoPath = `${folder}a&b.png`;
const photoBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aY5sAAAAASUVORK5CYII=", "base64");
let listings = 0;
let sends = 0;
let failDownload = false;
let failTelegram = false;
const mockErrors = [];

function entry(href, { type = "image/png", bytes = photoBytes.length, collection = false } = {}) {
  return `<d:response><d:href>${href}</d:href><d:propstat><d:prop>
    <d:resourcetype>${collection ? "<d:collection/>" : ""}</d:resourcetype>
    <d:getcontenttype>${type}</d:getcontenttype><d:getcontentlength>${bytes}</d:getcontentlength>
  </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
}

const mock = createServer(async (req, res) => {
  try {
    if (req.method === "PROPFIND" && req.url === folder) {
      assert.equal(req.headers.depth, "1");
      assert.equal(req.headers["x-requested-with"], "XMLHttpRequest");
      listings++;
      res.writeHead(207, { "content-type": "application/xml" }).end(`<d:multistatus xmlns:d="DAV:">
        ${entry(folder, { collection: true })}
        ${entry(`${folder}album.png`, { collection: true })}
        ${entry(`${folder}video.mp4`, { type: "video/mp4" })}
        ${entry(`${folder}too-big.jpg`, { bytes: 10_000_001 })}
        ${entry(`${folder}album/other.png`)}
        ${entry("https://other.invalid/outside.png")}
        ${entry(`${folder}a&amp;b.png`)}
      </d:multistatus>`);
    } else if (req.method === "GET" && req.url === photoPath) {
      if (failDownload) res.writeHead(503).end();
      else res.writeHead(200, { "content-type": "image/png" }).end(photoBytes);
    } else if (req.method === "POST" && req.url === "/botFAKE/sendPhoto") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const boundary = /^multipart\/form-data; boundary=([\w-]+)$/.exec(req.headers["content-type"])?.[1];
      assert.ok(boundary);
      const body = Buffer.concat(chunks).toString("latin1");
      assert.equal(/name="chat_id"\r\n\r\n([^\r]+)/.exec(body)?.[1], chatId);
      const attachment = /name="photo"\r\n\r\nattach:\/\/(\w+)/.exec(body)?.[1];
      assert.ok(attachment);
      const part = body.split(`--${boundary}`).find((part) =>
        part.includes(`name="${attachment}";filename=photo.png`));
      assert.ok(part);
      assert.deepEqual(Buffer.from(part.slice(part.indexOf("\r\n\r\n") + 4, -2), "latin1"), photoBytes);
      sends++;
      // Simulate a request that reached Telegram but lost its successful response.
      if (failTelegram) res.writeHead(502).end("upstream unavailable");
      else res.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ ok: true, result: { message_id: sends } }));
    } else {
      throw new Error(`Unexpected mock request: ${req.method} ${req.url}`);
    }
  } catch (err) {
    mockErrors.push(err);
    res.writeHead(500).end();
  }
});

await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${mock.address().port}`;
const state = await mkdtemp(join(tmpdir(), "uvitgbot-daily-photo-"));
const start = () => unstable_dev("src/index.ts", {
  config: "wrangler.jsonc",
  env: "offline",
  local: true,
  persistTo: state,
  vars: {
    BOT_TOKEN: "FAKE",
    WEBHOOK_SECRET: "test",
    DAILY_PHOTO_CHAT_ID: chatId,
    TELEGRAM_API_ROOT: origin,
    NEXTCLOUD_SHARE_URL: `${origin}/nextcloud/index.php/s/test-share`,
  },
  logLevel: process.env.WRANGLER_LOG ?? "none",
  experimental: {
    forceLocal: true,
    watch: false,
    testScheduled: true,
    disableExperimentalWarning: true,
    disableDevRegistry: true,
    showInteractiveDevSession: false,
  },
});
let worker;
async function restart() {
  await worker?.stop();
  worker = undefined;
  worker = await start();
}
async function run(day, hour = 9) {
  const params = new URLSearchParams({
    cron: `0 ${hour} * * *`, time: String(Date.UTC(2026, 11, day, hour)), format: "json",
  });
  const response = await worker.fetch(`/cdn-cgi/local/scheduled?${params}`);
  return response.json();
}
try {
  await restart();

  const results = await Promise.all([run(1, 9), run(1, 9)]);
  assert.deepEqual(mockErrors, []);
  for (const { outcome } of results) assert.equal(outcome, "ok");
  assert.equal(sends, 1, "concurrent triggers for the same slot must only post once");

  assert.equal((await run(1, 17)).outcome, "ok");
  assert.equal(sends, 2, "a second cron slot on the same day must post too");
  assert.equal((await run(1, 9)).outcome, "ok");
  assert.equal(sends, 2, "replaying an earlier slot must not post again");

  const listingsBeforeRestart = listings;
  await restart();
  assert.equal((await run(1, 9)).outcome, "ok");
  assert.equal((await run(1, 17)).outcome, "ok");
  assert.equal(sends, 2, "replaying after a restart must not post again");
  assert.equal(listings, listingsBeforeRestart, "replays skip the listing too");

  failDownload = true;
  assert.equal((await run(2, 9)).outcome, "exception");
  assert.equal(sends, 2);
  failDownload = false;
  assert.equal((await run(2, 9)).outcome, "ok");
  assert.equal(sends, 3, "a failure before upload must not claim the slot");
  assert.equal((await run(2, 17)).outcome, "ok");
  assert.equal(sends, 4, "the other slot on the same day is unaffected");

  failTelegram = true;
  assert.equal((await run(3, 9)).outcome, "exception");
  await restart();
  failTelegram = false;
  assert.equal((await run(3, 9)).outcome, "ok");
  assert.equal(sends, 5, "an ambiguous upload must not be retried");
  assert.equal((await run(3, 17)).outcome, "ok");
  assert.equal(sends, 6, "an ambiguous upload must not block later slots");
  assert.deepEqual(mockErrors, []);
  console.log("Daily photo scheduling, upload, and restart tests passed.");
} finally {
  await worker?.stop();
  await new Promise((resolve) => mock.close(resolve));
  await rm(state, { recursive: true, force: true });
}
