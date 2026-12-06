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
const tool = (args, name = "chat_history") => ({ choices: [{ message: { content: null, tool_calls: [{
  id: "lookup_1", type: "function", function: { name, arguments: JSON.stringify(args) },
}] } }] });

function inference({ model, input }) {
  const prompt = JSON.parse(input.messages.findLast(({ role }) => role === "user").content);
  if (model === READER) {
    readerCalls.push({ input, prompt });
    const [first] = prompt.messages;
    assert.ok(prompt.messages.every((entry) => !Object.hasOwn(entry, "author_id")));
    if (first.text === "Наблюдаем телескоп") {
      assert.ok(input.tools.some((entry) => entry.function.name === "filter_add"));
      if (input.messages.length === 2) return tool({ keyword: "Телескоп" }, "filter_add");
      assert.equal(JSON.parse(input.messages.at(-1).content).result, "added");
      return complete('{"notes":[],"wake":null}');
    }
    if (first.text === "Закрываем тему про телескоп") {
      if (input.messages.length === 2) return tool({ keyword: "телескоп" }, "filter_remove");
      if (input.messages.length === 4) {
        assert.equal(JSON.parse(input.messages.at(-1).content).result, "removed");
        return tool({ keyword: "настройка" }, "filter_remove");
      }
      assert.equal(input.tools, undefined);
      assert.equal(JSON.parse(input.messages.at(-1).content).result, "admin_owned");
      return complete('{"notes":[],"wake":null}');
    }
    const skipped = prompt.messages.find(({ text }) => text === "Телескоп без ответа");
    return complete(JSON.stringify({
      notes: first.text.includes("шкаф") ? [
        { key: "шкаф", text: longNote, source_id: first.message_id },
        { key: "fake", text: "Invalid source note", source_id: 9_999_999 },
      ] : [],
      // Try sending even if the reader wasn't granted permission. Worker must gate it.
      wake: { message_id: (skipped ?? first).message_id, reason: "Уместно ответить", chat_id: otherGroup.id },
    }));
  }
  assert.equal(model, DEFAULT_BABBLE_AI_MODEL);
  smartCalls.push({ input, prompt });
  const toolsUsed = input.messages.filter(({ role }) => role === "tool").length;
  if (prompt.request === "Продолжи обсуждение проекта") {
    assert.deepEqual(input.tools.map(({ function: { name } }) => name), ["chat_history", "filter_add", "filter_remove"]);
    if (!toolsUsed) return tool({ keyword: "Обсерватория" }, "filter_add");
    assert.equal(JSON.parse(input.messages.at(-1).content).result, "added");
  }
  if (prompt.request === "Проверь права на фильтры") {
    if (!toolsUsed) return tool({ keyword: "настройка" }, "filter_remove");
    if (toolsUsed === 1) {
      assert.equal(JSON.parse(input.messages.at(-1).content).result, "admin_owned");
      return tool({ keyword: "метеорит" }, "filter_add");
    }
    assert.equal(JSON.parse(input.messages.at(-1).content).result, "not_observed");
  }
  if (prompt.filter_keyword === "обсерватория") {
    if (!toolsUsed) return tool({ keyword: prompt.filter_keyword }, "filter_remove");
    assert.equal(JSON.parse(input.messages.at(-1).content).result, "removed");
    return complete("SKIP");
  }
  if (prompt.filter_keyword) return complete(prompt.request.includes("без ответа") ? "SKIP" : "Ответ на фильтр.");
  if (prompt.reader_hint) return complete(prompt.request.includes("молчи") ? "SKIP" : "Самостоятельный ответ.");
  if (prompt.request === "Проверь историю" && toolsUsed === 0) return tool({ message_id: requestedId });
  if (prompt.request === "Найди шкаф") {
    if (toolsUsed === 0) return tool({ query: "ШКАФ" });
    if (toolsUsed === 1) {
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
      result = { message_id: nextId++ };
      sent.push({ ...body, id: result.message_id });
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
async function waitFor(predicate) {
  for (let i = 0; i < 200 && !predicate(); i++) await delay(20);
  assert.ok(predicate(), "background work did not finish");
}
function inline({ message }) {
  const { reply_to_message: _, ...parent } = message;
  return parent;
}
async function ask(question, fields) {
  const count = sent.length;
  const index = smartCalls.length;
  assert.equal(await command(`/babble ${question}`, fields), undefined);
  await waitFor(() => sent.length > count);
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
  // Existing databases gain the reply metadata without losing their archive.
  await post("/test/legacy-history", { chatId: group.id });
  const before = sent.length;
  await alarm();
  assert.equal(sent.length, before, "memory on doesn't post without a prompt");
  assert.equal(readerCalls.length, 1);
  assert.equal(readerCalls[0].prompt.may_wake, false);
  assert.deepEqual(readerCalls[0].prompt.messages.map((m) => m.message_id), [source.message.message_id, recent.message.message_id]);
  await alarm();
  assert.equal(readerCalls.length, 1, "already read messages aren't charged again");

  const exact = await ask("Проверь историю");
  assert.deepEqual(exact[0].input.tools.map(({ function: { name } }) => name), ["chat_history"], "memory on doesn't expose filter writes");
  assert.deepEqual(exact[0].prompt.prior_turns.map((m) => m.message_id), [recent.message.message_id]);
  assert.deepEqual(lastTool(exact).messages, [{
    message_id: requestedId, topic: 8, author: user.first_name, text: source.message.text, reply_to_id: null, kind: "user",
  }]);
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

  await settings("memory on");
  const lena = { ...user, id: 302, first_name: "Лена" };
  const misha = { ...user, id: 303, first_name: "Миша" };
  const root = update("Хочу обсудить старую тему", { from: lena });
  await send(root);
  const ancestors = [root];
  for (let i = 0; i < 10; i++) {
    const latest = ancestors.at(-1);
    const turn = update(`Реплика ${i} в нужной ветке`, { from: i % 2 ? misha : lena, reply_to_message: inline(latest) });
    await send(turn);
    // Telegram only includes one quoted message, not its nested replies.
    await send(update(`Посторонний ответ ${i}`, { from: admin, reply_to_message: inline(latest) }));
    ancestors.push(turn);
  }
  const newest = ancestors.at(-1);
  const branch = (await ask("Продолжи нашу ветку", { reply_to_message: inline(newest), from: lena }))[0].prompt;
  assert.deepEqual(branch.prior_turns.map(({ message_id }) => message_id), ancestors.slice(-8).map(({ message }) => message.message_id));
  assert.deepEqual(branch.prior_turns.map(({ author }) => author), ancestors.slice(-8).map(({ message }) => message.from.first_name));
  assert.equal(branch.current_author, "Лена");
  assert.equal(branch.reply_to.author, "Миша");
  assert.equal(branch.current_speaker, branch.prior_turns.at(-2).speaker);
  assert.notEqual(branch.current_speaker, branch.reply_to.speaker);
  assert.ok(branch.prior_turns.every((entry) => !Object.hasOwn(entry, "author_id")));
  const previousAnswer = sent.at(-1);
  // Inspect the already-delivered answer as Telegram supplies it on a follow-up.
  const botParent = { ...inline(newest), message_id: previousAnswer.id, from: bot, text: previousAnswer.text };
  const followup = (await ask("Уточни это", { reply_to_message: botParent, from: misha }))[0];
  const beforeAnswer = JSON.parse(followup.input.messages.at(-3).content).prior_turns;
  assert.deepEqual(beforeAnswer.slice(-2).map(({ text, kind, author }) => ({ text, kind, author })), [
    { text: newest.message.text, kind: "user", author: "Миша" },
    { text: "Продолжи нашу ветку", kind: "prompt", author: "Лена" },
  ]);
  assert.deepEqual(followup.input.messages.at(-2), { role: "assistant", content: previousAnswer.text });
  assert.equal(followup.prompt.reply_to.speaker, "assistant");
  assert.equal(followup.prompt.prior_turns, undefined, "don't duplicate the assistant's answer in the user turn");
  assert.equal(followup.prompt.current_speaker, beforeAnswer.at(-2).speaker);
  const namesake = { ...misha, first_name: lena.first_name };
  const duplicateName = update("Реплика от тёзки", { from: namesake });
  await send(duplicateName);
  const twins = (await ask("Это кто?", { reply_to_message: inline(duplicateName), from: lena }))[0].prompt;
  assert.equal(twins.current_author, twins.reply_to.author);
  assert.notEqual(twins.current_speaker, twins.reply_to.speaker, "display names aren't used as identity");
  const redacted = (await ask("Что было в ответе?", { reply_to_message: { ...inline(newest), has_protected_content: true } }))[0];
  assert.equal(redacted.prompt.prior_turns, undefined, "no topic fallback when replying to protected content");
  assert.equal(redacted.prompt.reply_to, undefined);
  assert.equal(redacted.input.messages.length, 2);

  const filterGroup = { ...group, id: group.id - 2 };
  await settings("ai", { chat: filterGroup });
  const inFilterGroup = (text, fields = {}) => update(text, { chat: filterGroup, ...fields });
  await settings("filters add настройка", { chat: filterGroup });
  const noWake = smartCalls.length;
  await send(inFilterGroup("настройка компьютера"));
  assert.equal(smartCalls.length, noWake, "a filter is idle until proactive memory is enabled");
  await settings("memory proactive", { chat: filterGroup });
  await send(inFilterGroup("Наблюдаем телескоп"));
  await alarm(filterGroup);
  await settings("filters", { chat: filterGroup });
  assert.match(sent.at(-1).text, /телескоп \(читатель\)/u);
  assert.equal(await command("/babblesettings filters remove телескоп", { chat: filterGroup }), undefined, "only admins manage filters");
  const beforeSkipCalls = smartCalls.length;
  const beforeSkipSend = sent.length;
  await send(inFilterGroup("Смотрю телескопом"));
  await send(inFilterGroup("Телескоп защищён", { has_protected_content: true }));
  assert.equal(smartCalls.length, beforeSkipCalls, "only eligible whole-word matches trigger");
  const skip = inFilterGroup("Телескоп без ответа");
  await send(skip);
  await waitFor(() => smartCalls.length >= beforeSkipCalls + 1);
  assert.equal(smartCalls.at(-1).prompt.filter_keyword, "телескоп");
  await send({ ...skip, update_id: nextId++ });
  await alarm(filterGroup);
  assert.equal(smartCalls.length, beforeSkipCalls + 1, "a skipped keyword match isn't sent to the chat model again");
  assert.equal(sent.length, beforeSkipSend, "SKIP is never posted to Telegram");

  const live = inFilterGroup("ТЕЛЕСКОП пригодился", { message_thread_id: 37 });
  await send(live);
  await waitFor(() => sent.length > beforeSkipSend);
  assert.equal(sent.at(-1).text, "Ответ на фильтр.");
  assert.equal(sent.at(-1).chat_id, filterGroup.id);
  assert.equal(sent.at(-1).message_thread_id, 37);
  assert.equal(sent.at(-1).reply_parameters.message_id, live.message.message_id);
  assert.equal(sent.at(-1).disable_notification, true);
  // Let the reader see the already matched message before testing a new batch.
  await alarm(filterGroup);
  await send(inFilterGroup("Закрываем тему про телескоп"));
  await alarm(filterGroup);
  await settings("filters", { chat: filterGroup });
  assert.doesNotMatch(sent.at(-1).text, /телескоп/u);
  assert.match(sent.at(-1).text, /настройка \(админ\)/u);
  await settings("filters clear", { chat: filterGroup });
  assert.match(sent.at(-1).text, /Нет фильтров/u);

  const chatModelGroup = { ...group, id: group.id - 3 };
  const fields = { chat: chatModelGroup };
  await settings("ai", fields);
  await settings("memory proactive", fields);
  await settings("filters add настройка", fields);
  const project = update("Обсерватория — наш общий проект", fields);
  await send(project);
  const beforeReader = readerCalls.length;
  const added = await ask("Продолжи обсуждение проекта", { ...fields, reply_to_message: inline(project) });
  assert.equal(lastTool(added).result, "added");
  await settings("filters", fields);
  assert.match(sent.at(-1).text, /обсерватория \(чат-модель\)/u);
  await ask("Проверь права на фильтры", fields);
  const beforeModelSkip = { calls: smartCalls.length, sends: sent.length };
  await send(update("Как там обсерватория?", fields));
  await waitFor(() => smartCalls.length >= beforeModelSkip.calls + 2);
  assert.equal(lastTool(smartCalls).result, "removed");
  assert.equal(readerCalls.length, beforeReader, "the chat model can create a live filter without an alarm");
  await settings("filters", fields);
  assert.equal(sent.length, beforeModelSkip.sends + 1, "filter changes don't require a public response");
  assert.doesNotMatch(sent.at(-1).text, /обсерватория/u);
  assert.match(sent.at(-1).text, /настройка \(админ\)/u);
  assert.deepEqual(errors, []);
  console.log("Babble reply chains, keyword filters, memory, and proactive posting tests passed.");
} finally {
  await worker?.stop();
  await new Promise((resolve) => mock.close(resolve));
}
