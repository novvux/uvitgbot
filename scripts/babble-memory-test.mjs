// Run local DO alarms with mock Workers AI models and Telegram. No live data or tokens.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { unstable_dev } from "wrangler";
import { DEFAULT_BABBLE_AI_MODEL } from "../src/babble/ai.ts";

const READER = "@cf/zai-org/glm-4.7-flash";
const group = { id: -1001234000010, type: "supergroup", title: "Тест", is_forum: true };
const otherGroup = { ...group, id: group.id - 1 };
const user = { id: 301, is_bot: false, first_name: "Гость" };
const admin = { ...user, id: 111, first_name: "Админ" };
const bot = { id: 1, is_bot: true, first_name: "Bot", username: "test_bot" };
const readerCalls = [];
const smartCalls = [];
const sent = [];
const errors = [];
const longNote = "«шкаф» — домашний сервер группы.";
let nextId = 100;
let requestedId;
let worker;

const complete = (content) => ({ choices: [{ message: { content } }] });
const tool = (args) => ({ choices: [{ message: { content: null, tool_calls: [{
  id: "lookup_1", type: "function", function: { name: "chat_history", arguments: JSON.stringify(args) },
}] } }] });

function inference({ model, input }) {
  const prompt = JSON.parse(input.messages[1].content);
  if (model === READER) {
    readerCalls.push({ input, prompt });
    const [first] = prompt.messages;
    return complete(JSON.stringify({
      notes: first.text.includes("шкаф") ? [
        { key: "шкаф", text: longNote, source_id: first.message_id },
        { key: "fake", text: "Invalid source note", source_id: 9_999_999 },
      ] : [],
      // Try sending even if the reader wasn't granted permission. Worker must gate it.
      wake: { message_id: first.message_id, reason: "Уместно ответить", chat_id: otherGroup.id },
    }));
  }
  assert.equal(model, DEFAULT_BABBLE_AI_MODEL);
  smartCalls.push({ input, prompt });
  if (prompt.reader_hint) return complete(prompt.quoted_message.includes("молчи") ? "SKIP" : "Самостоятельный ответ.");
  if (prompt.request === "Проверь историю" && input.messages.length === 2) return tool({ message_id: requestedId });
  if (prompt.request === "Найди шкаф") {
    if (input.messages.length === 2) return tool({ query: "ШКАФ" });
    if (input.messages.length === 4) {
      const [hit] = JSON.parse(input.messages.at(-1).content).messages;
      assert.equal(hit.message_id, requestedId);
      return tool({ message_id: hit.message_id });
    }
    assert.equal(input.tools, undefined, "two history lookups are the maximum");
  }
  return complete("Обычный ответ.");
}

const mock = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    if (req.url === "/test/ai") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(inference(body)));
      return;
    }
    const method = req.url.split("/").at(-1);
    let result = true;
    if (method === "getMe") result = bot;
    else if (method === "getChatMember") result = { user, status: body.user_id === admin.id ? "administrator" : "member" };
    else if (method === "sendMessage") {
      sent.push(body);
      result = { message_id: 1000 + sent.length };
    } else assert.equal(method, "deleteMessage");
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result }));
  } catch (err) {
    errors.push(err);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});
await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${mock.address().port}`;

function update(text, fields = {}) {
  const id = nextId++;
  return { update_id: id, message: {
    message_id: id, date: Math.floor(Date.now() / 1000), chat: group, from: user, text,
    is_topic_message: true, message_thread_id: 20, ...fields,
  } };
}
async function post(path, body) {
  const response = await worker.fetch(path, {
    method: "POST", headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "test" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(6000),
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return text ? JSON.parse(text) : undefined;
}
const send = (body) => post("/webhook", body);
const alarm = (chat = group) => post("/test/memory-alarm", { chatId: chat.id });
function command(text, fields) {
  return send(update(text, { entities: [{ type: "bot_command", offset: 0, length: text.split(" ", 1)[0].length }], ...fields }));
}
const settings = (option, fields = {}) => command(`/babblesettings ${option}`, { from: admin, ...fields });
async function ask(question, fields) {
  const count = sent.length;
  const index = smartCalls.length;
  assert.equal(await command(`/babble ${question}`, fields), undefined);
  for (let i = 0; i < 200 && sent.length === count; i++) await delay(20);
  assert.equal(sent[count]?.text, "Обычный ответ.");
  return smartCalls.slice(index);
}
const lastTool = (calls) => JSON.parse(calls.at(-1).input.messages.at(-1).content);

try {
  worker = await unstable_dev("scripts/fixtures/mock-ai-worker.ts", {
    config: "wrangler.jsonc", env: "offline", local: true, persist: false,
    vars: { BOT_TOKEN: "FAKE", WEBHOOK_SECRET: "test", TELEGRAM_API_ROOT: origin, BABBLE_AI_MODEL: DEFAULT_BABBLE_AI_MODEL },
    logLevel: process.env.WRANGLER_LOG ?? "none",
    experimental: { forceLocal: true, watch: false, disableExperimentalWarning: true, disableDevRegistry: true, showInteractiveDevSession: false },
  });
  await settings("memory on");
  assert.match(sent.at(-1).text, /выберите \/babblesettings ai/u);
  await settings("ai");
  await send(update("До включения памяти"));
  assert.equal(await command("/babblesettings memory proactive"), undefined, "only admins can enable memory");
  assert.equal(await post("/test/next-alarm", { chatId: group.id }), null, "no background reader by default");
  await alarm();
  assert.equal(readerCalls.length, 0);
  assert.equal((await ask("Что было?")).at(-1).input.tools, undefined);

  await settings("memory on");
  assert.ok(sent.at(-1).text.includes(READER));
  assert.ok(await post("/test/next-alarm", { chatId: group.id }) > Date.now(), "enabling memory schedules a durable alarm");
  const late = update("Поздно доставленная реплика", { message_thread_id: 41 });
  const source = update("Слово шкаф означает домашний сервер", { message_thread_id: 8 });
  requestedId = source.message.message_id;
  await send(source);
  await send({ ...source, update_id: nextId++ });
  const protectedUpdate = update("Запретная цитата", { has_protected_content: true });
  await send(protectedUpdate);
  await send(update("Ссылка на https://example.test"));
  await send(update("Пересланная реплика", { forward_origin: { type: "hidden_user", date: 123, sender_user_name: "X" } }));
  const recent = update("Обычное сообщение в теме");
  await send(recent);
  const before = sent.length;
  await alarm();
  assert.equal(sent.length, before, "memory on doesn't post without a prompt");
  assert.equal(readerCalls.length, 1);
  assert.equal(readerCalls[0].prompt.may_wake, false);
  assert.deepEqual(readerCalls[0].prompt.messages.map((m) => m.message_id), [source.message.message_id, recent.message.message_id]);
  await alarm();
  assert.equal(readerCalls.length, 1, "already read messages aren't charged again");

  const exact = await ask("Проверь историю");
  assert.equal(exact[0].input.tools[0].function.name, "chat_history");
  assert.deepEqual(exact[0].prompt.recent_messages.map((m) => m.message_id), [recent.message.message_id]);
  assert.deepEqual(lastTool(exact).messages, [{ message_id: requestedId, topic: 8, author: user.first_name, text: source.message.text }]);
  const search = await ask("Найди шкаф");
  assert.equal(search.length, 3, "search followed by exact lookup");
  assert.deepEqual(search[0].prompt.memory_notes, [longNote]);
  assert.equal(lastTool(search).messages[0].message_id, requestedId);

  await settings("ai", { chat: otherGroup });
  await settings("memory on", { chat: otherGroup });
  assert.deepEqual(lastTool(await ask("Проверь историю", { chat: otherGroup })).messages, [], "history never crosses groups");
  requestedId = protectedUpdate.message.message_id;
  assert.deepEqual(lastTool(await ask("Проверь историю")).messages, [], "protected messages aren't retrievable");

  await settings("memory proactive");
  await send(late);
  const beforeWake = sent.length;
  await alarm();
  assert.equal(readerCalls.at(-1).prompt.messages[0].message_id, late.message.message_id, "late delivery below the prior ID still gets read");
  assert.equal(readerCalls.at(-1).prompt.may_wake, true);
  assert.equal(sent.length, beforeWake + 1);
  assert.equal(sent.at(-1).text, "Самостоятельный ответ.");
  assert.equal(sent.at(-1).chat_id, group.id, "inference can't choose the recipient");
  assert.equal(sent.at(-1).message_thread_id, 41);
  assert.equal(sent.at(-1).reply_parameters.message_id, late.message.message_id);
  assert.equal(sent.at(-1).disable_notification, true);
  await send(update("Ещё один повод ответить"));
  await alarm();
  assert.equal(sent.length, beforeWake + 1, "proactive cooldown doesn't stop reading, only posting");
  assert.equal(readerCalls.at(-1).prompt.may_wake, false);

  await settings("memory proactive", { chat: otherGroup });
  await send(update("Лучше молчи", { chat: otherGroup }));
  const beforeSkip = sent.length;
  await alarm(otherGroup);
  assert.equal(sent.length, beforeSkip, "the smart model can decline a wake request");

  await post("/test/expire-history", { chatId: group.id });
  requestedId = source.message.message_id;
  const expired = await ask("Проверь историю", { message_thread_id: 8 });
  assert.deepEqual(lastTool(expired).messages, []);
  assert.deepEqual(expired[0].prompt.memory_notes, [longNote], "notes outlive raw history");
  await settings("memory clear");
  const cleared = await ask("Проверь историю", { message_thread_id: 8 });
  assert.deepEqual(cleared[0].prompt.memory_notes, []);
  assert.deepEqual(lastTool(cleared).messages, []);
  await settings("memory off");
  await send(update("Не записывать после отключения"));
  const afterOff = readerCalls.length;
  await alarm();
  assert.equal(readerCalls.length, afterOff);
  assert.equal((await ask("Что было?")).at(-1).input.tools, undefined);
  assert.deepEqual(errors, []);
  console.log("Babble memory, alarm batching, history tools, retention, and proactive posting tests passed.");
} finally {
  await worker?.stop();
  await new Promise((resolve) => mock.close(resolve));
}
