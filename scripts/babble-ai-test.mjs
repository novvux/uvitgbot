// Exercise Workers AI and Telegram through local mocks; no live tokens or inference needed.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { unstable_dev } from "wrangler";
import { BABBLE_AI_TEXT_LIMIT, DEFAULT_BABBLE_AI_MODEL } from "../src/babble/ai.ts";

const group = { id: -1001234000001, type: "supergroup", title: "AI test" };
const bot = { id: 1, is_bot: true, first_name: "Bot", username: "test_bot" };
const admin = { id: 111, is_bot: false, first_name: "Admin" };
const user = { id: 201, is_bot: false, first_name: "Member" };
const calls = [];
const sent = [];
const mockErrors = [];
let releaseFirst;
const holdFirst = new Promise((resolve) => { releaseFirst = resolve; });

const mock = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    const method = req.url.split("/").at(-1);
    if (req.url === "/test/ai") {
      const prompt = JSON.parse(payload.input.messages.findLast(({ role }) => role === "user").content);
      calls.push({ ...payload, prompt });
      if (calls.length === 1) await holdFirst;
      if (prompt.request === "Проверка недоступности") {
        res.writeHead(503).end();
        return;
      }
      if (prompt.request === "Проверка квоты") {
        res.writeHead(429, { "x-test-ai-code": "3036" }).end();
        return;
      }
      const choice = prompt.request === "Проверка лимита токенов"
        ? { finish_reason: "length", message: { content: null, reasoning_content: "Не показывать" } }
        : { message: { content: "<think>Скрыто.</think> Это ответ ИИ.", reasoning_content: "Не показывать" } };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [choice] }));
      return;
    }
    let result = true;
    if (method === "getMe") result = bot;
    else if (method === "getChatMember") result = { user: { ...user, id: payload.user_id }, status: payload.user_id === admin.id ? "administrator" : "member" };
    else if (method === "sendMessage") {
      sent.push(payload);
      result = { message_id: 1000 + sent.length };
    } else assert.equal(method, "deleteMessage");
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result }));
  } catch (err) {
    mockErrors.push(err);
    res.writeHead(500).end();
  }
});
await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${mock.address().port}`;

let worker;
let nextMessage = 10;
function update(text, { from = user, ...fields } = {}) {
  const id = nextMessage++;
  return { update_id: id, message: { message_id: id, date: 1763380000, chat: group, from, text, ...fields } };
}
function command(text, fields) {
  const delivery = update(text, fields);
  delivery.message.entities = [{ type: "bot_command", offset: 0, length: text.split(/\s/u, 1)[0].length }];
  return delivery;
}
function from(id) {
  return { from: { ...user, id } };
}
async function send(update, headers = {}) {
  const response = await worker.fetch("/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "test", ...headers },
    body: JSON.stringify(update),
    signal: AbortSignal.timeout(5000),
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return text ? JSON.parse(text) : undefined;
}
async function waitFor(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await delay(20);
  }
  assert.fail("timed out waiting for background AI reply");
}
async function aiReply(update, prompt, target = update.message.message_id, expected = "Это ответ ИИ.") {
  const index = calls.length;
  const count = sent.length;
  assert.equal(await send(update), undefined, "acknowledge the webhook without an immediate Telegram reply");
  await waitFor(() => calls.length > index);
  if (index === 0) {
    assert.equal(sent.length, count, "webhook returned before inference finished");
    releaseFirst();
  }
  assert.equal(calls[index].model, DEFAULT_BABBLE_AI_MODEL);
  const { input, prompt: actual } = calls[index];
  assert.equal(actual.request, prompt.request);
  if (prompt.quoted_message) {
    const original = update.message.reply_to_message;
    assert.equal(actual.current_author, update.message.from.first_name);
    assert.equal(actual.reply_to.author, original.from.first_name);
    assert.equal(actual.reply_to.message_id, original.message_id);
    if (original.from.id === bot.id) {
      assert.equal(actual.reply_to.speaker, "assistant");
      assert.deepEqual(input.messages.at(-2), { role: "assistant", content: prompt.quoted_message });
      assert.equal(actual.prior_turns, undefined, "a bot reply isn't repeated as user text");
    } else {
      assert.equal(actual.prior_turns.at(-1).text, prompt.quoted_message);
      assert.equal(actual.prior_turns.at(-1).kind, original.from.is_bot ? "other_bot" : "user");
      assert.notEqual(actual.reply_to.speaker, "assistant");
    }
  } else assert.equal(actual.reply_to, undefined);
  if (DEFAULT_BABBLE_AI_MODEL === "@cf/google/gemma-4-26b-a4b-it") {
    assert.equal(calls[index].input.max_completion_tokens, 384);
    assert.deepEqual(calls[index].input.chat_template_kwargs, { enable_thinking: false });
    assert.equal(calls[index].input.reasoning_effort, undefined);
    assert.doesNotMatch(calls[index].input.messages[0].content, /\/no_think/u);
  } else assert.equal(calls[index].input.max_tokens, 256);
  await waitFor(() => sent.length > count);
  const reply = sent[count];
  assert.equal(reply.chat_id, update.message.chat.id);
  assert.equal(reply.reply_parameters.message_id, target);
  assert.equal(reply.text, expected);
  return reply;
}

try {
  worker = await unstable_dev("scripts/fixtures/mock-ai-worker.ts", {
    config: "wrangler.jsonc",
    env: "offline",
    local: true,
    persist: false,
    vars: { BOT_TOKEN: "FAKE", WEBHOOK_SECRET: "test", TELEGRAM_API_ROOT: origin, BABBLE_AI_MODEL: DEFAULT_BABBLE_AI_MODEL },
    logLevel: process.env.WRANGLER_LOG ?? "none",
    experimental: { forceLocal: true, watch: false, disableExperimentalWarning: true, disableDevRegistry: true, showInteractiveDevSession: false },
  });

  const aiStatus = async (fields = {}, setup = "") => {
    const count = sent.length;
    await send(command("/babblesettings status", { from: admin, ...fields }), { "x-test-ai-setup": setup });
    assert.equal(sent.length, count + 1);
    return sent[count].text;
  };
  assert.match(await aiStatus(), /Режим болтовни в этом чате: off/u);
  assert.match((await send(command("/babble"))).text, /выключена/u);
  assert.equal(await send(command("/babblesettings ai")), undefined, "members cannot enable AI");
  assert.match(await aiStatus(), /Режим болтовни в этом чате: off/u);
  assert.equal(await send(command("/babblesettings ai", { from: admin })), undefined);
  const status = await aiStatus();
  assert.match(status, /Режим болтовни в этом чате: ai/u);
  assert.ok(status.includes(DEFAULT_BABBLE_AI_MODEL));
  assert.match(await aiStatus({}, "disabled"), /ИИ выключен в настройках Worker/u);
  assert.match(await aiStatus({}, "missing"), /нет привязки AI/u);
  assert.match(await aiStatus({ has_protected_content: true }), /Защищённый текст не передаётся/u);
  assert.match(await aiStatus({ sender_chat: group }), /от своего имени/u);
  assert.equal(calls.length, 0, "status does not consume AI quota");
  await aiReply(command("/babble"), {});
  const asked = command("/babble@test_bot Почему небо голубое?");
  await aiReply(asked, { request: "Почему небо голубое?" });
  assert.equal(await send({ ...asked, update_id: 99999 }), undefined, "duplicate delivery is ignored");
  await aiReply(command("/babble Ещё вопрос?"), { request: "Ещё вопрос?" });

  const original = { message_id: 555, date: 1763380000, chat: group, from: admin, text: "Сколько дней в неделе?" };
  const inTopic = command("/babble", { ...from(202), reply_to_message: original, is_topic_message: true, message_thread_id: 44 });
  const toOriginal = await aiReply(inTopic, { quoted_message: original.text }, original.message_id);
  assert.equal(toOriginal.message_thread_id, 44);
  const caption = "У нас есть новый чайник.";
  await aiReply(command("/babble Что это?", {
    ...from(203), reply_to_message: { ...original, text: undefined, caption },
  }), { request: "Что это?", quoted_message: caption });
  await aiReply(command(`/babble ${"а".repeat(900)}`, { ...from(204), reply_to_message: { ...original, text: "б".repeat(900) } }),
    { request: "а".repeat(BABBLE_AI_TEXT_LIMIT), quoted_message: "б".repeat(BABBLE_AI_TEXT_LIMIT) });

  const protectedQuote = { ...original, has_protected_content: true };
  const protectedReply = await send(command("/babble", { ...from(205), reply_to_message: protectedQuote }));
  assert.equal(protectedReply.reply_parameters.message_id, original.message_id);
  assert.match(protectedReply.text, /не передаются в ИИ/u);
  await aiReply(command("/babble Что видно?", { ...from(206), reply_to_message: protectedQuote }), { request: "Что видно?" });
  const before = calls.length;
  assert.match((await send(command("/babble Чувствительный текст", { ...from(206), has_protected_content: true }))).text, /не передаются в ИИ/u);
  assert.match((await send(command("/babble Вопрос", from(206)), { "x-test-ai-setup": "missing" })).text, /ИИ сейчас недоступен/u);
  assert.equal(calls.length, before);

  const mentioned = "@test_bot Привет!";
  await aiReply(update(mentioned, { ...from(208), entities: [{ type: "mention", offset: 0, length: 9 }] }), { request: mentioned });
  await aiReply(update("И что?", { ...from(209), reply_to_message: { ...original, from: bot } }),
    { request: "И что?", quoted_message: original.text });
  await aiReply(command("/babble Это ты?", { reply_to_message: { ...original, from: { ...bot, id: 2, first_name: "OtherBot" } } }),
    { request: "Это ты?", quoted_message: original.text });
  const afterAll = calls.length;
  assert.equal(await send(update("Обычное сообщение", from(210))), undefined);
  assert.equal(calls.length, afterAll, "all mode still does not send unrelated chat");

  await aiReply(command("/babble Проверка недоступности", from(211)), { request: "Проверка недоступности" }, undefined, "ИИ сейчас недоступен. Попробуйте позже.");
  await aiReply(command("/babble Проверка квоты", from(213)), { request: "Проверка квоты" }, undefined, "Дневная квота Workers AI исчерпана. Попробуйте завтра.");
  await aiReply(command("/babble Проверка лимита токенов", from(214)), { request: "Проверка лимита токенов" }, undefined, "ИИ сейчас недоступен. Попробуйте позже.");
  await send(command("/babblesettings markov", { from: admin }));
  const beforeMarkov = calls.length;
  assert.match((await send(command("/babble Марков?"))).text, /учится: 0\//u);
  assert.equal(calls.length, beforeMarkov, "Markov does not fall back to AI during warmup");
  await send(command("/babblesettings off", { from: admin }));
  assert.match(await aiStatus(), /Режим болтовни в этом чате: off/u);
  assert.match((await send(command("/babble Вопрос", from(212)))).text, /выключена/u);
  assert.equal(calls.length, beforeMarkov);

  const privateChat = { id: user.id, type: "private", first_name: user.first_name };
  const dm = command("/babble Сколько дней?", { chat: privateChat });
  await aiReply(dm, { request: "Сколько дней?" });
  assert.equal(await send({ ...dm, update_id: 99998 }), undefined, "private replays are ignored");

  const seedLegacy = async (chat, mode, samples = 0) => {
    const response = await worker.fetch("/test/legacy", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "test" },
      body: JSON.stringify({ chatId: chat.id, mode, samples }),
    });
    assert.equal(response.status, 200);
  };
  const oldQuestions = { ...group, id: group.id - 1 };
  const oldMarkov = { ...group, id: group.id - 2 };
  const oldAll = { ...group, id: group.id - 3 };
  await seedLegacy(oldQuestions, "questions");
  await seedLegacy(oldMarkov, "questions", 5);
  await seedLegacy(oldAll, "all", 5);
  assert.match(await aiStatus({ chat: oldQuestions }), /Режим болтовни в этом чате: off/u, "don't widen question-only AI");
  assert.match(await aiStatus({ chat: oldMarkov }), /учится: 5\//u, "old Markov state is preserved");
  assert.match(await aiStatus({ chat: oldAll }), /Режим болтовни в этом чате: ai/u, "full AI takes precedence in a legacy conflict");
  await aiReply(command("/babble", { chat: oldAll }), {});
  await send(command("/babblesettings markov", { chat: oldAll, from: admin }));
  assert.match(await aiStatus({ chat: oldAll }), /учится: 5\//u, "previously trained state survives AI mode");

  await send(command("/babblesettings ai", { from: admin }));
  const beforeBurst = calls.length;
  const beforeDelivery = sent.length;
  // Exceed the previous per-chat daily cap, from the same user and without a pause.
  for (let i = 0; i < 65; i++) assert.equal(await send(command("/babble Вопрос")), undefined);
  await waitFor(() => calls.length === beforeBurst + 65 && sent.length === beforeDelivery + 65);
  assert.ok(sent.slice(beforeDelivery).every((reply) => reply.text === "Это ответ ИИ."));
  assert.deepEqual(mockErrors, []);
  console.log("Exclusive AI mode, quoted context, delivery, and uncapped request tests passed.");
} finally {
  releaseFirst();
  await worker?.stop();
  await new Promise((resolve) => mock.close(resolve));
}
