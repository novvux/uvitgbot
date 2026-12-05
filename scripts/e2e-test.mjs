#!/usr/bin/env node
// End-to-end webhook tests against a local wrangler dev + mock Bot API.
import assert from "node:assert/strict";

const SECRET = "local-test-secret";
const ORIGIN = "http://localhost:8787";
const MOCK = "http://localhost:8081/botFAKE";

async function telegram(method, payload) {
  const res = await fetch(`${MOCK}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  return data.result;
}

async function setup(query = "", secret = SECRET) {
  return fetch(`${ORIGIN}/setup?key=${encodeURIComponent(secret)}${query}`);
}

assert.equal((await setup("&mode=commands", "wrong-secret")).status, 403);
assert.equal((await setup("&mode=unknown")).status, 400);
await telegram("setWebhook", { url: "https://existing.example/webhook", allowed_updates: ["message"] });
const refresh = await setup("&mode=commands");
assert.equal(refresh.status, 200);
const refreshed = await refresh.json();
assert.equal(refreshed.ok, true);
assert.equal(refreshed.webhook, undefined);
assert.match(refreshed.webhook_warning, /existing webhook is missing required update types/u);
const otherWebhook = await telegram("getWebhookInfo", {});
assert.equal(otherWebhook.url, "https://existing.example/webhook");
assert.deepEqual(otherWebhook.allowed_updates, ["message"]);

// A Worker upgrade by itself does not change Telegram's old message-only subscription.
const localWebhook = "https://localhost:8787/webhook";
await telegram("setWebhook", { url: localWebhook, allowed_updates: ["message", "chat_member"], max_connections: 15 });
const repair = await setup("&mode=commands");
assert.equal(repair.status, 200);
assert.equal((await repair.json()).webhook.ok, true);
const repaired = await telegram("getWebhookInfo", {});
assert.equal(repaired.url, localWebhook);
assert.equal(repaired.max_connections, 15);
assert.deepEqual(repaired.allowed_updates, ["message", "chat_member", "callback_query"]);
assert.equal((await (await setup("&mode=commands")).json()).webhook, undefined, "healthy webhook is not re-registered");

await telegram("setWebhook", { url: localWebhook, allowed_updates: [] });
assert.equal((await (await setup("&mode=commands")).json()).webhook, undefined, "Telegram's default updates include callbacks");

const publicCommands = ["help", "top", "roll", "flip", "8ball", "pick", "babble", "start"];
for (const [type, expected] of [
  ["default", publicCommands],
  ["all_chat_administrators", [...publicCommands, "warn", "warns", "babblesettings"]],
]) {
  const menu = await telegram("getMyCommands", { scope: { type } });
  assert.deepEqual(menu.map(({ command }) => command), expected);
  assert.ok(menu.every(({ description }) => description.length > 0 && description.length <= 256));
}

const install = await setup();
assert.equal(install.status, 200);
assert.equal((await install.json()).webhook.ok, true);
const info = await setup("&mode=info");
assert.equal(info.status, 200);
const webhookInfo = (await info.json()).result;
assert.equal(webhookInfo.url, "https://localhost:8787/webhook");
assert.deepEqual(webhookInfo.allowed_updates, ["message", "callback_query"]);

let n = 100;
function update({ from = 111, text, replyFrom }) {
  return {
    update_id: n,
    message: {
      message_id: n++,
      from: { id: from, is_bot: false, first_name: from === 111 ? "Admin" : "User" + from },
      chat: { id: 222, title: "Test Group", type: "group" },
      date: 1763380000,
      text,
      entities: [{ offset: 0, length: text.split(/\s/)[0].length, type: "bot_command" }],
      ...(replyFrom ? { reply_to_message: { message_id: 5, from: { id: replyFrom, is_bot: false, first_name: "Member" } } } : {}),
    },
  };
}

async function send(label, body) {
  const res = await fetch(`${ORIGIN}/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": SECRET },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  assert.equal(res.status, 200, `${label}: ${text}`);
  return text ? JSON.parse(text) : undefined;
}

for (const [text, pattern] of [
  ["/roll", /^🎲 1d6 → [1-6]$/u],
  ["/flip@test_bot", /^🪙 (Heads|Tails)!$/u],
  ["/8ball Hide the snacks?", /^🎱 /u],
  ["/pick tea | coffee", /^👉 I pick: (tea|coffee)$/u],
  ["/help", /\/roll .*\n[\s\S]*Group admins only:\n\/warn /],
]) {
  const reply = await send(text, update({ from: 555, text }));
  assert.equal(reply?.method, "sendMessage");
  assert.match(reply.text, pattern);
}
assert.equal(await send("other bot", update({ text: "/flip@other_bot" })), undefined);
for (const text of ["/ban", "/kick", "/mute", "/purge"]) {
  assert.equal(await send(`removed ${text}`, update({ text, replyFrom: 222 })), undefined);
}

await send("non-admin /warn", update({ from: 555, text: "/warn nope", replyFrom: 222 }));
await send("admin /warn #1", update({ text: "/warn spamming", replyFrom: 222 }));
await send("admin /warn #2", update({ text: "/warn spamming", replyFrom: 222 }));
await send("admin /warn #3 → auto-mute + reset", update({ text: "/warn spamming", replyFrom: 222 }));
await send("admin /warn #4 → count restarts at 1", update({ text: "/warn again", replyFrom: 222 }));
await send("admin /warns reply", update({ text: "/warns", replyFrom: 222 }));

console.log("Setup and command webhook tests passed.");
