// Run against local wrangler dev and scripts/mock-api.mjs.
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { BABBLE_RECENT_REPLIES, BABBLE_SAMPLE_EVERY, BABBLE_WARMUP, BABBLE_WORD_LIMIT } from "../src/babble.ts";

const url = `${process.env.WORKER_URL ?? "http://localhost:8787"}/webhook`;
const secret = process.env.WEBHOOK_SECRET ?? "local-test-secret";
const group = { id: -randomInt(1_000_000_000, 9_000_000_000), type: "supergroup", title: "Test" };
const otherGroup = { ...group, id: group.id - 1 };
const member = { id: 222, is_bot: false, first_name: "Member" };
const admin = { ...member, id: 111, first_name: "Admin" };
const learned = "Карамельный протокол тайно проверяет запасную лампу.";
const question = "Где искать запасную лампу?";
let messageId = 0;
let updateId = 0;
const recentReplies = new Map();

function update(text, { sample = false, ...fields } = {}) {
  messageId = sample ? (Math.floor(messageId / BABBLE_SAMPLE_EVERY) + 1) * BABBLE_SAMPLE_EVERY : messageId + 1;
  return {
    update_id: ++updateId,
    message: { message_id: messageId, date: 1763380000, chat: group, from: member, text, ...fields },
  };
}

async function send(body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": secret },
    body: JSON.stringify(body),
  });
  const data = await res.text();
  assert.equal(res.status, 200, data);
  return data ? JSON.parse(data) : undefined;
}

function command(text, fields) {
  return send(update(text, {
    entities: [{ type: "bot_command", offset: 0, length: text.split(" ", 1)[0].length }], ...fields,
  }));
}

function assertBabble(reply, chat) {
  assert.equal(reply?.method, "sendMessage");
  assert.equal(reply.chat_id, chat.id);
  assert.match(reply.text, /^[А-ЯЁ][а-яё ,\-]+[.!?]$/u);
  assert.ok(reply.text.split(" ").length <= BABBLE_WORD_LIMIT);
  const recent = recentReplies.get(chat.id) ?? [];
  assert.ok(!recent.includes(reply.text), `repeated a recent reply: ${reply.text}`);
  recentReplies.set(chat.id, [...recent, reply.text].slice(-BABBLE_RECENT_REPLIES));
  return reply.text;
}

async function babble(chat = group, prompt = "") {
  return assertBabble(await command(`/babble@test_bot${prompt ? ` ${prompt}` : ""}`, { chat }), chat);
}

async function automaticBabble(delivery) {
  const reply = await send(delivery);
  const text = assertBabble(reply, delivery.message.chat);
  assert.equal(reply.reply_parameters?.message_id, delivery.message.message_id);
  return { reply, text };
}

const bot = { id: 1, is_bot: true, first_name: "TestBot", username: "test_bot" };
const botMessage = { message_id: 999, date: 1763380000, chat: group, from: bot, text: "Чайник готов." };

function mention(username = bot.username) {
  const prefix = "👋 Привет, ";
  return {
    text: `${prefix}@${username}!`,
    entities: [{ type: "mention", offset: prefix.length, length: username.length + 1 }],
  };
}

async function onlyStarter(label, chat = group) {
  // Questions always try the model; also probe after any recent copy expires.
  for (let i = 0; i <= BABBLE_RECENT_REPLIES; i++) assert.notEqual(await babble(chat, question), learned, label);
}

const mentioned = update(undefined, mention("TeSt_BoT"));
await automaticBabble(mentioned);
assert.equal(await send({ ...mentioned, update_id: ++updateId }), undefined, "don't reply twice to the same message");
await automaticBabble(update("Тестовый бот, как дела?", {
  entities: [{ type: "text_mention", offset: 0, length: "Тестовый бот".length, user: bot }],
}));
const { text: caption, entities: caption_entities } = mention();
await automaticBabble(update(undefined, {
  photo: [{ file_id: "file", file_unique_id: "photo", width: 32, height: 32 }],
  caption, caption_entities, reply_to_message: botMessage,
}));
const { reply: topicReply } = await automaticBabble(update(undefined, {
  chat: { ...group, is_forum: true }, reply_to_message: botMessage,
  is_topic_message: true, message_thread_id: 19,
  sticker: { file_id: "file", file_unique_id: "sticker", width: 32, height: 32, type: "regular", is_animated: false, is_video: false },
}));
assert.equal(topicReply.message_thread_id, 19);

for (const delivery of [
  update("Обычное сообщение"),
  update(undefined, mention("test_bot_extra")),
  update(undefined, { ...mention(), entities: undefined }),
  update("Другой бот", { reply_to_message: { ...botMessage, from: { ...bot, id: 2 } } }),
  update("Другой пользователь", { reply_to_message: { ...botMessage, from: member } }),
  update(undefined, { ...mention(), from: { ...bot, id: 2 } }),
  update(undefined, { ...mention(), chat: { id: member.id, type: "private", first_name: "Member" } }),
]) assert.equal(await send(delivery), undefined);
const edited = update(undefined, mention());
assert.equal(await send({ update_id: edited.update_id, edited_message: edited.message }), undefined);
assert.match((await command("/roll 1d2", { reply_to_message: botMessage }))?.text, /^🎲 1d2 → [12]$/u);
assert.equal(await command("/roll@other_bot", { reply_to_message: botMessage }), undefined);
assert.equal(await command("/unknown@test_bot", { reply_to_message: botMessage }), undefined);

assert.notEqual(await babble(), learned, "works without training");
assert.match(await babble(group, question), /^Там, где /u, "questions get a playful answer even without a model");
assert.equal(await command("/babblelearn on", { from: member }), undefined);
for (let i = 0; i < BABBLE_WARMUP; i++) {
  assert.equal(await send(update(learned, { sample: true })), undefined);
}
await onlyStarter("learning is off until a group admin opts in");

await command("/babblelearn on", { from: admin });
const first = update(learned, { sample: true });
await send(first);
for (let i = 1; i < BABBLE_WARMUP - 1; i++) await send(update(learned, { sample: true }));
await send({ ...first, update_id: ++updateId });
await send(update(learned)); // Non-sampled message ID.
await send(update(learned, { sample: true, from: { ...member, is_bot: true } }));
await send(update(learned, { sample: true, entities: [
  { type: "text_link", offset: 0, length: 12, url: "https://example.invalid" },
] }));
await onlyStarter("retried, unsampled, bot and linked messages must not advance warmup");

await send(update(learned, { sample: true }));
assert.equal(await babble(group, question), learned, "a question immediately tries the warm model");
assert.match(await babble(group, question), /^Там, где /u, "the same learned answer is not sent twice");
assert.match(await babble(group, "Почему исчез гироскоп?"), /^Потому что /u, "an unrelated question still gets a reply");
let reply;
for (let i = 0; i < 80 && reply !== learned; i++) {
  ({ text: reply } = await automaticBabble(update("И что?", { reply_to_message: botMessage })));
}
assert.equal(reply, learned, "automatic replies use the same learned model as /babble");
await onlyStarter("learned transitions stay in the original chat", otherGroup);

await command("/babblelearn off", { from: admin });
await command("/babblelearn on", { from: admin });
await onlyStarter("disabling deleted the learned model");
console.log("Babble webhook tests passed.");
