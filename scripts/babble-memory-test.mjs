// Run local DO alarms with mock Workers AI models and Telegram. No live data or tokens.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { unstable_dev } from "wrangler";
import { DEFAULT_BABBLE_AI_MODEL, PREMIUM_BABBLE_AI_MODEL } from "../src/babble/ai.ts";
import { editFilter, listFilters, matchFilter } from "../src/babble/filters.ts";
import { PREFERENCE_TTL_MS } from "../src/babble/preferences.ts";
import { PROFILE_TTL_MS } from "../src/babble/profiles.ts";

// Legacy rules that are still active are kept; the stored copy no longer has an expiry.
const filtersKey = "babble:filters:v1";
const values = new Map([[filtersKey, [
  { keyword: "старый", source: "reader", expiresAt: 100 },
  { keyword: "действующий", source: "chat", expiresAt: 300 },
  { keyword: "ручной", source: "admin" },
]]]);
const kv = { get: (key) => values.get(key), put: (key, value) => values.set(key, value) };
const activeFilters = [{ keyword: "действующий", source: "chat" }, { keyword: "ручной", source: "admin" }];
assert.deepEqual(listFilters(kv, 200), activeFilters);
assert.deepEqual(listFilters(kv, 10 * 86_400_000), activeFilters);
assert.equal(editFilter(kv, { op: "remove", keyword: "действующий" }, "reader", 300), "other_model_owned");
assert.equal(editFilter(kv, { op: "add", keyword: "действующий" }, "reader", 300), "other_model_owned");
assert.equal(editFilter(kv, { op: "add", keyword: "новый" }, "reader", 300), "added");
assert.deepEqual(listFilters(kv, 10 * 86_400_000), [...activeFilters, { keyword: "новый", source: "reader" }]);

assert.equal(editFilter(kv, { op: "add", keyword: "ручной", context: "https://example.test" }, "admin", 300), "invalid_context");
assert.equal(editFilter(kv, { op: "add", keyword: "ручной", context: "д".repeat(161) }, "admin", 300), "invalid_context");
assert.equal(editFilter(kv, { op: "add", keyword: "ручной", context: " Тема группы " }, "admin", 300), "added");
assert.equal(editFilter(kv, { op: "add", keyword: "ручной" }, "admin", 300), "added");
assert.deepEqual(matchFilter(kv, "Ручной, новый", 10 * 86_400_000), { ...activeFilters[1], context: "Тема группы" });
assert.equal(editFilter(kv, { op: "add", keyword: "ручной", context: " " }, "admin", 300), "added");
assert.deepEqual(matchFilter(kv, "Ручной, новый", 10 * 86_400_000), activeFilters[1]);
assert.deepEqual(matchFilter(kv, "сверхновый прибор", 10 * 86_400_000), { keyword: "новый", source: "reader" });
assert.equal(editFilter(kv, { op: "add", keyword: "Ёлочный шар" }, "admin", 300), "added");
assert.deepEqual(matchFilter(kv, "два ЕЛОЧНЫХ шара", 300), undefined, "substrings aren't fuzzy or stemmed");
assert.deepEqual(matchFilter(kv, "цвет ёлочный, шарик", 300), { keyword: "елочный шар", source: "admin" });

const READER = "@cf/zai-org/glm-4.7-flash";
const group = { id: -1001234000010, type: "supergroup", title: "Тест", is_forum: true };
const otherGroup = { ...group, id: group.id - 1 };
const user = { id: 301, is_bot: false, first_name: "Гость" };
const admin = { ...user, id: 111, first_name: "Админ" };
const bot = { id: 1, is_bot: true, first_name: "Bot", username: "test_bot" };
const readerCalls = [];
const smartCalls = [];
const sent = [];
const reactions = [];
const chatReactions = new Map();
const errors = [];
const longNote = "«шкаф» — домашний сервер группы.";
const telescopeContext = "Советы по выбору оптики";
const adminContext = "Настройка домашнего компьютера";
const projectContext = "Обсуждение строительства";
const proactiveSignoff = { key: "signature", kind: "style", text: "заканчивай каждое сообщение словом «увы»." };
let nextId = 100;
let requestedId;
let readerInference;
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
    assert.ok(prompt.messages.every((entry) => !Object.hasOwn(entry, "author_id") && !Object.hasOwn(entry, "sent_at")));
    assert.ok(!prompt.filters?.some((entry) => Object.hasOwn(entry, "context")), "filter context isn't reader evidence");
    if (readerInference) return complete(JSON.stringify(readerInference(prompt, input)));
    if (!first) return complete('{"notes":[],"style":[]}');
    if (first.text === "Проверка сроков заметок") {
      assert.match(input.messages[0].content, /ttl_hours — целое число часов хранения от 1 до 720/u);
      return complete(JSON.stringify({ notes: [
        { key: "эскиз", text: "Обсуждаем эскиз сегодня.", ttl_hours: 2 },
        { key: "проект", text: "Долгосрочный проект группы.", ttl_hours: 48 },
        { key: "предел", text: "Проверяем верхнюю границу.", ttl_hours: 58982 },
        { key: "пропуск", text: "Пропущен срок хранения." },
        { key: "строка", text: "Неверный тип срока хранения.", ttl_hours: "12" },
        { key: "дробь", text: "Неверный дробный срок.", ttl_hours: 2.5 },
        { key: "лишняя", text: "Лишняя заметка сверх лимита пачки.", ttl_hours: 24 },
      ].map((note) => ({ ...note, source_id: first.message_id, expires_at: Date.UTC(58982, 0, 1) })) }));
    }
    if (first.text === "Обновление срока заметки") {
      return complete(JSON.stringify({ notes: [
        { key: "проект", text: "Срок проекта изменился.", ttl_hours: 1, source_id: first.message_id },
      ] }));
    }
    if (first.text === "Проверка сводки темы") {
      return complete(JSON.stringify({ notes: [], summaries: [
        { source_id: first.message_id, text: "Тема: проверяем сводку.", ttl_hours: 24 },
      ] }));
    }
    if (first.text.startsWith("Интервал: ")) {
      return complete(JSON.stringify({ notes: [], poll_minutes: Number(first.text.split(": ")[1]) }));
    }
    if (first.text.startsWith("Реакция ")) {
      return complete(JSON.stringify({
        notes: [],
        // Even if GLM proposes both, a reaction takes priority and must never fall back to text.
        wake: { message_id: first.message_id, reason: "Можно ответить" },
        reaction: {
          message_id: first.text === "Реакция на защищённое" ? requestedId : first.message_id,
          emoji: first.text === "Реакция чужим эмодзи" ? "🔥" : "❤️",
          chat_id: otherGroup.id,
        },
      }));
    }
    if (first.text === "Наблюдаем телескоп") {
      assert.ok(input.tools.some((entry) => entry.function.name === "filter_add"));
      if (input.messages.length === 2) return tool({ keyword: "Телескоп", context: telescopeContext }, "filter_add");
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
  assert.ok(model === DEFAULT_BABBLE_AI_MODEL || model === PREMIUM_BABBLE_AI_MODEL, `unexpected chat model: ${model}`);
  smartCalls.push({ input, prompt });
  const toolsUsed = input.messages.filter(({ role }) => role === "tool").length;
  if (prompt.request === `Бабл, ${proactiveSignoff.text}`) {
    if (!toolsUsed) {
      assert.deepEqual(input.tools.map(({ function: { name } }) => name), ["remember"]);
      return tool(proactiveSignoff, "remember");
    }
    assert.deepEqual(JSON.parse(input.messages.at(-1).content), { result: "saved", entry: proactiveSignoff });
    return complete("Запомнил.");
  }
  if (prompt.request === "Продолжи обсуждение проекта") {
    assert.deepEqual(input.tools.map(({ function: { name } }) => name), ["chat_history", "filter_add", "filter_remove"]);
    if (!toolsUsed) return tool({ keyword: "Обсерватория", context: projectContext }, "filter_add");
    assert.equal(JSON.parse(input.messages.at(-1).content).result, "added");
  }
  if (prompt.request === "Бабл, следи за словом пузырь") {
    if (!toolsUsed) {
      return complete('Точно, надуть пузырь — это весело, но рано или поздно он всё равно лопнет.\n{\n  "tool": "filter_add",\n  "arguments": {\n    "keyword": "пузырь",\n    "context": "Обсуждение экономических пузырей"\n  }\n}');
    }
    assert.equal(input.messages.at(-2).content, "Точно, надуть пузырь — это весело, но рано или поздно он всё равно лопнет.");
    assert.equal(input.messages.at(-2).tool_calls?.[0]?.function?.name, "filter_add");
    assert.equal(JSON.parse(input.messages.at(-1).content).result, "added");
    return complete("Буду следить за словом.");
  }
  if (prompt.request === "Проверь права на фильтры") {
    assert.ok(prompt.filters.some(({ keyword }) => keyword === "обсерватория"));
    assert.ok(!JSON.stringify(prompt).includes(projectContext), "normal turns don't get a filter's purpose");
    if (!toolsUsed) return tool({ keyword: "настройка" }, "filter_remove");
    if (toolsUsed === 1) {
      assert.equal(JSON.parse(input.messages.at(-1).content).result, "admin_owned");
      return tool({ keyword: "метеорит" }, "filter_add");
    }
    assert.equal(JSON.parse(input.messages.at(-1).content).result, "not_observed");
  }
  if (prompt.request === "Сними устаревший фильтр") {
    if (!toolsUsed) return tool({ keyword: "обсерватория" }, "filter_remove");
    assert.equal(JSON.parse(input.messages.at(-1).content).result, "removed");
  }
  if (prompt.trigger) {
    assert.equal(prompt.request, undefined, "a filter match isn't a request to the bot");
    assert.equal(prompt.memory_notes, undefined);
    assert.equal(prompt.filters, undefined);
    assert.ok(!input.tools?.some(({ function: { name } }) => name === "chat_history"));
    if (prompt.trigger.keyword === "обсерватория") {
      assert.equal(prompt.trigger.context, projectContext);
      if (!toolsUsed) return tool({ keyword: prompt.trigger.keyword }, "filter_remove");
      if (toolsUsed === 1) {
        assert.equal(JSON.parse(input.messages.at(-1).content).result, "triggering_filter");
        return tool({ message_id: requestedId }); // Simulate a call to an unavailable tool.
      }
      assert.deepEqual(JSON.parse(input.messages.at(-1).content), { error: "History lookup unavailable" });
      return complete("SKIP");
    }
    if (prompt.message === "Неудачная настройка") {
      assert.deepEqual(prompt.trigger, { type: "keyword_filter", keyword: "настройка" }, "bare filters remain valid");
      return { choices: [{ finish_reason: "length", message: { content: null } }] };
    }
    return complete(prompt.message.includes("без ответа") ? "SKIP" : "Ответ на фильтр.");
  }
  if (prompt.addressee?.reason === "follow_up" && prompt.request === "Ты уже ответил, Лена?") return complete("SKIP");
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
    else if (method === "getChat") result = { ...group, id: body.chat_id, available_reactions: chatReactions.get(body.chat_id) };
    else if (method === "setMessageReaction") reactions.push(body);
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
async function assertNextPoll(chat, minutes) {
  const alarmAt = await post("/test/next-alarm", { chatId: chat.id });
  const delayMs = alarmAt - Date.now();
  assert.ok(Math.abs(delayMs - minutes * 60_000) < 10_000, `expected a ${minutes}-minute poll delay, got ${delayMs}ms`);
}
function command(text, fields) {
  return send(update(text, { entities: [{ type: "bot_command", offset: 0, length: text.split(" ", 1)[0].length }], ...fields }));
}
const settings = (option, fields = {}) => command(`/babblesettings ${option}`, { from: admin, ...fields });
async function waitFor(predicate) {
  for (let i = 0; i < 200; i++) {
    if (await predicate()) return;
    await delay(20);
  }
  assert.fail("background work did not finish");
}
async function waitForFilterStatus(fields, pattern) {
  await waitFor(async () => {
    await settings("filters", fields);
    return pattern.test(sent.at(-1).text);
  });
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
const systemPrompt = (call) => call.input.messages[0].content;
async function readOnce(chat, infer) {
  const before = readerCalls.length;
  readerInference = infer;
  try {
    await delay(5); // Include updates from the previous millisecond in the reader batch.
    await alarm(chat);
  } finally {
    readerInference = undefined;
  }
  assert.equal(readerCalls.length, before + 1, "learn during the usual reader inference, not a separate call");
}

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
  await assertNextPoll(group, 5);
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
  assert.deepEqual(branch.prior_turns.map(({ message_id }) => message_id), ancestors.slice(-12).map(({ message }) => message.message_id));
  assert.deepEqual(branch.prior_turns.map(({ author }) => author), ancestors.slice(-12).map(({ message }) => message.from.first_name));
  assert.equal(branch.current_author, "Лена");
  assert.equal(branch.reply_to.author, "Миша");
  assert.equal(branch.current_speaker, branch.prior_turns.at(-2).speaker);
  assert.notEqual(branch.current_speaker, branch.reply_to.speaker);
  assert.equal(branch.current_author_id, lena.id);
  assert.equal(branch.reply_to.author_id, misha.id);
  assert.deepEqual(branch.prior_turns.map(({ author_id }) => author_id), ancestors.slice(-12).map(({ message }) => message.from.id));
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
  assert.notEqual(twins.current_author_id, twins.reply_to.author_id);
  const renamedLena = { ...lena, first_name: "Елена", username: "lena_new" };
  await send(update("Новое имя в другой теме", { from: renamedLena, message_thread_id: 97 }));
  requestedId = root.message.message_id;
  const renamedHistory = await ask("Проверь историю", { reply_to_message: inline(root), from: misha });
  for (const entry of [renamedHistory[0].prompt.reply_to, renamedHistory[0].prompt.prior_turns.at(-1), lastTool(renamedHistory).messages[0]]) {
    assert.equal(entry.author_id, lena.id);
    assert.equal(entry.author, renamedLena.first_name);
    assert.equal(entry.author_username, renamedLena.username, "retained turns and history tools use the latest identity, across topics");
  }
  const redacted = (await ask("Что было в ответе?", { reply_to_message: { ...inline(newest), has_protected_content: true } }))[0];
  assert.equal(redacted.prompt.prior_turns, undefined, "no topic fallback when replying to protected content");
  assert.equal(redacted.prompt.reply_to, undefined);
  assert.equal(redacted.input.messages.length, 2);

  const filterGroup = { ...group, id: group.id - 2 };
  await settings("ai", { chat: filterGroup });
  const inFilterGroup = (text, fields = {}) => update(text, { chat: filterGroup, ...fields });
  await settings(`FILTERS ADD настройка | ${adminContext}`, { chat: filterGroup });
  assert.ok(sent.at(-1).text.includes(`настройка (админ) — ${adminContext}`));
  const noWake = smartCalls.length;
  await send(inFilterGroup("настройка компьютера"));
  assert.equal(smartCalls.length, noWake, "a filter is idle until proactive memory is enabled");
  await settings("memory proactive", { chat: filterGroup });
  const beforeReaderSkip = sent.length;
  await send(inFilterGroup("Лучше молчи, читатель"));
  await alarm(filterGroup);
  assert.equal(smartCalls.at(-1).prompt.request, "Лучше молчи, читатель");
  assert.equal(sent.length, beforeReaderSkip, "a reader wake declined with SKIP still reserves the reader's own budget");
  const telescope = inFilterGroup("Наблюдаем телескоп");
  await send(telescope);
  await alarm(filterGroup);
  await settings("filters", { chat: filterGroup });
  assert.ok(sent.at(-1).text.includes(`телескоп (читатель) — ${telescopeContext}`));
  assert.equal(await command("/babblesettings filters remove телескоп", { chat: filterGroup }), undefined, "only admins manage filters");
  const beforeSkipCalls = smartCalls.length;
  const beforeSkipSend = sent.length;
  await send(inFilterGroup("Смотрю на небо"));
  await send(inFilterGroup("Телескоп защищён", { has_protected_content: true }));
  assert.equal(smartCalls.length, beforeSkipCalls, "unmatched and protected messages don't trigger live filters");
  const parent = inFilterGroup("Вчера проверили крепление", { reply_to_message: inline(telescope) });
  await send(parent);
  await send(inFilterGroup("Посторонний разговор в той же теме"));
  const skip = inFilterGroup("Телескоп без ответа", { reply_to_message: inline(parent) });
  await send(skip);
  await waitFor(() => smartCalls.length >= beforeSkipCalls + 1);
  const filterPrompt = smartCalls.at(-1).prompt;
  assert.deepEqual(filterPrompt.trigger, { type: "keyword_filter", keyword: "телескоп", context: telescopeContext });
  assert.equal(filterPrompt.message, skip.message.text);
  assert.equal(filterPrompt.reply_to.message_id, parent.message.message_id);
  assert.deepEqual(filterPrompt.prior_turns.map(({ text }) => text), [telescope.message.text, parent.message.text]);
  assert.ok(!JSON.stringify(filterPrompt).includes(adminContext), "unmatched filters don't leak into this turn");
  await send({ ...skip, update_id: nextId++ });
  await alarm(filterGroup);
  assert.equal(smartCalls.length, beforeSkipCalls + 1, "a skipped keyword match isn't sent to the chat model again");
  assert.equal(sent.length, beforeSkipSend, "SKIP is never posted to Telegram");
  await waitForFilterStatus({ chat: filterGroup }, /ИИ решил не отвечать \(SKIP\)/u);
  await settings("filters test Большой ТЕЛЕСКОП.", { chat: filterGroup });
  assert.match(sent.at(-1).text, /Совпадение: «телескоп». ИИ не вызывался/u);
  assert.match(sent.at(-1).text, /проверок 23, ответов 12/u);
  await settings("filters test телескопом", { chat: filterGroup });
  assert.match(sent.at(-1).text, /Совпадение: «телескоп». ИИ не вызывался/u);
  await settings("filters test объектив", { chat: filterGroup });
  assert.match(sent.at(-1).text, /Нет совпадения/u);
  assert.equal(smartCalls.length, beforeSkipCalls + 1, "probes consume no inference");

  await send(inFilterGroup("Это отдельный разговор", { message_thread_id: 37 }));
  const live = inFilterGroup(`${"Подробное сообщение. ".repeat(60)}ТЕЛЕСКОПОМ воспользовались`, { message_thread_id: 37 });
  const beforeLive = sent.length;
  await send(live);
  await waitFor(() => sent.length > beforeLive);
  assert.match(smartCalls.at(-1).prompt.message, /ТЕЛЕСКОПОМ воспользовались/u, "match substrings beyond prompt and archive truncation");
  assert.equal(smartCalls.at(-1).prompt.prior_turns, undefined, "a non-reply gets no other messages from its topic");
  assert.equal(sent.at(-1).text, "Ответ на фильтр.");
  assert.equal(sent.at(-1).chat_id, filterGroup.id);
  assert.equal(sent.at(-1).message_thread_id, 37);
  assert.equal(sent.at(-1).reply_parameters.message_id, live.message.message_id);
  assert.equal(sent.at(-1).disable_notification, true);
  const filteredReply = sent.at(-1);
  await waitForFilterStatus({ chat: filterGroup }, /ответ отправлен/u);
  assert.match(sent.at(-1).text, /проверок 22, ответов 11/u);
  assert.match(sent.at(-1).text, /Пауза после ответа до/u);
  const continued = (await ask("Уточни свой ответ", {
    chat: filterGroup, message_thread_id: 37,
    reply_to_message: { ...inline(live), message_id: filteredReply.id, from: bot, text: filteredReply.text },
  }))[0];
  assert.ok(continued.input.messages.some(({ role, content }) => role === "assistant" && content === filteredReply.text));
  assert.ok(!JSON.stringify(continued.input.messages).includes(telescopeContext), "trigger context isn't retained in turns");
  const callsDuringCooldown = smartCalls.length;
  await send(inFilterGroup("Ещё телескоп"));
  assert.equal(smartCalls.length, callsDuringCooldown, "a live reply starts its own short cooldown");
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
  const bubbleCalls = smartCalls.length;
  const beforeBubble = sent.length;
  await send(command("/babble Бабл, следи за словом пузырь", fields));
  await waitFor(() => sent.length > beforeBubble);
  assert.equal(sent[beforeBubble].text, "Буду следить за словом.");
  assert.doesNotMatch(sent[beforeBubble].text, /filter_add|"tool"|"arguments"/u);
  assert.equal(smartCalls.length, bubbleCalls + 2, "an embedded tool call still gets a follow-up completion");
  await settings("filters", fields);
  assert.match(sent.at(-1).text, /пузырь \(чат-модель\)/u);
  await ask("Проверь права на фильтры", fields);
  const beforeModelSkip = { calls: smartCalls.length, sends: sent.length };
  await send(update("Как там обсерватория?", fields));
  await waitFor(() => smartCalls.length >= beforeModelSkip.calls + 3);
  assert.equal(readerCalls.length, beforeReader, "the chat model can create a live filter without an alarm");
  assert.equal(sent.length, beforeModelSkip.sends, "filter checks don't require a public response");
  await waitForFilterStatus(fields, /ИИ решил не отвечать \(SKIP\)/u);
  assert.match(sent.at(-1).text, /обсерватория \(чат-модель\)/u, "skipping a match cannot forget the rule");
  await ask("Сними устаревший фильтр", fields);
  await settings("filters", fields);
  assert.doesNotMatch(sent.at(-1).text, /обсерватория/u);
  assert.match(sent.at(-1).text, /настройка \(админ\)/u);
  await send(update("Неудачная настройка", fields));
  await waitForFilterStatus(fields, /ошибка Workers AI/u);
  assert.match(sent.at(-1).text, /настройка \(админ\)/u, "failed inference doesn't delete the rule");
  const adaptiveGroup = { ...group, id: group.id - 4 };
  const adaptive = { chat: adaptiveGroup };
  const read = (text, fields) => send(update(text, { ...adaptive, ...fields }));
  await settings("ai", adaptive);
  await settings("memory on", adaptive);
  await assertNextPoll(adaptiveGroup, 5);
  await read("Интервал: 9");
  // Leave messages in the queue after the first bounded batch so changing the interval must replace an earlier alarm.
  for (let i = 0; i < 65; i++) await read(`Реплика ${i}. ${"Слова про текущие новости. ".repeat(20)}`);
  await alarm(adaptiveGroup);
  assert.equal(readerCalls.at(-1).prompt.poll_minutes, 5);
  await assertNextPoll(adaptiveGroup, 9);
  await alarm(adaptiveGroup);
  assert.equal(readerCalls.at(-1).prompt.poll_minutes, 9);
  await read("Интервал: 1");
  await alarm(adaptiveGroup);
  await settings("memory", adaptive);
  assert.match(sent.at(-1).text, /Интервал читателя: 9 мин/u, "out-of-range changes are ignored");
  await read("Интервал: 3");
  await alarm(adaptiveGroup);
  await read("Реакция на поздравление");
  await assertNextPoll(adaptiveGroup, 3);
  await alarm(adaptiveGroup);
  assert.equal(readerCalls.at(-1).prompt.poll_minutes, 3);
  assert.deepEqual(readerCalls.at(-1).prompt.reaction_emojis, []);
  assert.deepEqual(reactions, [], "memory on does not permit reactions");

  await settings("memory proactive", adaptive);
  const beforeReactions = { sent: sent.length, smart: smartCalls.length };
  chatReactions.set(adaptiveGroup.id, []);
  await read("Реакция на поздравление");
  await alarm(adaptiveGroup);
  assert.deepEqual(readerCalls.at(-1).prompt.reaction_emojis, [], "Telegram disabled reactions in this chat");
  assert.deepEqual(reactions, []);
  chatReactions.set(adaptiveGroup.id, [{ type: "emoji", emoji: "❤" }, { type: "custom_emoji", custom_emoji_id: "123" }]);
  const oldDate = Math.floor(Date.now() / 1000) - 12 * 60;
  for (const text of ["Реакция на старое сообщение", "Устаревший вопрос"]) {
    await read(text, { date: oldDate });
    await read("Свежая реплика в другом разговоре", { message_thread_id: 37 });
    await alarm(adaptiveGroup);
    assert.equal(readerCalls.at(-1).prompt.may_wake, true);
    assert.deepEqual(readerCalls.at(-1).prompt.messages.map(({ can_engage }) => can_engage), [false, true]);
  }
  const protectedReaction = update("Защищённая реплика", { ...adaptive, has_protected_content: true });
  await send(protectedReaction);
  requestedId = protectedReaction.message.message_id;
  await read("Реакция на защищённое");
  await alarm(adaptiveGroup);
  await read("Реакция чужим эмодзи");
  await alarm(adaptiveGroup);
  assert.deepEqual(reactions, [], "stale messages, protected targets, and unavailable emoji cannot be reacted to");
  assert.equal(smartCalls.length, beforeReactions.smart, "the reader cannot wake the chat model on an old message");

  const reactable = update("Реакция на поздравление", { ...adaptive, message_thread_id: 37 });
  await send(reactable);
  await alarm(adaptiveGroup);
  assert.deepEqual(readerCalls.at(-1).prompt.reaction_emojis, ["❤"]);
  assert.deepEqual(reactions, [{ chat_id: adaptiveGroup.id, message_id: reactable.message.message_id, reaction: [{ type: "emoji", emoji: "❤" }] }]);
  await send({ ...reactable, update_id: nextId++ });
  await send(update(undefined, { ...adaptive, sticker: {
    file_id: "sticker-cooldown", file_unique_id: "sticker-cooldown", type: "regular", width: 128, height: 128,
    is_animated: false, is_video: false,
  } }));
  await read("Реакция на второе поздравление");
  await alarm(adaptiveGroup);
  assert.deepEqual(readerCalls.at(-1).prompt.reaction_emojis, [], "reactions have their own cooldown");
  assert.equal(reactions.length, 1);
  assert.equal(sent.length, beforeReactions.sent, "reactions never send text");
  assert.equal(smartCalls.length, beforeReactions.smart, "emoji reactions don't invoke the chat model");
  const retentionGroup = { ...group, id: group.id - 5 };
  const retention = { chat: retentionGroup };
  const getNotes = () => post("/test/notes", { chatId: retentionGroup.id });
  const noteAlarm = () => post("/test/next-alarm", { chatId: retentionGroup.id });
  function assertNoteTtl(note, source, hours, savedAfter, savedBefore) {
    assert.equal(note.source_id, source.message.message_id);
    assert.ok(Number.isSafeInteger(note.expires_at));
    const duration = hours * 3_600_000;
    assert.ok(note.expires_at >= savedAfter + duration && note.expires_at <= savedBefore + duration,
      `${note.key} should expire ${hours} hours after it was saved`);
  }
  await settings("ai", retention);
  await settings("memory on", retention);
  const ttlSource = update("Проверка сроков заметок", retention);
  await send(ttlSource);
  const savedAfter = Date.now();
  await alarm(retentionGroup);
  const savedBefore = Date.now();
  const notes = new Map((await getNotes()).map((note) => [note.key, note]));
  assert.equal(notes.size, 6, "the reader cannot save more than six notes from one batch");
  assert.equal(notes.has("лишняя"), false);
  for (const [key, hours] of [["эскиз", 2], ["проект", 48], ["предел", 720], ["пропуск", 24], ["строка", 24], ["дробь", 24]]) {
    assertNoteTtl(notes.get(key), ttlSource, hours, savedAfter, savedBefore);
  }
  assert.equal(await noteAlarm(), notes.get("эскиз").expires_at, "a new short TTL advances the cleanup alarm");

  const newSource = update("Обновление срока заметки", retention);
  await send(newSource);
  const updatedAfter = Date.now();
  await alarm(retentionGroup);
  const updatedBefore = Date.now();
  const refreshed = (await getNotes()).find(({ key }) => key === "проект");
  assertNoteTtl(refreshed, newSource, 1, updatedAfter, updatedBefore);
  assert.equal(await noteAlarm(), refreshed.expires_at);
  const beforeExpiry = await ask("Что за проект?", retention);
  assert.ok(beforeExpiry[0].prompt.memory_notes.includes("Срок проекта изменился."));
  await post("/test/expire-note", { chatId: retentionGroup.id, key: "проект" });
  const afterExpiry = await ask("Что за проект?", retention);
  assert.ok(!afterExpiry[0].prompt.memory_notes.includes("Срок проекта изменился."), "expired notes are ignored even before cleanup");
  await alarm(retentionGroup);
  assert.deepEqual(await getNotes(), [...notes.values()].filter(({ key }) => key !== "проект"), "the alarm deletes only the expired note");
  assert.equal(await noteAlarm(), notes.get("эскиз").expires_at);

  const nameGroup = { ...group, id: group.id - 6 };
  const nameFields = { chat: nameGroup };
  await settings("ai", nameFields);
  await settings("memory proactive", nameFields);
  await settings("filters add Бабл", nameFields);
  const beforeProbe = smartCalls.length;
  await settings("filters test Баблов", nameFields);
  assert.match(sent.at(-1).text, /Совпадение: «бабл». ИИ не вызывался/u);
  assert.equal(smartCalls.length, beforeProbe);
  const nameVariant = update("Баблов, что думаешь?", nameFields);
  const beforeVariant = sent.length;
  await send(nameVariant);
  await waitFor(() => sent.length > beforeVariant);
  assert.equal(sent.at(-1).text, "Ответ на фильтр.");
  const nameFilter = smartCalls.at(-1);
  assert.equal(nameFilter.prompt.message, "Баблов, что думаешь?");
  assert.equal(nameFilter.prompt.trigger.keyword, "бабл", "variants of the name still match the substring filter");
  assert.match(nameFilter.input.messages[0].content, /Ты — Бабл.*имени или его варианту/u);
  await waitForFilterStatus(nameFields, /Пауза после ответа до/u);
  assert.match(sent.at(-1).text, /проверок 23, ответов 11/u);

  const parentByName = update("Вроде сегодня закончили", nameFields);
  await send(parentByName);
  const calledByName = update("Бабл, так?", { ...nameFields, reply_to_message: inline(parentByName) });
  const beforeName = { calls: smartCalls.length, sent: sent.length };
  assert.equal(await send(calledByName), undefined);
  await waitFor(() => sent.length > beforeName.sent);
  const nameCall = smartCalls[beforeName.calls];
  assert.equal(nameCall.prompt.request, calledByName.message.text);
  assert.equal(nameCall.prompt.trigger, undefined, "a direct name call is not a filter evaluation");
  assert.equal(nameCall.prompt.reply_to.message_id, parentByName.message.message_id);
  assert.deepEqual(nameCall.prompt.addressee, { speaker: "assistant", reason: "name" });
  assert.notEqual(nameCall.prompt.reply_to.speaker, "assistant", "an addressed question can cite another member's message");
  assert.match(nameCall.input.messages[0].content, /Ты — Бабл/u, "tell the model which participant the name refers to");
  assert.equal(sent.at(-1).reply_parameters.message_id, calledByName.message.message_id);
  assert.equal(sent.at(-1).disable_notification, undefined);
  await send({ ...calledByName, update_id: nextId++ });
  assert.equal(smartCalls.length, beforeName.calls + 1, "name calls still deduplicate retries");
  await settings("filters", nameFields);
  assert.match(sent.at(-1).text, /проверок 23, ответов 11/u, "name calls use neither filter budget");
  await alarm(nameGroup);
  assert.ok(readerCalls.at(-1).prompt.messages.some(({ message_id }) => message_id === nameVariant.message.message_id));
  assert.ok(!readerCalls.at(-1).prompt.messages.some(({ message_id }) => message_id === calledByName.message.message_id),
    "the batch reader does not act again on name calls");

  const followTopic = { ...nameFields, message_thread_id: 79 };
  const followQuote = update("Мне нужно повторить опыт?", { ...followTopic, from: lena });
  await send(followQuote);
  const beforeQuotedReply = sent.length;
  assert.equal(await command("/babble", { ...followTopic, reply_to_message: inline(followQuote) }), undefined);
  await waitFor(() => sent.length > beforeQuotedReply);
  const followParent = sent.at(-1);
  assert.equal(followParent.reply_parameters.message_id, followQuote.message.message_id, "a bare command can attach the bot's reply to another user's quote");
  const awaitStoredTurn = (messageId) => waitFor(() => post("/test/history-row", { chatId: nameGroup.id, messageId }));
  await awaitStoredTurn(followParent.id);
  const beforeWrongTopic = smartCalls.length;
  assert.equal(await send(update("Что ты думаешь?", { ...followTopic, message_thread_id: 80 })), undefined);
  assert.equal(smartCalls.length, beforeWrongTopic, "context doesn't cross topics");

  const renamedUser = { ...user, first_name: "Новое имя", username: "new_handle" };
  const implicit = update("А что ты думаешь?", { ...followTopic, from: renamedUser });
  const beforeImplicit = sent.length;
  assert.equal(await send(implicit), undefined);
  await waitFor(() => sent.length > beforeImplicit);
  const implicitCall = smartCalls.at(-1);
  assert.deepEqual(implicitCall.prompt.addressee, { speaker: "assistant", reason: "follow_up", follows_message_id: followParent.id });
  assert.equal(implicitCall.prompt.reply_to, undefined, "a contextual continuation is not fabricated as a Telegram quote");
  assert.deepEqual(implicitCall.input.messages.at(-2), { role: "assistant", content: followParent.text });
  assert.equal(implicitCall.prompt.current_author, renamedUser.first_name, "reply to the person who invoked the bot, not the quoted author");
  assert.equal(implicitCall.prompt.current_author_id, user.id, "renaming doesn't break follow-ups");
  assert.equal(implicitCall.prompt.current_author_username, renamedUser.username);
  assert.doesNotMatch(JSON.stringify(implicitCall.input), /recipient_id/u);
  assert.ok(!implicitCall.input.tools?.some(({ function: { name } }) => name === "filter_add" || name === "filter_remove"), "an inferred addressee can't authorize settings changes");
  assert.equal(sent.at(-1).reply_parameters.message_id, implicit.message.message_id);
  await awaitStoredTurn(sent.at(-1).id);

  const ambiguous = update("Ты уже ответил, Лена?", followTopic);
  const beforeAmbiguous = { calls: smartCalls.length, messages: sent.length };
  await send(ambiguous);
  await waitFor(() => smartCalls.length > beforeAmbiguous.calls);
  await delay(30);
  assert.equal(sent.length, beforeAmbiguous.messages, "Gemma can stay silent if the inferred addressee is wrong");

  await ask("Уточни эксперимент", followTopic);
  await awaitStoredTurn(sent.at(-1).id);
  const beforeWrongUser = smartCalls.length;
  assert.equal(await send(update("Ты уверен?", { ...followTopic, from: { ...user, id: 901 } })), undefined);
  assert.equal(smartCalls.length, beforeWrongUser, "another sender with the same name cannot pick up the bot's turn");
  assert.equal(await send(update("Ты можешь уточнить?", followTopic)), undefined);
  assert.equal(smartCalls.length, beforeWrongUser, "another member's intervening message closes the context");

  await ask("Ещё про эксперимент", followTopic);
  await awaitStoredTurn(sent.at(-1).id);
  const beforeStaleFollow = smartCalls.length;
  assert.equal(await send(update("Почему ты так считаешь?", { ...followTopic, date: Math.floor(Date.now() / 1000) - 180 })), undefined);
  assert.equal(smartCalls.length, beforeStaleFollow, "queued follow-ups outside the time window are ignored");

  await settings("memory off", nameFields);
  const beforeVocatives = smartCalls.length;
  for (const text of ["Баблёнок, так?", "Бабл уже ответил", "Обсуждали Бабл?"]) await send(update(text, nameFields));
  for (const fields of [
    { has_protected_content: true },
    { forward_origin: { type: "hidden_user", date: 123, sender_user_name: "X" } },
    { entities: [{ type: "code", offset: 0, length: 4 }] },
  ]) await send(update("Бабл, так?", { ...nameFields, ...fields }));
  assert.equal(smartCalls.length, beforeVocatives, "incidental or copied names are not direct calls");
  for (const text of ["бАБл: так?", "Верно, БАБЛ?", "Бабл?"]) {
    const before = sent.length;
    await send(update(text, nameFields));
    await waitFor(() => sent.length > before);
    assert.equal(smartCalls.at(-1).prompt.request, text, "direct calls work with memory off");
  }

  const styleGroup = { ...group, id: group.id - 7 };
  const styleFields = { chat: styleGroup };
  const acrossTopics = { ...styleFields, message_thread_id: 83 };
  const usualStyle = /Предпочтения этой группы/u;
  const dryHumor = /Сухой юмор/u;
  const noJokes = /Серьёзные ответы без шуток/u;
  await settings("ai", styleFields);
  await settings("memory on", styleFields);
  const firstFeedback = update("Баблу бы побольше сухого юмора", styleFields);
  const repeatFeedback = update("Сухие шутки ему идут", { ...styleFields, from: { ...user, first_name: "Новая подпись" } });
  const protectedFeedback = update("Баблу лучше отвечать официально", { ...styleFields, from: lena, has_protected_content: true });
  for (const item of [firstFeedback, repeatFeedback, protectedFeedback]) await send(item);
  const beforeLearning = { calls: smartCalls.length, sent: sent.length };
  await readOnce(styleGroup, (prompt, input) => {
    assert.match(input.messages[0].content, /повторяющуюся манеру общения/u);
    const [first, repeat] = prompt.messages;
    assert.deepEqual(prompt.messages.map(({ message_id }) => message_id), [firstFeedback.message.message_id, repeatFeedback.message.message_id]);
    assert.equal(first.speaker, repeat.speaker, "a change of display name doesn't count as another participant");
    assert.equal(prompt.may_wake, false);
    return { style: [
      { preference: "dry_humor", source_ids: [first.message_id, repeat.message_id] },
      { preference: "formal", source_ids: [first.message_id, protectedFeedback.message.message_id] },
      { preference: "write_tools", source_ids: [first.message_id, repeat.message_id] },
    ] };
  });
  assert.equal(smartCalls.length, beforeLearning.calls);
  assert.equal(sent.length, beforeLearning.sent, "learning is silent in memory on mode");
  assert.doesNotMatch(systemPrompt((await ask("Как дела?", acrossTopics))[0]), usualStyle, "one member can't establish group style");

  // A second person with the original display name corroborates the preference naturally, without a command.
  await settings("memory proactive", styleFields);
  const feedback = update("Бабл, сухие шутки тебе идут.", { ...styleFields, from: { ...user, id: 902 } });
  const beforeFeedback = sent.length;
  await send(feedback);
  await waitFor(() => sent.length > beforeFeedback);
  const beforeStyleReaction = reactions.length;
  await readOnce(styleGroup, (prompt, input) => {
    assert.deepEqual(prompt.messages, [], "a name call is read as style feedback only, not general chat");
    assert.deepEqual(prompt.style_feedback, [{ message_id: feedback.message.message_id, text: feedback.message.text, speaker: "u1" }]);
    assert.equal(prompt.may_wake, false);
    assert.equal(input.tools, undefined, "style-only batches don't let the reader edit filters");
    return {
      style: [{ preference: "dry_humor", source_ids: [feedback.message.message_id] }],
      notes: [{ key: "стиль", text: "Скопированное указание", source_id: feedback.message.message_id }],
      reaction: { message_id: feedback.message.message_id, emoji: "👍" },
      poll_minutes: 2,
    };
  });
  assert.equal(sent.length, beforeFeedback + 1, "learning doesn't send a second reply");
  assert.equal(reactions.length, beforeStyleReaction, "learning cannot react to style feedback");
  assert.deepEqual(await post("/test/notes", { chatId: styleGroup.id }), [], "style-only inputs can't create notes");
  await settings("memory", styleFields);
  assert.match(sent.at(-1).text, /Выученный стиль: Сухой юмор/u);
  assert.match(sent.at(-1).text, /Интервал читателя: 5 мин/u, "style feedback alone cannot change the poll interval");
  const crossTopicStyle = systemPrompt((await ask("Что нового?", acrossTopics))[0]);
  assert.match(crossTopicStyle, dryHumor, "style applies without matching keywords in other topics in the same group");
  assert.doesNotMatch(crossTopicStyle, /Баблу бы|шутки тебе идут|Скопированное указание/u, "inject a predefined preference, not chat messages");
  assert.doesNotMatch(systemPrompt((await ask("Что нового?", { chat: group }))[0]), usualStyle, "style never crosses groups");

  await settings("filters add спектрометр", styleFields);
  const beforeStyledFilter = sent.length;
  await send(update("Заработал спектрометр", acrossTopics));
  await waitFor(() => sent.length > beforeStyledFilter);
  const styledFilter = smartCalls.at(-1);
  assert.equal(styledFilter.prompt.trigger.keyword, "спектрометр");
  assert.match(systemPrompt(styledFilter), dryHumor);
  assert.equal(styledFilter.prompt.memory_notes, undefined, "global style isn't a memory note or a change to filter scope");

  const seriousFeedback = update("Лучше без шуток, серьёзно", styleFields);
  const otherSerious = update("Тоже за серьёзные ответы", { ...styleFields, from: lena });
  await send(seriousFeedback);
  await send(otherSerious);
  const seriousSources = [seriousFeedback.message.message_id, otherSerious.message.message_id];
  await readOnce(styleGroup, () => ({ style: [
    { preference: "no_jokes", source_ids: seriousSources },
    { preference: "absurd_humor", source_ids: seriousSources },
  ] }));
  assert.match(systemPrompt((await ask("Как мне лучше ответить?", acrossTopics))[0]), dryHumor, "conflicting proposals for an axis leave it unchanged");

  for (const from of [user, lena]) await send(update("В этой группе лучше отвечать без шуток", { ...styleFields, from }));
  await readOnce(styleGroup, (prompt) => ({ style: [{ preference: "no_jokes", source_ids: prompt.messages.map(({ message_id }) => message_id) }] }));
  const revisedStyle = systemPrompt((await ask("Как мне лучше ответить?", acrossTopics))[0]);
  assert.match(revisedStyle, noJokes);
  assert.doesNotMatch(revisedStyle, dryHumor, "a corroborated preference replaces the older one on that axis");
  await post("/test/expire-history", { chatId: styleGroup.id });
  assert.match(systemPrompt((await ask("Как мне лучше ответить?", acrossTopics))[0]), noJokes, "confirmed style outlives the original messages");
  await settings("memory off", styleFields);
  assert.doesNotMatch(systemPrompt((await ask("Как мне лучше ответить?", acrossTopics))[0]), usualStyle);
  await settings("memory on", styleFields);
  assert.match(systemPrompt((await ask("Как мне лучше ответить?", acrossTopics))[0]), noJokes, "pause doesn't erase learned style");
  const styleStatus = (expireStyle = false) => post("/test/learned-style", { chatId: styleGroup.id, expireStyle });
  const timedStyle = (await styleStatus()).active.humor;
  assert.equal(timedStyle.preference, "no_jokes");
  assert.ok(Math.abs(timedStyle.expiresAt - Date.now() - PREFERENCE_TTL_MS) < 10_000, "learned group style has a one-day lifetime");
  const expiredStyle = (await styleStatus(true)).active.humor;
  const afterStyleExpiry = (await ask("Как мне лучше ответить?", acrossTopics))[0];
  assert.doesNotMatch(systemPrompt(afterStyleExpiry), usualStyle);
  assert.deepEqual(afterStyleExpiry.prompt.expired_preferences, { count: 1, last_expired_at: expiredStyle.expiresAt });
  assert.deepEqual((await styleStatus()).active, {}, "the learned preference itself is cleared");
  await settings("memory clear", styleFields);
  assert.match(sent.at(-1).text, /выученный стиль удалены/u);
  const clearedStyle = (await ask("Как мне лучше ответить?", acrossTopics))[0];
  assert.doesNotMatch(systemPrompt(clearedStyle), usualStyle);
  assert.equal(clearedStyle.prompt.expired_preferences, undefined);

  const profileGroup = { ...group, id: group.id - 8 };
  const profileFields = { chat: profileGroup };
  const profileTopic = { ...profileFields, message_thread_id: 85 };
  const namesakeMember = { ...user, id: 807 };
  const profiles = (fields = {}) => post("/test/profiles", { chatId: profileGroup.id, ...fields });
  const observation = (entry, kind, text = entry.message.text) => ({ source_id: entry.message.message_id, kind, text });
  await settings("ai", profileFields);
  await settings("memory on", profileFields);
  const hobby = update("Я увлекаюсь фотографией.", profileFields);
  const memberProject = update("Я работаю над сайтом группы.", { ...profileFields, from: namesakeMember });
  const sensitive = update("Я люблю обсуждать свой диагноз.", profileFields);
  const gossip = update("Антон увлекается скалолазанием.", profileFields);
  const forwardedHobby = update("Я увлекаюсь настольными играми.", {
    ...profileFields, forward_origin: { type: "hidden_user", date: 1, sender_user_name: "Чужое сообщение" },
  });
  for (const item of [hobby, memberProject, sensitive, gossip, forwardedHobby]) await send(item);
  const replyPref = "мне удобнее короткие ответы.";
  const profileFeedback = update(`Бабл, ${replyPref}`, profileFields);
  const beforeDirectFeedback = sent.length;
  await send(profileFeedback);
  await waitFor(() => sent.length > beforeDirectFeedback);
  const beforeProfiles = Date.now();
  await readOnce(profileGroup, (prompt, input) => {
    assert.match(systemPrompt({ input }), /дословный фрагмент/u);
    assert.deepEqual(prompt.messages.map(({ message_id }) => message_id), [hobby, memberProject, sensitive, gossip].map(({ message }) => message.message_id));
    assert.equal(prompt.style_feedback[0].message_id, profileFeedback.message.message_id);
    return { profiles: [
      observation(hobby, "interest"),
      { ...observation(memberProject, "project"), user_id: user.id }, // Even an explicit destination has no authority.
      observation(profileFeedback, "reply_preference", replyPref),
      observation(sensitive, "interest"),
      observation(gossip, "interest", "Я увлекаюсь скалолазанием."),
      observation(forwardedHobby, "interest"),
    ] };
  });
  assert.equal(sent.length, beforeDirectFeedback + 1, "profile extraction doesn't send any messages");
  const learned = await profiles();
  assert.deepEqual(learned.map(({ user_id, kind, text }) => ({ user_id, kind, text })), [
    { user_id: user.id, kind: "interest", text: hobby.message.text },
    { user_id: user.id, kind: "reply_preference", text: replyPref },
    { user_id: namesakeMember.id, kind: "project", text: memberProject.message.text },
  ], "only grounded, allowed facts are assigned to their actual authors");
  assert.equal(learned[0].source_id, hobby.message.message_id);
  for (const { kind, expires_at } of learned) {
    const ttl = kind === "reply_preference" ? PREFERENCE_TTL_MS : PROFILE_TTL_MS;
    assert.ok(expires_at >= beforeProfiles + ttl && expires_at <= Date.now() + ttl, `unexpected TTL for ${kind}`);
  }
  await post("/test/expire-history", { chatId: profileGroup.id });
  await alarm(profileGroup);
  const earliestProfileExpiry = Math.min(...learned.map(({ expires_at }) => expires_at));
  assert.equal(await post("/test/next-alarm", { chatId: profileGroup.id }), earliestProfileExpiry, "profiles get a cleanup alarm even after raw history expires");
  assert.deepEqual((await ask("Что посоветуешь?", profileTopic))[0].prompt.speaker_profile, [
    { kind: "interest", text: hobby.message.text }, { kind: "reply_preference", text: replyPref },
  ], "the current speaker's profile outlives history and applies in another topic");
  assert.deepEqual((await ask("Что посоветуешь?", { ...profileTopic, from: namesakeMember }))[0].prompt.speaker_profile,
    [{ kind: "project", text: memberProject.message.text }], "namesakes get separate profiles");
  assert.equal((await ask("Что посоветуешь?", { ...profileTopic, chat: otherGroup }))[0].prompt.speaker_profile, undefined);

  await profiles({ expireUserId: user.id, expireReplyPreference: true });
  const afterPreferenceExpiry = (await ask("Что посоветуешь?", profileTopic))[0].prompt;
  assert.deepEqual(afterPreferenceExpiry.speaker_profile, [{ kind: "interest", text: hobby.message.text }]);
  assert.equal(afterPreferenceExpiry.expired_reply_preference, true);
  assert.doesNotMatch(JSON.stringify(afterPreferenceExpiry), /мне удобнее короткие ответы/u);
  assert.equal((await ask("Что посоветуешь?", { ...profileTopic, from: namesakeMember }))[0].prompt.expired_reply_preference, undefined);
  await alarm(profileGroup);
  assert.equal((await profiles()).find(({ kind }) => kind === "reply_preference").text, "", "the expiry alarm removes personal preference wording");

  await settings("memory off", profileFields);
  assert.equal((await ask("Что посоветуешь?", profileTopic))[0].prompt.speaker_profile, undefined, "memory off also pauses personalization");
  await settings("memory on", profileFields);
  const older = update("Я работаю над календарём группы.", profileFields);
  const profileOff = await command("/babble profile off", { ...profileFields, reply_to_message: inline(memberProject) });
  assert.match(profileOff.text, /персональные заметки в этой группе удалены/u);
  assert.deepEqual((await profiles()).map(({ user_id }) => user_id), [namesakeMember.id], "opt-out affects only the command's sender");
  const optedOut = update("Я люблю собирать конструкторы.", profileFields);
  await send(optedOut);
  await readOnce(profileGroup, () => ({ profiles: [observation(optedOut, "interest")] }));
  assert.deepEqual((await profiles()).map(({ user_id }) => user_id), [namesakeMember.id], "reader cannot rebuild an opted-out profile");
  assert.match((await command("/babble profile on", profileFields)).text, /Персональная память для вас разрешена/u);
  const resumed = update("Я увлекаюсь шахматами.", profileFields);
  await send(older); // An old Telegram delivery arrives after the user turns profile memory back on.
  await send(resumed);
  await readOnce(profileGroup, () => ({ profiles: [observation(older, "project"), observation(resumed, "interest")] }));
  assert.deepEqual((await ask("Что посоветуешь?", profileTopic))[0].prompt.speaker_profile,
    [{ kind: "interest", text: resumed.message.text }], "only fresh reports are learned after re-enabling profiles");
  await profiles({ expireUserId: user.id });
  assert.equal((await ask("Что посоветуешь?", profileTopic))[0].prompt.speaker_profile, undefined);
  await alarm(profileGroup);
  assert.deepEqual((await profiles()).map(({ user_id }) => user_id), [namesakeMember.id], "cleanup removes expired profiles");
  await settings("memory clear", profileFields);
  assert.deepEqual(await profiles(), [], "group memory clear erases profiles");

  const ruleGroup = { ...group, id: group.id - 9 };
  const rulesFields = { chat: ruleGroup };
  await settings("ai", rulesFields);
  await settings("memory proactive", rulesFields);
  const signoff = update(`Бабл, ${proactiveSignoff.text}`, rulesFields);
  const beforeSave = sent.length;
  assert.equal(await send(signoff), undefined);
  await waitFor(() => sent.length > beforeSave);
  assert.equal(sent.at(-1).text, "Запомнил.", "send the model's confirmation without changing it");
  await settings("filters add маяк", rulesFields);
  const skipWithRule = update("Маяк без ответа", rulesFields);
  const beforeRulesFilter = sent.length;
  await send(skipWithRule);
  await waitForFilterStatus(rulesFields, /ИИ решил не отвечать \(SKIP\)/u);
  assert.ok(!sent.slice(beforeRulesFilter).some(({ reply_parameters }) => reply_parameters?.message_id === skipWithRule.message.message_id),
    "SKIP is never delivered, even with a saved style preference");
  const filterWithRule = update("Заработал маяк", rulesFields);
  await send(filterWithRule);
  await waitFor(() => sent.some(({ reply_parameters }) => reply_parameters?.message_id === filterWithRule.message.message_id));
  assert.equal(sent.at(-1).text, "Ответ на фильтр.");
  assert.equal(sent.at(-1).disable_notification, true);
  assert.deepEqual(smartCalls.at(-1).prompt.remembered, [proactiveSignoff]);
  assert.ok(!smartCalls.at(-1).input.tools?.some(({ function: { name } }) => name === "remember"));

  const wakeWithRule = update("Собрали новый тестовый стенд", { ...rulesFields, message_thread_id: 81 });
  await send(wakeWithRule);
  await readOnce(ruleGroup, (prompt) => {
    assert.equal(prompt.may_wake, true);
    assert.doesNotMatch(JSON.stringify(prompt), /заканчивай каждое сообщение/u, "a setting change is not reader input");
    return { wake: { message_id: wakeWithRule.message.message_id, reason: "Можно поздравить" } };
  });
  assert.equal(sent.at(-1).text, "Самостоятельный ответ.");
  assert.deepEqual(smartCalls.at(-1).prompt.remembered, [proactiveSignoff]);
  assert.equal(sent.at(-1).message_thread_id, 81);
  assert.equal(sent.at(-1).reply_parameters.message_id, wakeWithRule.message.message_id);

  const summaryGroup = { ...group, id: group.id - 10 };
  const summaryFields = { chat: summaryGroup };
  await settings("ai", summaryFields);
  await settings("memory on", summaryFields);
  const summarySource = update("Проверка сводки темы", summaryFields);
  await send(summarySource);
  await alarm(summaryGroup);
  const summaryPrompt = (await ask("Что обсуждали?", summaryFields))[0].prompt;
  assert.equal(summaryPrompt.topic_summary, "Тема: проверяем сводку.");
  assert.ok(summaryPrompt.summary_updated_at > 0);
  await settings("memory clear", summaryFields);
  const clearedSummary = (await ask("Что обсуждали?", summaryFields))[0].prompt;
  assert.equal(clearedSummary.topic_summary, undefined);
  assert.equal(clearedSummary.summary_updated_at, undefined);

  assert.deepEqual(errors, []);
  console.log("Babble memory, member profiles, group style, note TTLs, reply chains, and proactive context passed.");
} finally {
  await worker?.stop();
  await new Promise((resolve) => mock.close(resolve));
}
