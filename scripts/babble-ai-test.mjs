// Exercise Workers AI and Telegram through local mocks; no live tokens or inference needed.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { unstable_dev } from "wrangler";
import { BABBLE_AI_TEXT_LIMIT, DEFAULT_BABBLE_AI_MODEL } from "../src/babble/ai.ts";
import { githubFileUrl, WEB_READ_BOT_LIMIT, WEB_READ_CHAT_LIMIT, WEB_READ_EXCERPT_BYTES } from "../src/babble/web.ts";

const githubPage = "https://github.com/octocat/Hello-World/blob/master/README";
const githubRaw = "https://raw.githubusercontent.com/octocat/Hello-World/master/README";
assert.equal(githubFileUrl(`${githubPage}#L4`), githubRaw);
assert.equal(githubFileUrl(githubRaw), githubRaw);
assert.equal(githubFileUrl(`${githubRaw}%20notes.md`), `${githubRaw}%20notes.md`);
for (const invalid of [
  githubPage.replace("https:", "http:"), githubPage.replace("github.com", "github.com.example.net"),
  githubPage.replace("github.com", "github.com:8443"), githubPage.replace("github.com", "github.com@127.0.0.1"),
  githubPage.replace("github.com", "user:pass@github.com"), githubPage.replace("blob", "tree"),
  githubPage.replace("README", "%2fetc"), githubPage.replace("README", "%5cetc"),
  githubPage.replace("README", "%00test"), `${githubRaw}?token=secret`, "https://[::1]/test", "file:///etc/hosts",
]) assert.equal(githubFileUrl(invalid), undefined, invalid);

const group = { id: -1001234000001, type: "supergroup", title: "AI test" };
const bot = { id: 1, is_bot: true, first_name: "Bot", username: "test_bot" };
const admin = { id: 111, is_bot: false, first_name: "Admin" };
const user = { id: 201, is_bot: false, first_name: "Member" };
const calls = [];
const sent = [];
const mockErrors = [];
const files = [];
const downloads = [];
const reactions = [];
const rejectedReactions = new Set();
const chatReactions = new Map();
const webDownloads = [];
const webText = "export const answer = 42;\n";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aChkAAAAASUVORK5CYII=", "base64");
const webp = Buffer.from("UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoIAAgAAgA0JaQAA3AA/vuUAAA=", "base64");
let holdDownload;
let releaseDownload;
let releaseFirst;
const holdFirst = new Promise((resolve) => { releaseFirst = resolve; });

const mock = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    const method = req.url.split("/").at(-1);
    if (req.url.startsWith("/test/github/")) {
      assert.equal(req.method, "GET");
      for (const name of ["cookie", "authorization", "referer", "x-telegram-bot-api-secret-token"]) assert.equal(req.headers[name], undefined);
      assert.match(req.url, /^\/test\/github\/octocat\/Hello-World\/master\/[\w.-]+$/u);
      webDownloads.push(method);
      if (method === "redirect") res.writeHead(302, { location: "/test/github/octocat/Hello-World/master/README" }).end();
      else if (method === "image.png") res.writeHead(200, { "content-type": "image/png" }).end(png);
      else if (method === "long.txt") {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.write(`${"a".repeat(WEB_READ_EXCERPT_BYTES - 1)}🙂`);
        res.end(" end of file");
      } else if (method === "README") res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(webText);
      else res.writeHead(404).end();
      return;
    }
    if (req.url.startsWith("/file/botFAKE/photos/")) {
      assert.equal(req.method, "GET");
      downloads.push(method);
      if (holdDownload) await holdDownload;
      if (method === "stream-over-limit.png") {
        res.writeHead(200, { "content-type": "image/png" });
        res.write(Buffer.alloc(300_000));
        res.end(Buffer.alloc(250_000));
      } else if (method === "redirect.png") res.writeHead(302, { location: "/file/botFAKE/photos/unexpected.png" }).end();
      else if (method === "invalid-image.png") res.writeHead(200).end("Not a photo");
      else res.writeHead(200, { "content-type": "application/octet-stream" }).end(png);
      return;
    }
    if (req.url.startsWith("/file/botFAKE/stickers/")) {
      assert.equal(req.method, "GET");
      downloads.push(method);
      if (holdDownload) await holdDownload;
      const preview = method.endsWith(".png");
      res.writeHead(200, { "content-type": preview ? "image/png" : "image/webp" }).end(preview ? png : webp);
      return;
    }
    if (req.url === "/test/ai") {
      const content = payload.input.messages.findLast(({ role }) => role === "user").content;
      const prompt = JSON.parse(Array.isArray(content) ? content[0].text : content);
      const image = Array.isArray(content) ? content[1] : undefined;
      calls.push({ ...payload, prompt, image });
      if (calls.length === 1) await holdFirst;
      if (prompt.request === "Проверка недоступности") {
        res.writeHead(503).end();
        return;
      }
      if (prompt.request === "Проверка квоты") {
        res.writeHead(429, { "x-test-ai-code": "3036" }).end();
        return;
      }
      const contentOut = prompt.reaction_emojis ? prompt.message === "Недопустимый ответ" ? "🌟" : "❤️"
        : prompt.web_source ? "Вот разбор файла."
        : image && prompt.prior_turns?.at(-1)?.text === "[стикер]" ? "Вижу тестовый стикер."
        : image ? "Вижу тестовую фотографию." : "<think>Скрыто.</think> Это ответ ИИ.";
      const choice = prompt.request === "Проверка лимита токенов"
        ? { finish_reason: "length", message: { content: null, reasoning_content: "Не показывать" } }
        : { message: { content: contentOut, reasoning_content: "Не показывать" } };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [choice] }));
      return;
    }
    let result = true;
    if (method === "getMe") result = bot;
    else if (method === "getChatMember") result = { user: { ...user, id: payload.user_id }, status: payload.user_id === admin.id ? "administrator" : "member" };
    else if (method === "getChat") result = { ...group, id: payload.chat_id, available_reactions: chatReactions.get(payload.chat_id) };
    else if (method === "setMessageReaction") {
      reactions.push(payload);
      if (rejectedReactions.has(payload.message_id)) {
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error_code: 400, description: "REACTION_INVALID" }));
        return;
      }
    } else if (method === "getFile") {
      files.push(payload.file_id);
      result = { file_id: payload.file_id, file_unique_id: payload.file_id,
        file_path: payload.file_id === "invalid-path" ? "photos/../secret.png"
          : payload.file_id.startsWith("sticker-") ? `stickers/${payload.file_id}.${payload.file_id.endsWith("preview") ? "png" : "webp"}`
          : `photos/${payload.file_id}.png` };
    } else if (method === "sendMessage") {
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

  const visionChat = { ...group, id: group.id - 4, is_forum: true };
  const asAdmin = { chat: visionChat, from: admin };
  const topic = { is_topic_message: true, message_thread_id: 44 };
  const size = (file_id, width = 800, file_size = 1000) => ({ file_id, file_unique_id: file_id, width, height: width / 2, file_size });
  const previews = [size("small", 320), size("preview"), size("oversized", 2000)];
  const picture = update(undefined, { chat: visionChat, ...topic, photo: previews, caption: "Подпись к фото" });
  const visionCommand = (question = "", original = picture.message) => command(`/babble${question ? ` ${question}` : ""}`, {
    chat: visionChat, ...topic, reply_to_message: original,
  });
  await send(command("/babblesettings ai", asAdmin));
  await send(command("/babblesettings memory on", asAdmin));
  assert.equal(await send(picture), undefined);
  assert.equal(await send(update("Обычный ответ на фото", { chat: visionChat, ...topic, reply_to_message: picture.message })), undefined);
  assert.equal(files.length, 0, "ordinary photos and replies without commands are not downloaded");
  const beforeVision = calls.length;
  assert.match(await aiStatus({ chat: visionChat }), /Просмотр фото: включён/u, "vision is enabled without an opt-in command");
  assert.match((await send(visionCommand(), { "x-test-ai-setup": "text-only" })).text, /Просмотр фото недоступен/u);
  for (const denied of [
    { ...picture.message, has_protected_content: true },
    { ...picture.message, chat: group },
    { ...picture.message, message_thread_id: 45 },
    { ...picture.message, has_protected_content: true,
      forward_origin: { type: "hidden_user", date: 1, sender_user_name: "Гость" } },
  ]) {
    assert.match((await send(visionCommand("Опиши", denied))).text, /Защищённые сообщения|фото пользователя из этой ветки/u);
  }
  assert.equal(files.length, 0, "denied requests never download photos");
  assert.equal(calls.length, beforeVision);

  const photoQuestion = visionCommand("Что на этом фото?");
  const photoAnswer = await aiReply(photoQuestion, { request: "Что на этом фото?", quoted_message: picture.message.caption },
    photoQuestion.message.message_id, "Вижу тестовую фотографию.");
  assert.equal(photoAnswer.message_thread_id, 44);
  assert.deepEqual(files, ["preview"]);
  assert.deepEqual(downloads, ["preview.png"]);
  assert.deepEqual(calls[beforeVision].image, { type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } });
  assert.equal(calls[beforeVision].input.tools, undefined);
  assert.equal(await send({ ...photoQuestion, update_id: nextMessage++ }), undefined);
  assert.equal(files.length, 1, "Telegram retries don't download again");
  const followupCall = calls.length;
  await aiReply(command("/babble Проверка памяти фото", { chat: visionChat, ...topic }), { request: "Проверка памяти фото" });
  assert.doesNotMatch(JSON.stringify(calls[followupCall].input), /Что на этом фото\?|Вижу тестовую фотографию|data:image/u);

  const mentionedPhoto = update(undefined, { ...topic, chat: visionChat, photo: previews, caption: "@test_bot Привет",
    caption_entities: [{ type: "mention", offset: 0, length: 9 }] });
  const mentionCall = calls.length;
  await aiReply(mentionedPhoto, { request: mentionedPhoto.message.caption });
  assert.equal(calls[mentionCall].image, undefined, "ordinary mentions do not load photos");
  assert.equal(files.length, 1);
  const quotedText = update("Это только текст", { chat: visionChat, ...topic, reply_to_message: picture.message });
  const nestedPhotoCall = calls.length;
  await aiReply(visionCommand("Уточни", quotedText.message), { request: "Уточни", quoted_message: quotedText.message.text });
  assert.equal(calls[nestedPhotoCall].image, undefined, "a photo deeper in the reply chain is out of scope");
  assert.equal(files.length, 1);

  for (const [preview, message] of [
    [size("too-large", 800, 900_000), /Фото слишком большое/u],
    [size("stream-over-limit"), /Фото слишком большое/u],
    [size("invalid-path"), /Не удалось открыть фото/u],
    [size("redirect"), /Не удалось открыть фото/u],
    [size("invalid-image"), /Не удалось открыть фото/u],
  ]) {
    const count = sent.length;
    const attempts = calls.length;
    assert.equal(await send(visionCommand("Опиши", { ...picture.message, photo: [preview] })), undefined);
    await waitFor(() => sent.length > count);
    assert.match(sent[count].text, message);
    assert.equal(calls.length, attempts, "failed image load does not degrade to text-only guessing");
  }
  assert.deepEqual(files, ["preview", "stream-over-limit", "invalid-path", "redirect", "invalid-image"]);
  assert.deepEqual(downloads, ["preview.png", "stream-over-limit.png", "redirect.png", "invalid-image.png"]);

  const attached = { chat: visionChat, ...topic, photo: [size("attached")], reply_to_message: picture.message };
  const attachedPhoto = update(undefined, { ...attached, caption: "/babble@TEST_BOT" });
  const attachedCall = calls.length;
  const attachedReply = await aiReply(attachedPhoto, { quoted_message: picture.message.caption },
    attachedPhoto.message.message_id, "Вижу тестовую фотографию.");
  assert.equal(attachedReply.message_thread_id, 44);
  assert.deepEqual(files.slice(5), ["attached"], "use only the command's own photo when it also replies to a photo");
  assert.ok(calls[attachedCall].image);
  assert.equal(await send({ ...attachedPhoto, update_id: nextMessage++ }), undefined, "caption commands are deduplicated too");
  assert.equal(await send(update(undefined, { ...attached, caption: "/babble@another_bot Опиши" })), undefined);
  assert.match((await send(update(undefined, { ...attached, caption: "/babble", has_protected_content: true }))).text,
    /Защищённые сообщения/u);
  assert.equal(files.length, 6, "mismatched bot names and protected attachments don't cause downloads");
  assert.equal(calls.length, attachedCall + 1);

  const forwarded = update(undefined, {
    chat: visionChat, ...topic, photo: [size("forwarded")], caption: "/babble Опиши фото",
    forward_origin: { type: "channel", date: 1, chat: { id: -1002222222222, type: "channel", title: "Источник" }, message_id: 2 },
  });
  assert.equal(await send(forwarded), undefined);
  assert.equal(files.length, 6, "forwarding a caption with /babble doesn't download anything");
  await aiReply(visionCommand("", forwarded.message), { quoted_message: forwarded.message.caption },
    forwarded.message.message_id, "Вижу тестовую фотографию.");
  assert.deepEqual(files.slice(6), ["forwarded"], "a direct /babble reply downloads the forwarded photo");
  assert.ok(calls.at(-1).image);

  holdDownload = new Promise((resolve) => { releaseDownload = resolve; });
  const beforeOptOut = calls.length;
  const downloadsBeforeOptOut = downloads.length;
  assert.equal(await send(visionCommand()), undefined, "the webhook returns before the photo download completes");
  await waitFor(() => downloads.length > downloadsBeforeOptOut);
  assert.equal(calls.length, beforeOptOut);
  await send(command("/babblesettings vision off", asAdmin));
  releaseDownload();
  holdDownload = undefined;
  assert.match((await send(visionCommand())).text, /Просмотр фото выключен/u);
  assert.equal(await send(command("/babblesettings vision on", { chat: visionChat })), undefined);
  assert.match((await send(update(undefined, { ...attached, caption: "/babble" }))).text, /Просмотр фото выключен/u,
    "non-admins cannot override an explicit opt-out");

  const dmPicture = update(undefined, { chat: privateChat, photo: previews });
  await aiReply(command("/babble", { chat: privateChat, reply_to_message: dmPicture.message }),
    { quoted_message: "[фото]" }, dmPicture.message.message_id, "Вижу тестовую фотографию.");
  assert.equal(calls.length, beforeOptOut + 1, "opt-out during download prevents a later upload to AI");
  assert.ok(calls.at(-1).image, "explicit photo replies work in private chats without group settings");
  const dmCaption = update(undefined, { chat: privateChat, photo: [size("dm-caption")], caption: "/babble Что видно?" });
  await aiReply(dmCaption, { request: "Что видно?" }, dmCaption.message.message_id, "Вижу тестовую фотографию.");
  assert.equal(files.at(-1), "dm-caption");
  const stickerChat = { ...group, id: group.id - 20 };
  const stickerFields = { chat: stickerChat, ...topic };
  const makeSticker = (file_id, fields = {}) => ({ ...size(file_id, 8, 48), type: "regular", is_animated: false, is_video: false, ...fields });
  const stickerUpdate = (sticker, fields = {}) => update(undefined, {
    ...stickerFields, sticker, date: Math.floor(Date.now() / 1000), ...fields,
  });
  const stickerCommand = (target, args = "", fields = stickerFields) => command(`/babble${args ? ` ${args}` : ""}`, { ...fields, reply_to_message: target.message });
  const adminSticker = { ...stickerFields, from: admin };
  const heart = { type: "emoji", emoji: "❤" };
  chatReactions.set(stickerChat.id, [heart, { type: "custom_emoji", custom_emoji_id: "1" }]);
  await send(command("/babblesettings ai", adminSticker));
  const beforeStickers = { calls: calls.length, files: files.length, sent: sent.length };
  const staticSticker = stickerUpdate(makeSticker("sticker-static"), { reply_to_message: { ...original, chat: stickerChat, from: bot } });
  assert.equal(await send(staticSticker), undefined);
  assert.equal(files.length, beforeStickers.files);
  assert.equal(calls.length, beforeStickers.calls, "no automatic vision in AI mode alone, even replying to the bot");

  async function expectReaction(delivery, target) {
    const before = { sent: sent.length, calls: calls.length, reactions: reactions.length };
    assert.equal(await send(delivery), undefined);
    await waitFor(() => reactions.length > before.reactions);
    assert.equal(sent.length, before.sent, "reacting never sends a message");
    assert.equal(calls.length, before.calls + 1);
    assert.equal(calls.at(-1).input.tools, undefined);
    assert.deepEqual(reactions.at(-1), { chat_id: target.message.chat.id, message_id: target.message.message_id, reaction: [heart] });
  }
  await expectReaction(stickerCommand(staticSticker), staticSticker);
  assert.deepEqual(calls.at(-1).prompt, { image_kind: "sticker", reaction_emojis: ["❤"] });
  assert.deepEqual(calls.at(-1).image, { type: "image_url", image_url: { url: `data:image/webp;base64,${webp.toString("base64")}` } });
  assert.deepEqual(files.slice(beforeStickers.files), ["sticker-static"]);
  assert.equal(sent.length, beforeStickers.sent);
  for (const flag of ["is_animated", "is_video"]) {
    const preview = stickerUpdate(makeSticker("sticker-original", { [flag]: true, thumbnail: size("sticker-preview", 128) }));
    const describe = stickerCommand(preview, "Опиши стикер");
    await aiReply(describe, { request: "Опиши стикер", quoted_message: "[стикер]" }, describe.message.message_id, "Вижу тестовый стикер.");
    assert.equal(files.at(-1), "sticker-preview");
    assert.deepEqual(calls.at(-1).image, { type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } });
  }
  const noPreview = stickerUpdate(makeSticker("sticker-no-preview", { is_animated: true }));
  const beforeInvalid = { calls: calls.length, files: files.length, sent: sent.length };
  assert.equal(await send(stickerCommand(noPreview, "Опиши стикер")), undefined);
  await waitFor(() => sent.length > beforeInvalid.sent);
  assert.match(sent.at(-1).text, /нет подходящего неподвижного превью/u);
  assert.equal(files.length, beforeInvalid.files);
  assert.equal(calls.length, beforeInvalid.calls);

  const textToReact = update("Согласен!", stickerFields);
  const manualReact = stickerCommand(textToReact, "react");
  rejectedReactions.add(textToReact.message.message_id); // Telegram rejection must not turn into a reply.
  const beforeTextSends = sent.length;
  await expectReaction(manualReact, textToReact);
  assert.equal(await send({ ...manualReact, update_id: nextMessage++ }), undefined);
  assert.equal(calls.at(-1).image, undefined);
  let nativeRequests = reactions.length;
  const invalidEmojiTarget = update("Недопустимый ответ", stickerFields);
  assert.equal(await send(stickerCommand(invalidEmojiTarget, "react")), undefined);
  await waitFor(() => calls.at(-1).prompt.message === "Недопустимый ответ");
  const beforeDisabledCalls = calls.length;
  chatReactions.set(stickerChat.id, []);
  assert.equal(await send(stickerCommand(staticSticker, "react")), undefined);
  await delay(30);
  assert.equal(calls.length, beforeDisabledCalls, "Telegram disables vision reaction inference when no emojis are allowed");
  assert.equal(reactions.length, nativeRequests, "an unapproved emoji cannot be set");
  assert.equal(sent.length, beforeTextSends, "no fallback even if Telegram rejects the native reaction");
  chatReactions.set(stickerChat.id, [heart]);

  await send(command("/babblesettings memory proactive", adminSticker));
  await send(command("/babblesettings vision off", adminSticker));
  const beforeDisabled = files.length;
  assert.equal(await send(stickerUpdate(makeSticker("sticker-disabled"))), undefined);
  assert.equal(await send(stickerCommand(staticSticker, "react")), undefined);
  await send(command("/babblesettings vision on", adminSticker));
  for (const fields of [
    { chat: privateChat }, { has_protected_content: true }, { date: Math.floor(Date.now() / 1000) - 8 * 60 },
    { forward_origin: { type: "hidden_user", date: 1, sender_user_name: "Гость" } },
  ]) assert.equal(await send(stickerUpdate(makeSticker("sticker-denied"), fields)), undefined);
  assert.equal(files.length, beforeDisabled, "no download after opt-out, or for unsolicited private, protected, stale, or forwarded stickers");
  const fresh = stickerUpdate(makeSticker("sticker-fresh"));
  await expectReaction(fresh, fresh);
  assert.equal(files.at(-1), "sticker-fresh");
  nativeRequests = reactions.length;
  assert.equal(await send({ ...fresh, update_id: nextMessage++ }), undefined);
  assert.equal(await send(stickerUpdate(makeSticker("sticker-cooldown"))), undefined);
  assert.equal(files.length, beforeDisabled + 1, "deduplication and the reaction cooldown run before downloading");
  assert.equal(reactions.length, nativeRequests);
  await aiReply(command("/babble Проверка памяти стикера", stickerFields), { request: "Проверка памяти стикера" });
  assert.doesNotMatch(JSON.stringify(calls.at(-1).input), /стикер-оригинал|Вижу тестовый стикер|data:image/u);

  const webChat = { ...group, id: group.id - 21 };
  const webFields = { chat: webChat, ...topic };
  const webCommand = (file, fields = webFields) => command(`/babble web ${githubRaw.replace(/README$/u, file)}`, fields);
  async function webNotice(update, pattern) {
    const before = sent.length;
    assert.equal(await send(update), undefined);
    await waitFor(() => sent.length > before);
    assert.match(sent[before].text, pattern);
  }
  await webNotice(webCommand("README"), /только в режиме ai/u);
  await send(command("/babblesettings ai", { ...webFields, from: admin }));
  await send(command("/babblesettings memory on", { ...webFields, from: admin }));
  const quote = update("Не добавляй эту реплику в веб-запрос", webFields);
  await send(quote);
  assert.equal(await send(update(githubPage, webFields)), undefined);
  await aiReply(command(`/babble ${githubPage}`, webFields), { request: githubPage });
  assert.match((await send(command("/babble web https://github.com.evil.test/test", webFields))).text, /HTTPS-ссылку/u);
  assert.match((await send(webCommand("README", { ...webFields, has_protected_content: true }))).text, /Защищённые/u);
  assert.equal(await send(webCommand("README", { ...webFields, forward_origin: { type: "hidden_user", date: 1, sender_user_name: "X" } })), undefined);
  assert.equal(webDownloads.length, 0, "no background browsing or opt-in via forwarded or protected commands");

  const webRequest = command(`/babble web ${githubPage}#L1 Что делает этот файл?`, { ...webFields, reply_to_message: quote.message });
  const webReply = await aiReply(webRequest, { request: "Что делает этот файл?" }, webRequest.message.message_id, `Вот разбор файла.\n\nИсточник: ${githubRaw}`);
  assert.equal(webReply.message_thread_id, topic.message_thread_id);
  assert.equal(webReply.link_preview_options.is_disabled, true);
  assert.deepEqual(webDownloads, ["README"]);
  const webCall = calls.at(-1);
  assert.deepEqual(webCall.prompt, { request: "Что делает этот файл?", web_source: { url: githubRaw, text: webText, truncated: false } });
  assert.equal(webCall.input.messages.length, 2);
  assert.equal(webCall.input.tools, undefined);
  assert.equal(await send({ ...webRequest, update_id: nextMessage++ }), undefined);
  assert.equal(webDownloads.length, 1, "retry doesn't fetch GitHub again");
  await aiReply(command("/babble Проверка памяти веб-запроса", webFields), { request: "Проверка памяти веб-запроса" });
  assert.doesNotMatch(JSON.stringify(calls.at(-1).input), /Вот разбор файла|Что делает этот файл|export const answer/u);

  const webCallsBeforeErrors = calls.length;
  await webNotice(webCommand("redirect"), /Не удалось открыть файл/u);
  await webNotice(webCommand("image.png"), /не вернул читаемый текстовый файл/u);
  assert.equal(calls.length, webCallsBeforeErrors);
  assert.deepEqual(webDownloads, ["README", "redirect", "image.png"], "redirects are never followed");
  const longFile = webCommand("long.txt");
  await aiReply(longFile, {}, longFile.message.message_id, `Вот разбор файла.\n\nИсточник: ${githubRaw.replace(/README$/u, "long.txt")} (прочитано только начало файла)`);
  assert.equal(calls.at(-1).prompt.web_source.truncated, true);
  assert.equal(calls.at(-1).prompt.web_source.text, "a".repeat(WEB_READ_EXCERPT_BYTES - 1));

  for (let i = webDownloads.length; i < WEB_READ_CHAT_LIMIT; i++) await webNotice(webCommand("missing"), /Не удалось открыть файл/u);
  await webNotice(webCommand("README"), /лимит чтения GitHub для этого чата/u);
  assert.equal(webDownloads.length, WEB_READ_CHAT_LIMIT, "failed requests still count toward the chat limit");
  await aiReply(command("/babble Обычный запрос после лимита", webFields), { request: "Обычный запрос после лимита" });
  const webDm = webCommand("README", { chat: privateChat });
  await aiReply(webDm, {}, webDm.message.message_id, `Вот разбор файла.\n\nИсточник: ${githubRaw}`);
  assert.equal(await send({ ...webDm, update_id: nextMessage++ }), undefined);
  assert.equal(webDownloads.length, WEB_READ_CHAT_LIMIT + 1, "private web requests are deduplicated");

  for (let i = webDownloads.length; i < WEB_READ_BOT_LIMIT; i++) {
    const id = 700 + i % 8;
    await webNotice(webCommand("missing", { chat: { ...privateChat, id }, ...from(id) }), /Не удалось открыть файл/u);
  }
  await webNotice(webCommand("README", { chat: { ...privateChat, id: 799 }, ...from(799) }), /Общий дневной лимит/u);
  assert.equal(webDownloads.length, WEB_READ_BOT_LIMIT, "the bot's cap is shared across chats");
  assert.deepEqual(mockErrors, []);
  console.log("AI replies, photo and sticker vision, native reactions, bounded GitHub reads, and uncapped text request tests passed.");
} finally {
  releaseFirst();
  releaseDownload?.();
  await worker?.stop();
  await new Promise((resolve) => mock.close(resolve));
}
