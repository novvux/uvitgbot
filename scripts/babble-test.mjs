// Run against local wrangler dev and scripts/mock-api.mjs.
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { BABBLE_WARMUP, BABBLE_WORD_LIMIT } from "../src/babble/markov.ts";

const url = `${process.env.WORKER_URL ?? "http://localhost:8787"}/webhook`;
const secret = process.env.WEBHOOK_SECRET ?? "local-test-secret";
const group = { id: -randomInt(1_000_000_000, 9_000_000_000), type: "supergroup", title: "Test" };
const otherGroup = { ...group, id: group.id - 1 };
const member = { id: 222, is_bot: false, first_name: "Member" };
const admin = { ...member, id: 111, first_name: "Admin" };
const prefixes = ["Карамельный протокол", "Молчаливый медный эксперт", "Солнечная ракета", "Синий дирижёр", "Старый ветер", "Секретный шкаф"];
const suffixes = ["запасную лампу", "полосатый маяк", "защитные очки", "серебряную монету", "синий зонт", "тяжёлый журнал"];
const sources = prefixes.map((prefix, i) => `${prefix} тайно проверяет ${suffixes[i]}.`);
const isLearned = new RegExp(`^(?:${prefixes.join("|")}) тайно проверяет (?:${suffixes.join("|")})\\.$`, "u");
const question = "Где искать полосатый маяк?";
let messageId = 0;
let updateId = 0;
const recent = new Set();

function update(text, fields = {}) {
  return {
    update_id: ++updateId,
    message: { message_id: ++messageId, date: 1763380000, chat: group, from: member, text, ...fields },
  };
}

async function send(body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": secret },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  const data = await res.text();
  assert.equal(res.status, 200, data);
  return data ? JSON.parse(data) : undefined;
}

function command(text, fields) {
  return update(text, {
    entities: [{ type: "bot_command", offset: 0, length: text.split(" ", 1)[0].length }], ...fields,
  });
}

const settings = (mode, fields) => send(command(`/babblesettings ${mode}`, { from: admin, ...fields }));
const babble = (prompt = "", fields) => send(command(`/babble@test_bot${prompt ? ` ${prompt}` : ""}`, fields));
const warmup = (samples) => new RegExp(`учится: ${samples}/${BABBLE_WARMUP} сообщений`, "u");

async function learnedReply(makeUpdate, predicate = () => true) {
  for (let i = 0; i < 12; i++) {
    const trigger = makeUpdate();
    const reply = await send(trigger);
    if (!reply || !isLearned.test(reply.text)) continue;
    assert.equal(reply.method, "sendMessage");
    assert.equal(reply.chat_id, group.id);
    assert.ok(reply.text.split(" ").length <= BABBLE_WORD_LIMIT);
    assert.ok(!recent.has(reply.text), `repeated a recent reply: ${reply.text}`);
    recent.add(reply.text);
    if (predicate(reply.text)) return { trigger, reply };
  }
  assert.fail("did not get a learned reply");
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

assert.match((await babble()).text, /выключена/u);
assert.equal(await send(update(undefined, mention())), undefined, "no default wordlist reply");
assert.equal(await settings("markov", { from: member }), undefined, "non-admin setting is ignored");
for (const text of sources) await send(update(text));
assert.match((await babble()).text, /выключена/u);
assert.equal(await send(command("/babblelearn on", { from: admin })), undefined);
assert.equal(await send(command("/babbleai all", { from: admin })), undefined);

await settings("markov");
assert.match((await babble()).text, warmup(0), "did not learn while off");
const first = update(sources[0]);
await send(first);
for (let i = 1; i < BABBLE_WARMUP - 1; i++) await send(update(sources[i % sources.length]));
await send({ ...first, update_id: ++updateId });
for (const fields of [
  { from: { ...member, is_bot: true } },
  { entities: [{ type: "text_link", offset: 0, length: 12, url: "https://example.invalid" }] },
  { has_protected_content: true },
  { forward_origin: { type: "hidden_user", date: 1763380000, sender_user_name: "someone" } },
  { via_bot: bot },
]) await send(update(sources[0], fields));
assert.match((await babble()).text, warmup(BABBLE_WARMUP - 1), "ineligible updates did not train the chain");

await settings("ai");
assert.match((await babble(question)).text, /ИИ сейчас недоступен/u, "offline AI does not fall back to Markov");
await send(update(sources[1]));
await settings("off");
await send(update(sources[2]));
await settings("markov");
assert.match((await babble()).text, warmup(BABBLE_WARMUP - 1), "the chain was paused in AI and off modes");
await send(update(sources[3]));

const original = { ...botMessage, from: member, message_id: 777, text: question };
const topical = await learnedReply(() => command("/babble", { reply_to_message: original }), (text) => text.endsWith("полосатый маяк."));
assert.equal(topical.reply.reply_parameters.message_id, original.message_id);
assert.equal(await send({ ...topical.trigger, update_id: ++updateId }), undefined, "explicit replays are ignored");

const mentioned = await learnedReply(() => update(undefined, mention("TeSt_BoT")));
assert.equal(mentioned.reply.reply_parameters.message_id, mentioned.trigger.message.message_id);
assert.equal(await send({ ...mentioned.trigger, update_id: ++updateId }), undefined, "automatic replays are ignored");
await learnedReply(() => update("Тестовый бот, как дела?", {
  entities: [{ type: "text_mention", offset: 0, length: "Тестовый бот".length, user: bot }],
}));
const { text: caption, entities: caption_entities } = mention();
await learnedReply(() => update(undefined, {
  photo: [{ file_id: "file", file_unique_id: "photo", width: 32, height: 32 }],
  caption, caption_entities,
}));
const topic = await learnedReply(() => update(undefined, {
  chat: { ...group, is_forum: true }, reply_to_message: botMessage, is_topic_message: true, message_thread_id: 19,
  sticker: { file_id: "file", file_unique_id: "sticker", width: 32, height: 32, type: "regular", is_animated: false, is_video: false },
}));
assert.equal(topic.reply.message_thread_id, 19);
assert.equal(topic.reply.reply_parameters.message_id, topic.trigger.message.message_id);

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
assert.match((await send(command("/roll 1d2", { reply_to_message: botMessage })))?.text, /^🎲 1d2 → [12]$/u);
assert.equal(await send(command("/roll@other_bot", { reply_to_message: botMessage })), undefined);
assert.equal(await send(command("/unknown@test_bot", { reply_to_message: botMessage })), undefined);

await settings("markov", { chat: otherGroup });
assert.match((await babble(question, { chat: otherGroup })).text, warmup(0), "models are isolated by group");
const reset = command("/babblesettings reset", { from: admin });
await send(reset);
assert.match((await babble()).text, warmup(0), "reset clears the chain while leaving Markov enabled");
await send(update(sources[0]));
await send({ ...reset, update_id: ++updateId });
assert.match((await babble()).text, warmup(1), "replayed reset does not clear new data");
console.log("Markov mode and babble webhook tests passed.");
