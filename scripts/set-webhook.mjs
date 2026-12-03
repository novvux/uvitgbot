#!/usr/bin/env node
/**
 * Webhook-only registration. Publish commands separately via /setup?key=...&mode=commands.
 *
 * Usage:
 *   BOT_TOKEN=123:abc WEBHOOK_SECRET=mysecret \
 *   node scripts/set-webhook.mjs https://uvitgbot.<your-subdomain>.workers.dev/webhook
 *
 * Behind a proxy? Set HTTPS_PROXY — it is honored automatically:
 *   HTTPS_PROXY=http://127.0.0.1:7890 BOT_TOKEN=... node scripts/set-webhook.mjs <url>
 */
import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";

const token = process.env.BOT_TOKEN;
const secret = process.env.WEBHOOK_SECRET;
const url = process.env.WORKER_URL ?? process.argv[2];

if (!token || !url) {
  console.error(
    "Usage: BOT_TOKEN=<token> WEBHOOK_SECRET=<secret> node scripts/set-webhook.mjs https://<worker>/webhook",
  );
  process.exit(1);
}

if (process.env.HTTPS_PROXY || process.env.HTTP_PROXY) {
  setGlobalDispatcher(new EnvHttpProxyAgent());
  console.log("Using proxy from HTTPS_PROXY/HTTP_PROXY environment.");
}

const res = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    url,
    secret_token: secret,
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: false,
  }),
}).catch((err) => {
  console.error(
    `Could not reach api.telegram.org (${err.cause?.code ?? err.code ?? err.message}).\n` +
      "This machine has no route to Telegram. Run the script from a machine with " +
      "normal internet access, or route it through a proxy:\n" +
      "  HTTPS_PROXY=http://<host>:<port> BOT_TOKEN=... node scripts/set-webhook.mjs <url>",
  );
  process.exit(1);
});

console.log(await res.text());
