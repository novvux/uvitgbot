// Exercise Workers AI and Telegram through local mocks; no live tokens or inference needed.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { unstable_dev } from "wrangler";
import { BABBLE_AI_TEXT_LIMIT, DEFAULT_BABBLE_AI_MODEL, DEFAULT_BABBLE_VISION_MODEL, PREMIUM_BABBLE_AI_MODEL } from "../src/babble/ai.ts";
import { FREE_DAILY_NEURONS, PREMIUM_AI_MIN_NEURONS } from "../src/babble/usage.ts";
import { PREFERENCE_TTL_MS } from "../src/babble/preferences.ts";
import { rememberIntent } from "../src/babble/rules.ts";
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

const signOff = "заканчивай каждое сообщение словом «увы».";
const projectName = "наш проект называется «Маяк».";
const signature = { key: "signature", kind: "style", text: signOff };
const project = { key: "project", kind: "fact", text: projectName };
for (const phrase of [
  `Бабл, ${signOff}`, "@test_bot, можешь заканчивать каждое сообщение словом увы?",
  "добавляй в конец каждого сообщения «увы»", "теперь заканчивай каждый ответ словом увы",
  "в конце каждого ответа пиши «увы».", "Please end every message with “увы”.",
  "Бабл, запомни: наш проект называется «Маяк».", "Бабл, не забывай, что у нас встреча.", "Don't forget the release is on Friday.",
]) assert.equal(rememberIntent(phrase), "remember", phrase);
for (const phrase of [
  "End this reply with alas", "заканчивай ответ словом увы", "Мне говорят «запомни текст»",
  "В конце каждого ответа я пишу увы", "What does ‘always’ mean?",
]) {
  assert.equal(rememberIntent(phrase), undefined, phrase);
}
assert.equal(rememberIntent("Бабл, убери подпись"), "forget");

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
const memberResults = new Map();
const memberLookups = [];
const memberKey = (chatId, userId) => `${chatId}:${userId}`;
const webDownloads = [];
const webText = "export const answer = 42;\n";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aChkAAAAASUVORK5CYII=", "base64");
const widePng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAABkAAAAABCAMAAACxBpJmAAAAA1BMVEUAAP+KeNJXAAAAFUlEQVQ4y2NgGAWjYBSMglEwCsgAAAZBAAFUSEBMAAAAAElFTkSuQmCC", "base64");
const webp = Buffer.from("UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoIAAgAAgA0JaQAA3AA/vuUAAA=", "base64");
// Minimal ISO-BMFF header: the video loader only needs a valid `ftyp` box before Clef sees it.
const mp4 = Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0]);
const imagePart = (mime, bytes) => ({ type: "image_url", image_url: { url: `data:image/${mime};base64,${bytes.toString("base64")}` } });
const stickerDescription = "Белый кот машет лапой.";
const stickerReply = "Вижу тестовый стикер.";
const photoReply = "Вижу тестовую фотографию.";
const videoReply = "Вижу тестовое видео.";
const exactReply = "  Это текст модели: @имя.\nБез добавленной подписи.  ";
const webModelReply = `Вот разбор файла.\n\nПодробности: ${githubRaw}`;
const completion = (content) => ({ choices: [{ message: { content, reasoning_content: "Не показывать" } }] });
const taggedCompletion = (text, mentions, content = null) => ({ choices: [{ message: { content, tool_calls: [{
  type: "function", id: "tag_1", function: { name: "reply_with_mentions", arguments: JSON.stringify({ text, mentions }) },
}] } }] });
let memoryInference;
let limitExtensionAttempts = 0;
let rejectNextStickerDescription = false;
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
    if (req.url.startsWith("/file/botFAKE/photos/") || req.url.startsWith("/file/botFAKE/documents/")) {
      assert.equal(req.method, "GET");
      downloads.push(method);
      if (holdDownload) await holdDownload;
      if (method === "stream-over-limit.png") {
        res.writeHead(200, { "content-type": "image/png" });
        res.write(Buffer.alloc(300_000));
        res.end(Buffer.alloc(250_000));
      } else if (method === "redirect.png") res.writeHead(302, { location: "/file/botFAKE/photos/unexpected.png" }).end();
      else if (method === "invalid-image.png" || method === "document-invalid.png") res.writeHead(200).end("Not a photo");
      else if (method === "document-wide.png") res.writeHead(200, { "content-type": "image/png" }).end(widePng);
      else if (method === "document-webp.png") res.writeHead(200, { "content-type": "application/octet-stream" }).end(webp);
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
    if (req.url.startsWith("/file/botFAKE/videos/")) {
      assert.equal(req.method, "GET");
      downloads.push(method);
      if (holdDownload) await holdDownload;
      if (method.startsWith("invalid-video")) res.writeHead(200, { "content-type": "video/mp4" }).end("Not a video");
      else res.writeHead(200, { "content-type": "video/mp4" }).end(mp4);
      return;
    }
    if (req.url === "/test/ai") {
      if (payload.model === "@cf/cloudflare/clef-omni") {
        calls.push({ ...payload, prompt: payload.input, image: undefined });
        const answers = {
          setting: { type: "choice", choice: "indoor", confidence: 0.9, probabilities: { indoor: 0.9, outdoor: 0.1 } },
          action: { type: "choice", choice: "talking", confidence: 0.8, probabilities: { talking: 0.8, static: 0.2 } },
          tone: { type: "choice", choice: "funny", confidence: 0.7, probabilities: { funny: 0.7, neutral: 0.3 } },
          people: { type: "noul", noul: 0.95 }, animal: { type: "noul", noul: 0.05 },
          speech: { type: "noul", noul: 0.9 }, music: { type: "noul", noul: 0.1 },
          on_screen_text: { type: "noul", noul: 0.1 },
        };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ answers }));
        return;
      }
      const content = payload.input.messages.findLast(({ role }) => role === "user").content;
      const prompt = JSON.parse(Array.isArray(content) ? content[0].text : content);
      const image = Array.isArray(content) ? content[1] : undefined;
      calls.push({ ...payload, prompt, image });
      if (calls.length === 1) await holdFirst;
      if (prompt.request === "Проверка недоступности") {
        res.writeHead(503).end();
        return;
      }
      if (prompt.request === "Проверка квоты" || (prompt.task === "describe_sticker" && rejectNextStickerDescription)) {
        if (prompt.task) rejectNextStickerDescription = false;
        res.writeHead(429, { "x-test-ai-code": "3036" }).end();
        return;
      }
      if (memoryInference) {
        const inferred = memoryInference({ input: payload.input, prompt });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(inferred));
        return;
      }
      const webSource = prompt.web_source;
      const contentOut = prompt.task === "describe_sticker" ? stickerDescription
        : prompt.reaction_emojis ? prompt.message === "Недопустимый ответ" ? "🌟" : "❤️"
        : webSource ? prompt.request === "Что делает этот файл?" ? webModelReply
          : `Вот разбор файла.\n\nИсточник: ${webSource.url}${webSource.truncated ? " (прочитано только начало файла)" : ""}`
        : prompt.video_description ? videoReply
        : prompt.sticker_description ? stickerReply
        : image ? photoReply
        : prompt.request === "Сохрани дословный ответ модели" ? exactReply
        : prompt.request === "Как называется наш проект?" && prompt.remembered?.some(({ key }) => key === "project") ? "Проект называется «Маяк»."
        : "<think>Скрыто.</think>Это ответ ИИ.";
      if (prompt.request === "Проверка расширения лимита" && limitExtensionAttempts++ === 0) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          choices: [{ finish_reason: "length", message: { content: null, reasoning_content: "Не показывать" } }],
        }));
        return;
      }
      const choice = prompt.request === "Проверка лимита токенов"
        ? { finish_reason: "length", message: { content: null, reasoning_content: "Не показывать" } }
        : { message: { content: contentOut, reasoning_content: "Не показывать" } };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [choice] }));
      return;
    }
    let result = true;
    if (method === "getMe") result = bot;
    else if (method === "getChatMember") {
      memberLookups.push(payload);
      const lookup = memberResults.get(memberKey(payload.chat_id, payload.user_id));
      if (lookup === null) {
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error_code: 400, description: "user not found" }));
        return;
      }
      result = lookup ?? { user: { ...user, id: payload.user_id }, status: payload.user_id === admin.id ? "administrator" : "member" };
    } else if (method === "getChat") result = { ...group, id: payload.chat_id, available_reactions: chatReactions.get(payload.chat_id) };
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
          : payload.file_id.startsWith("document-") ? `documents/${payload.file_id}.png`
          : payload.file_id.startsWith("sticker-") ? `stickers/${payload.file_id}.${payload.file_id.endsWith("preview") ? "png" : "webp"}`
          : payload.file_id.startsWith("video-") || payload.file_id.startsWith("invalid-video") ? `videos/${payload.file_id}.mp4`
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
async function aiReply(update, prompt, target = update.message.message_id, expected = "Это ответ ИИ.", visionCalls = 0, chatModel = PREMIUM_BABBLE_AI_MODEL) {
  const index = calls.length + visionCalls;
  const count = sent.length;
  assert.equal(await send(update), undefined, "acknowledge the webhook without an immediate Telegram reply");
  await waitFor(() => calls.length > index);
  if (index === 0) {
    assert.equal(sent.length, count, "webhook returned before inference finished");
    releaseFirst();
  }
  const { input, prompt: actual } = calls[index];
  const expectedModel = actual.attachment_kind || actual.image_kind || actual.sticker_description || actual.video_description || actual.task === "describe_sticker"
    ? DEFAULT_BABBLE_VISION_MODEL : chatModel;
  assert.equal(calls[index].model, expectedModel);
  assert.equal(actual.request, prompt.request);
  if (prompt.quoted_message) {
    const original = update.message.reply_to_message;
    assert.equal(actual.current_author, update.message.from.first_name);
    assert.equal(actual.current_author_id, update.message.from.id);
    assert.equal(actual.reply_to.author, prompt.quoted_author ?? original.from.first_name);
    assert.equal(actual.reply_to.author_id, original.from.id);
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
  if (expectedModel === DEFAULT_BABBLE_VISION_MODEL) {
    assert.equal(input.max_completion_tokens, 384);
    assert.deepEqual(input.chat_template_kwargs, { enable_thinking: false });
    assert.equal(input.reasoning_effort, undefined);
    assert.doesNotMatch(input.messages[0].content, /\/no_think/u);
  } else if (expectedModel === DEFAULT_BABBLE_AI_MODEL || expectedModel === PREMIUM_BABBLE_AI_MODEL) {
    assert.equal(input.max_tokens, 1024);
    assert.equal(input.max_completion_tokens, undefined);
    assert.equal(input.chat_template_kwargs, undefined);
    assert.equal(input.reasoning_effort, "medium", "gpt-oss uses medium reasoning with room for the visible answer");
    if (input.tools) {
      assert.equal(input.tool_choice, undefined, "gpt-oss binding does not document tool_choice");
      assert.equal(input.parallel_tool_calls, undefined);
    }
  }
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
  const askForMemory = async (delivery, { request = delivery.message.text, name = "remember", args, result = "saved", answer = "Так и запишем, увы." } = {}) => {
    const before = calls.length;
    memoryInference = ({ input, prompt }) => {
      assert.equal(prompt.request, request);
      const last = input.messages.at(-1);
      if (last.role === "tool") {
        assert.equal(input.tools, undefined, "the model can make only one memory change per turn");
        assert.deepEqual(JSON.parse(last.content), {
          result,
          ...(result === "saved" ? { entry: args } : {}),
          ...(result === "removed" ? { removed_key: args.key } : {}),
        });
        return completion(answer);
      }
      if (!name) {
        assert.equal(input.tools, undefined, "a disabled or private memory request cannot change group memory");
        return completion(answer);
      }
      assert.deepEqual(input.tools.map(({ function: descriptor }) => descriptor.name), [name]);
      return { choices: [{ message: { content: null, tool_calls: [{
        type: "function", id: "memory_1", function: { name, arguments: JSON.stringify(args) },
      }] } }] };
    };
    try {
      await aiReply(delivery, { request }, undefined, answer, name ? 1 : 0);
    } finally {
      memoryInference = undefined;
    }
    assert.equal(calls.length, before + (name ? 2 : 1));
  };
  assert.match(await aiStatus(), /Режим болтовни в этом чате: off/u);
  assert.match((await send(command("/babble"))).text, /выключена/u);
  assert.equal(await send(command("/babblesettings ai")), undefined, "members cannot enable AI");
  assert.match(await aiStatus(), /Режим болтовни в этом чате: off/u);
  assert.equal(await send(command("/babblesettings ai", { from: admin })), undefined);
  const status = await aiStatus();
  assert.match(status, /Режим болтовни в этом чате: ai/u);
  assert.ok(status.includes(DEFAULT_BABBLE_AI_MODEL));
  assert.ok(status.includes(PREMIUM_BABBLE_AI_MODEL));
  assert.match(await aiStatus({}, "disabled"), /ИИ выключен в настройках Worker/u);
  assert.match(await aiStatus({}, "missing"), /нет привязки AI/u);
  assert.match(await aiStatus({ has_protected_content: true }), /Защищённый текст не передаётся/u);
  assert.match(await aiStatus({ sender_chat: group }), /от своего имени/u);
  assert.equal(calls.length, 0, "status does not consume AI quota");

  const aiUsage = async ({ set, add } = {}) => {
    const response = await worker.fetch("/test/ai-usage", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "test" },
      body: JSON.stringify({ set, add }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).neurons;
  };
  const setUsage = async (neurons) => assert.equal(await aiUsage({ set: neurons }), neurons);

  await aiReply(command("/babble"), {});
  assert.equal(calls.at(-1).model, PREMIUM_BABBLE_AI_MODEL, "a fresh daily budget uses the stronger chat model");
  const usageAfterReply = await aiUsage();
  assert.ok(usageAfterReply > 0, "solicited replies are recorded in the shared daily neuron ledger");

  await setUsage(FREE_DAILY_NEURONS - PREMIUM_AI_MIN_NEURONS + 1);
  await aiReply(command("/babble Запас нейронов", from(215)), { request: "Запас нейронов" },
    undefined, "Это ответ ИИ.", 0, DEFAULT_BABBLE_AI_MODEL);
  assert.ok(await aiUsage() > FREE_DAILY_NEURONS - PREMIUM_AI_MIN_NEURONS + 1,
    "the fallback call still updates the daily ledger");

  await setUsage(FREE_DAILY_NEURONS - PREMIUM_AI_MIN_NEURONS);
  await aiReply(command("/babble Граница запаса", from(216)), { request: "Граница запаса" },
    undefined, "Это ответ ИИ.", 0, PREMIUM_BABBLE_AI_MODEL);
  await setUsage(0);

  const asked = command("/babble@test_bot Почему небо голубое?");
  await aiReply(asked, { request: "Почему небо голубое?" });
  assert.deepEqual(calls.at(-1).prompt.addressee, { speaker: "assistant", reason: "command" });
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

  const mentioned = "👋 @test_bot а ты согласен?";
  await aiReply(update(mentioned, { ...from(208), reply_to_message: original, entities: [{ type: "mention", offset: 3, length: 9 }] }),
    { request: mentioned, quoted_message: original.text });
  assert.deepEqual(calls.at(-1).prompt.addressee, { speaker: "assistant", reason: "mention" });
  assert.notEqual(calls.at(-1).prompt.reply_to.speaker, "assistant", "a quote from another user is context, not the addressee");
  await aiReply(update("И что?", { ...from(209), reply_to_message: { ...original, from: bot } }),
    { request: "И что?", quoted_message: original.text });
  assert.deepEqual(calls.at(-1).prompt.addressee, { speaker: "assistant", reason: "reply" });
  await aiReply(command("/babble Это ты?", { reply_to_message: { ...original, from: { ...bot, id: 2, first_name: "OtherBot" } } }),
    { request: "Это ты?", quoted_message: original.text });
  const afterAll = calls.length;
  assert.equal(await send(update("Обычное сообщение", from(210))), undefined);
  assert.equal(calls.length, afterAll, "all mode still does not send unrelated chat");

  await aiReply(command("/babble Проверка недоступности", from(211)), { request: "Проверка недоступности" }, undefined, "ИИ сейчас недоступен. Попробуйте позже.");
  await aiReply(command("/babble Проверка квоты", from(213)), { request: "Проверка квоты" }, undefined, "Дневная квота Workers AI исчерпана. Попробуйте завтра.");
  await aiReply(command("/babble Проверка лимита токенов", from(214)), { request: "Проверка лимита токенов" }, undefined, "ИИ сейчас недоступен. Попробуйте позже.");
  const extensionStart = calls.length;
  await aiReply(command("/babble Проверка расширения лимита", from(217)), { request: "Проверка расширения лимита" });
  assert.equal(calls.length, extensionStart + 2, "a truncated reply retries with a larger output cap");
  assert.equal(calls[extensionStart].input.max_tokens, 1024);
  assert.equal(calls[extensionStart + 1].input.max_tokens, 2048);
  const beforeOff = calls.length;
  await send(command("/babblesettings off", { from: admin }));
  assert.match(await aiStatus(), /Режим болтовни в этом чате: off/u);
  assert.match((await send(command("/babble Вопрос", from(212)))).text, /выключена/u);
  assert.equal(calls.length, beforeOff);

  const privateChat = { id: user.id, type: "private", first_name: user.first_name };
  const dm = command("/babble Сколько дней?", { chat: privateChat });
  await aiReply(dm, { request: "Сколько дней?" });
  assert.equal(await send({ ...dm, update_id: 99998 }), undefined, "private replays are ignored");

  const upgradeLegacy = async (chat, mode, previous, seedMemory = false) => {
    const response = await worker.fetch("/test/legacy", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "test" },
      body: JSON.stringify({ chatId: chat.id, mode, previous, seedMemory }),
    });
    assert.equal(response.status, 200);
    const migrated = await response.json();
    assert.deepEqual(migrated.remainingKeys, [], "old mode, model, and usage keys are cleaned up");
    return migrated;
  };
  const oldQuestions = { ...group, id: group.id - 1 };
  const oldMarkov = { ...group, id: group.id - 2 };
  const oldAll = { ...group, id: group.id - 3 };
  const currentAi = { ...group, id: group.id - 5 };
  await upgradeLegacy(oldQuestions, "questions");
  await upgradeLegacy(oldMarkov, "all", "markov");
  await upgradeLegacy(oldAll, "all");
  const retained = await upgradeLegacy(currentAi, "questions", "ai", true);
  assert.deepEqual(retained.history, [2], "migration prunes history outside the new window but keeps recent history");
  assert.equal(retained.notes, 400, "migration trims existing notes over the per-chat cap");
  assert.match(await aiStatus({ chat: oldQuestions }), /Режим болтовни в этом чате: off/u, "don't widen question-only AI");
  assert.match(await aiStatus({ chat: oldMarkov }), /Режим болтовни в этом чате: off/u, "don't opt Markov chats into AI");
  assert.match(await aiStatus({ chat: oldAll }), /Режим болтовни в этом чате: ai/u, "keep legacy full AI opt-in");
  assert.match(await aiStatus({ chat: currentAi }), /Режим болтовни в этом чате: ai/u, "keep current AI opt-in");
  await aiReply(command("/babble", { chat: oldAll }), {});
  await send(command("/babblesettings markov", { chat: oldAll, from: admin }));
  assert.match(await aiStatus({ chat: oldAll }), /Режим болтовни в этом чате: ai/u, "retired options don't change mode");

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
  assert.equal(files.length, 0, "ordinary group photos need to address the bot or use proactive memory");
  const beforeVision = calls.length;
  assert.match(await aiStatus({ chat: visionChat }), /Просмотр фото и стикеров: включён/u, "vision is enabled without an opt-in command");
  const noVisionStatus = await aiStatus({ chat: visionChat }, "vision-off");
  assert.match(noVisionStatus, /Модель зрения: выключена/u);
  assert.match(noVisionStatus, /Просмотр фото и стикеров: недоступен/u);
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
  assert.deepEqual(calls[beforeVision].image, imagePart("png", png));
  assert.equal(calls[beforeVision].input.tools, undefined);
  assert.equal(await send({ ...photoQuestion, update_id: nextMessage++ }), undefined);
  assert.equal(files.length, 1, "Telegram retries don't download again");
  const followupCall = calls.length;
  await aiReply(command("/babble Проверка памяти фото", { chat: visionChat, ...topic }), { request: "Проверка памяти фото" });
  assert.doesNotMatch(JSON.stringify(calls[followupCall].input), /Что на этом фото\?|Вижу тестовую фотографию|data:image/u);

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
  await aiReply(dmPicture, {}, undefined, photoReply);
  assert.deepEqual(calls.at(-1).image, imagePart("png", png), "a plain DM photo needs no command");
  const beforeAutomaticPhotos = calls.length;
  assert.equal(await send({ ...dmPicture, update_id: nextMessage++ }), undefined);
  assert.equal(await send(update(undefined, { chat: privateChat, photo: previews, caption: "/other@another_bot",
    caption_entities: [{ type: "bot_command", offset: 0, length: 18 }] })), undefined);

  const photoFields = { chat: visionChat, ...topic };
  const photoBotParent = { ...original, ...photoFields, from: bot };
  const addressedPhoto = (fields = {}) => update(undefined, { ...photoFields, photo: previews, reply_to_message: photoBotParent, ...fields });
  assert.equal(await send(addressedPhoto()), undefined, "vision off also stops automatic photo replies");
  await send(command("/babblesettings vision on", asAdmin));
  assert.equal(await send(addressedPhoto({ has_protected_content: true })), undefined);
  assert.equal(await send(addressedPhoto({ forward_origin: { type: "hidden_user", date: 1, sender_user_name: "Гость" } })), undefined);
  assert.equal(calls.length, beforeAutomaticPhotos, "protected, opted-out, unsupported, forwarded, and retried photos don't reach AI");
  const photoMention = [{ type: "mention", offset: 0, length: 9 }];
  const mentionedPhoto = update(undefined, { ...photoFields, photo: previews, caption: "@test_bot Привет", caption_entities: photoMention });
  await aiReply(mentionedPhoto, { request: mentionedPhoto.message.caption }, undefined, photoReply);
  assert.deepEqual(calls.at(-1).image, imagePart("png", png), "include the attachment when the caption mentions the bot");
  const directPhoto = addressedPhoto();
  const directAnswer = await aiReply(directPhoto, { quoted_message: photoBotParent.text }, undefined, photoReply);
  assert.equal(directAnswer.message_thread_id, topic.message_thread_id);
  assert.deepEqual(calls.at(-1).image, imagePart("png", png), "include the attachment in a captionless reply to the bot");
  assert.equal(calls.at(-1).prompt.attachment_source, "current_message");

  const imageFile = (file_id, fields = {}) => ({
    file_id, file_unique_id: file_id, file_name: "screen.png", mime_type: "image/png", file_size: png.length, ...fields,
  });
  const fileReply = (document, fields = {}) => addressedPhoto({ photo: undefined, document, ...fields });
  const attachedFile = imageFile("document-as-file");
  const botPhoto = { ...photoBotParent, text: undefined, caption: photoBotParent.text, photo: [size("bot-parent-image")] };
  const fileDelivery = fileReply(attachedFile, { reply_to_message: botPhoto });
  const beforeFileReply = files.length;
  await aiReply(fileDelivery, { quoted_message: botPhoto.caption }, undefined, photoReply);
  assert.deepEqual(files.slice(beforeFileReply), [attachedFile.file_id], "download only the file in the new reply, not the bot's photo");
  assert.deepEqual(calls.at(-1).image, imagePart("png", png));
  assert.equal(calls.at(-1).prompt.attachment_source, "current_message");
  assert.equal(calls.at(-1).input.tools, undefined);
  const beforeReplay = files.length;
  assert.equal(await send({ ...fileDelivery, update_id: nextMessage++ }), undefined);
  assert.equal(files.length, beforeReplay);

  const webpFile = imageFile("document-webp", { mime_type: "application/octet-stream", file_name: "sketch.WEBP" });
  const fileWithCaption = fileReply(webpFile, { caption: "/babble@TEST_BOT Что на эскизе?" });
  await aiReply(fileWithCaption, { request: "Что на эскизе?", quoted_message: photoBotParent.text }, undefined, photoReply);
  assert.deepEqual(calls.at(-1).image, imagePart("webp", webp), "validate file bytes rather than assuming the Telegram path is the format");

  const preview = size("document-thumbnail", 128);
  const beforeFallback = files.length;
  await aiReply(fileReply(imageFile("document-large", { file_size: 600_000, thumbnail: preview })),
    { quoted_message: photoBotParent.text }, undefined, photoReply);
  assert.deepEqual(files.slice(beforeFallback), [preview.file_id], "known oversized files use their thumbnail without downloading the original");
  const beforeWide = files.length;
  await aiReply(fileReply(imageFile("document-wide", { thumbnail: preview })),
    { quoted_message: photoBotParent.text }, undefined, photoReply);
  assert.deepEqual(files.slice(beforeWide), ["document-wide", preview.file_id], "check the pixel dimensions of image files before handing them to AI");
  assert.deepEqual(calls.at(-1).image, imagePart("png", png));

  for (const [file, notice] of [
    [imageFile("document-wide"), /слишком большое/u],
    [imageFile("document-invalid"), /Не удалось открыть/u],
  ]) {
    const before = { calls: calls.length, sent: sent.length };
    assert.equal(await send(fileReply(file)), undefined);
    await waitFor(() => sent.length > before.sent);
    assert.match(sent[before.sent].text, notice);
    assert.equal(calls.length, before.calls, "an unusable file is not sent to the model as text or image");
  }
  const beforeNonImage = files.length;
  await aiReply(fileReply(imageFile("document-pdf", { mime_type: "application/pdf", file_name: "report.pdf", thumbnail: preview }),
    { caption: "Вот отчёт" }), { request: "Вот отчёт", quoted_message: photoBotParent.text });
  assert.equal(files.length, beforeNonImage, "an unrelated document is not downloaded even if it has a thumbnail");
  assert.equal(calls.at(-1).image, undefined);

  const crossTopic = { origin: { type: "user", sender_user: bot, date: photoBotParent.date }, chat: visionChat, message_id: photoBotParent.message_id };
  const otherTopic = addressedPhoto({ photo: [size("cross-topic")], reply_to_message: undefined, external_reply: crossTopic,
    quote: { text: "Текст из другой темы", position: 0 } });
  const otherTopicAnswer = await aiReply(otherTopic, {}, undefined, photoReply);
  assert.equal(otherTopicAnswer.message_thread_id, topic.message_thread_id);
  assert.equal(files.at(-1), "cross-topic");
  assert.deepEqual(calls.at(-1).image, imagePart("png", png));
  assert.doesNotMatch(JSON.stringify(calls.at(-1).input), /Текст из другой темы/u);
  const beforeDeniedTopics = files.length;
  for (const external_reply of [
    { ...crossTopic, chat: group },
    { ...crossTopic, origin: { ...crossTopic.origin, sender_user: { ...bot, id: 999 } } },
  ]) {
    assert.equal(await send(addressedPhoto({ reply_to_message: undefined, external_reply })), undefined);
  }
  assert.equal(files.length, beforeDeniedTopics, "external replies to another chat or another bot don't trigger vision");

  const askedByMention = update("@test_bot Что видно?", { ...photoFields, entities: photoMention, reply_to_message: picture.message });
  await aiReply(askedByMention, { request: askedByMention.message.text, quoted_message: picture.message.caption }, undefined, photoReply);
  assert.deepEqual(calls.at(-1).image, imagePart("png", png), "include a photo in the immediate reply target");
  assert.equal(calls.at(-1).prompt.attachment_source, "reply_target");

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
  const beforeStickers = { calls: calls.length, files: files.length };
  assert.equal(await send(stickerUpdate(makeSticker("sticker-unaddressed"))), undefined);
  assert.equal(files.length, beforeStickers.files, "unaddressed group stickers still need proactive opt-in");
  const stickerBotParent = { ...original, chat: stickerChat, from: bot };
  const staticSticker = stickerUpdate(makeSticker("sticker-static"), { reply_to_message: stickerBotParent });
  await aiReply(staticSticker, { quoted_message: stickerBotParent.text }, undefined, stickerReply, 1);
  assert.deepEqual(files.slice(beforeStickers.files), ["sticker-static"]);
  assert.deepEqual(calls[beforeStickers.calls].image, imagePart("webp", webp));
  assert.deepEqual(calls[beforeStickers.calls].prompt, { task: "describe_sticker" }, "the cache is not influenced by the conversation");
  assert.equal(calls[beforeStickers.calls].input.max_completion_tokens, 96);
  assert.equal(calls.at(-1).image, undefined);
  assert.equal(calls.at(-1).prompt.sticker_description, stickerDescription);
  assert.equal(calls.at(-1).prompt.attachment_source, "current_message");
  assert.equal(calls.at(-1).input.tools, undefined);

  const sameSticker = makeSticker("sticker-new-file-id", { file_unique_id: staticSticker.message.sticker.file_unique_id });
  const repeated = stickerUpdate(sameSticker, { from: admin, reply_to_message: stickerBotParent });
  await aiReply(repeated, { quoted_message: stickerBotParent.text }, undefined, stickerReply);
  assert.equal(files.length, beforeStickers.files + 1, "new file IDs for the same sticker reuse the cache");
  assert.equal(calls.at(-1).image, undefined, "the model sees only text on a cache hit");
  assert.equal(calls.at(-1).prompt.sticker_description, stickerDescription);

  const directSticker = stickerUpdate(sameSticker, { chat: privateChat, is_topic_message: undefined, message_thread_id: undefined });
  const beforeDmSticker = calls.length;
  await aiReply(directSticker, {}, undefined, stickerReply, 1);
  assert.equal(files.at(-1), sameSticker.file_id, "sticker descriptions are not shared between chats");
  assert.deepEqual(calls[beforeDmSticker].image, imagePart("webp", webp));
  assert.equal(await send({ ...directSticker, update_id: nextMessage++ }), undefined);
  assert.equal(calls.length, beforeDmSticker + 2, "a retried DM sticker is ignored");

  async function expectReaction(delivery, target, visionCalls = 0) {
    const before = { sent: sent.length, calls: calls.length, reactions: reactions.length };
    assert.equal(await send(delivery), undefined);
    await waitFor(() => reactions.length > before.reactions);
    assert.equal(sent.length, before.sent, "reacting never sends a message");
    assert.equal(calls.length, before.calls + 1 + visionCalls);
    assert.equal(calls.at(-1).input.tools, undefined);
    assert.deepEqual(reactions.at(-1), { chat_id: target.message.chat.id, message_id: target.message.message_id, reaction: [heart] });
  }
  const beforeCachedReaction = files.length;
  await expectReaction(stickerCommand(staticSticker), staticSticker);
  assert.deepEqual(calls.at(-1).prompt, { image_kind: "sticker", sticker_description: stickerDescription, reaction_emojis: ["❤"] });
  assert.equal(calls.at(-1).image, undefined);
  assert.equal(files.length, beforeCachedReaction, "manual reactions also use the warmed description");

  const concurrent = ["sticker-parallel", "sticker-alias"].map((id) => stickerCommand(
    stickerUpdate(makeSticker(id, { file_unique_id: "parallel" })), "Опиши параллельный стикер"));
  const beforeConcurrent = { calls: calls.length, files: files.length, downloads: downloads.length, sent: sent.length };
  holdDownload = new Promise((resolve) => { releaseDownload = resolve; });
  assert.equal(await send(concurrent[0]), undefined);
  await waitFor(() => downloads.length > beforeConcurrent.downloads);
  assert.equal(await send(concurrent[1]), undefined);
  await delay(30);
  releaseDownload();
  holdDownload = undefined;
  await waitFor(() => sent.length >= beforeConcurrent.sent + 2);
  assert.deepEqual(files.slice(beforeConcurrent.files), ["sticker-parallel"], "overlapping updates share the sticker download");
  const concurrentCalls = calls.slice(beforeConcurrent.calls);
  assert.equal(concurrentCalls.filter(({ image }) => image).length, 1, "only one concurrent update runs vision");
  assert.equal(concurrentCalls.filter(({ prompt }) => prompt.sticker_description === stickerDescription).length, 2);

  const expired = await worker.fetch("/test/expire-stickers", {
    method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "test" }, body: JSON.stringify({ chatId: stickerChat.id }),
  });
  assert.equal(expired.status, 200);
  const refreshed = stickerCommand(repeated, "Что на стикере после истечения срока?");
  const beforeRefresh = files.length;
  await aiReply(refreshed, { request: "Что на стикере после истечения срока?", quoted_message: "[стикер]" }, undefined, stickerReply, 1);
  assert.deepEqual(files.slice(beforeRefresh), [sameSticker.file_id], "an expired description is replaced instead of reused");

  for (const flag of ["is_animated", "is_video"]) {
    const preview = stickerUpdate(makeSticker(`sticker-${flag}`, { [flag]: true, thumbnail: size("sticker-preview", 128) }));
    const describe = stickerCommand(preview, "Опиши стикер");
    const firstCall = calls.length;
    await aiReply(describe, { request: "Опиши стикер", quoted_message: "[стикер]" }, undefined, stickerReply, 1);
    assert.equal(files.at(-1), "sticker-preview");
    assert.deepEqual(calls[firstCall].image, imagePart("png", png));
  }
  const noPreview = stickerUpdate(makeSticker("sticker-no-preview", { is_animated: true }));
  const beforeInvalid = { calls: calls.length, files: files.length, sent: sent.length };
  assert.equal(await send(stickerCommand(noPreview, "Опиши стикер")), undefined);
  await waitFor(() => sent.length > beforeInvalid.sent);
  assert.match(sent.at(-1).text, /нет подходящего неподвижного превью/u);
  assert.equal(files.length, beforeInvalid.files);
  assert.equal(calls.length, beforeInvalid.calls);

  const quotaSticker = stickerUpdate(makeSticker("sticker-quota"));
  const beforeQuota = { calls: calls.length, files: files.length, sent: sent.length };
  rejectNextStickerDescription = true;
  assert.equal(await send(stickerCommand(quotaSticker, "Опиши стикер")), undefined);
  await waitFor(() => sent.length > beforeQuota.sent);
  assert.match(sent.at(-1).text, /Дневная квота Workers AI исчерпана/u);
  assert.equal(calls.length, beforeQuota.calls + 1, "no text inference after a failed description");
  await aiReply(stickerCommand(quotaSticker, "Опиши стикер"), { request: "Опиши стикер", quoted_message: "[стикер]" }, undefined, stickerReply, 1);
  assert.deepEqual(files.slice(beforeQuota.files), ["sticker-quota", "sticker-quota"], "failures are not cached");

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
    { has_protected_content: true }, { date: Math.floor(Date.now() / 1000) - 8 * 60 },
    { forward_origin: { type: "hidden_user", date: 1, sender_user_name: "Гость" } },
    { via_bot: bot },
  ]) assert.equal(await send(stickerUpdate(makeSticker("sticker-denied"), fields)), undefined);
  assert.equal(files.length, beforeDisabled, "no download after opt-out, or for protected, stale, forwarded, or via-bot stickers");
  const fresh = stickerUpdate(makeSticker("sticker-fresh"));
  await expectReaction(fresh, fresh, 1);
  assert.equal(files.at(-1), "sticker-fresh");
  nativeRequests = reactions.length;
  assert.equal(await send({ ...fresh, update_id: nextMessage++ }), undefined);
  assert.equal(await send(stickerUpdate(makeSticker("sticker-cooldown"))), undefined);
  assert.equal(files.length, beforeDisabled + 1, "deduplication and the reaction cooldown run before downloading");
  assert.equal(reactions.length, nativeRequests);
  await aiReply(command("/babble Проверка памяти стикера", stickerFields), { request: "Проверка памяти стикера" });
  assert.doesNotMatch(JSON.stringify(calls.at(-1).input), /Белый кот|Вижу тестовый стикер|data:image/u);

  const renewed = stickerCommand(staticSticker, "Что на этом стикере?");
  const beforeRenew = files.length;
  await aiReply(renewed, { request: "Что на этом стикере?", quoted_message: "[стикер]" }, undefined, stickerReply, 1);
  assert.deepEqual(files.slice(beforeRenew), ["sticker-static"], "switching vision off clears the chat's sticker cache");

  chatReactions.set(visionChat.id, [heart]);
  await send(command("/babblesettings memory proactive", asAdmin));
  const beforeUnaddressedFile = files.length;
  assert.equal(await send(fileReply(attachedFile, { reply_to_message: undefined, date: Math.floor(Date.now() / 1000) })), undefined);
  assert.equal(files.length, beforeUnaddressedFile, "ordinary group documents don't trigger proactive vision");
  const freshPhoto = update(undefined, { ...photoFields, photo: [size("proactive")], date: Math.floor(Date.now() / 1000) });
  await expectReaction(freshPhoto, freshPhoto);
  assert.deepEqual(calls.at(-1).image, imagePart("png", png));
  assert.equal(calls.at(-1).prompt.image_kind, "photo");
  const afterFreshPhoto = files.length;
  assert.equal(await send(stickerUpdate(makeSticker("sticker-after-photo"), photoFields)), undefined);
  assert.equal(files.length, afterFreshPhoto, "automatic photo and sticker reactions share a cooldown");

  const videoChat = { ...group, id: group.id - 26, is_forum: true };
  const videoTopic = { ...topic, message_thread_id: 47 };
  const videoFields = { chat: videoChat, ...videoTopic };
  const videoAdmin = { ...videoFields, from: admin };
  await send(command("/babblesettings ai", videoAdmin));
  await send(command("/babblesettings memory on", videoAdmin));
  await send(command("/babblesettings video on", videoAdmin));
  const videoThumb = (id = "thumb-video") => ({ file_id: id, file_unique_id: `u-${id}`, width: 320, height: 180, file_size: 1000 });
  const makeVideo = (file_id, fields = {}) => ({ file_id, file_unique_id: `u-${file_id}`, duration: 12,
    width: 640, height: 360, file_size: 1000, mime_type: "video/mp4", thumbnail: videoThumb(), ...fields });
  const videoMessage = update(undefined, { ...videoFields, video: makeVideo("video-main"), caption: "Подпись к видео" });
  const videoCommand = (target = videoMessage.message, fields = videoFields) =>
    command("/babble Опиши видео", { ...fields, reply_to_message: target });
  const expectedVideoFacts = "Видео 0:12, 640×360. Сцена: в помещении. Действие: разговор. Тон: смешное. Люди: да. Животные: нет. Речь: да. Музыка: нет. Текст на экране: нет.";

  async function videoAnswer(delivery, expected = expectedVideoFacts, source = "reply_target") {
    const before = { calls: calls.length, sent: sent.length, files: files.length };
    assert.equal(await send(delivery), undefined, "acknowledge the video command without an immediate reply");
    await waitFor(() => calls.length >= before.calls + 2 && sent.length > before.sent);
    const [clef, completion] = calls.slice(before.calls, before.calls + 2);
    assert.equal(clef.model, "@cf/cloudflare/clef-omni");
    assert.equal(clef.input.model, "clef-omni");
    assert.equal(clef.input.videos.length, 1);
    assert.equal(clef.input.videos[0].content_type, "video/mp4");
    assert.equal(Buffer.from(clef.input.videos[0].base64, "base64").subarray(4, 8).toString(), "ftyp");
    assert.ok(clef.input.questions.action);
    assert.match(clef.input.state, /describe_video/u);
    assert.equal(completion.model, DEFAULT_BABBLE_VISION_MODEL);
    assert.equal(completion.prompt.request, "Опиши видео");
    assert.equal(completion.prompt.video_description, expected);
    assert.equal(completion.prompt.attachment_source, source);
    assert.deepEqual(completion.image, imagePart("png", png));
    assert.equal(sent[before.sent].text, videoReply);
    return { clef, completion, before };
  }

  const beforeProactiveVideo = { calls: calls.length, files: files.length };
  assert.equal(await send(videoMessage), undefined);
  await delay(30);
  assert.equal(calls.length, beforeProactiveVideo.calls, "videos are not analyzed without addressing the bot");
  assert.equal(files.length, beforeProactiveVideo.files);

  const firstVideo = await videoAnswer(videoCommand());
  assert.deepEqual(files.slice(firstVideo.before.files), ["video-main", "thumb-video"]);
  assert.deepEqual(downloads.slice(-2), ["video-main.mp4", "thumb-video.png"]);

  const cacheStart = { calls: calls.length, files: files.length, sent: sent.length };
  assert.equal(await send(videoCommand()), undefined);
  await waitFor(() => calls.length > cacheStart.calls && sent.length > cacheStart.sent);
  assert.equal(calls.length, cacheStart.calls + 1, "cached facts skip the video model");
  assert.equal(calls.at(-1).prompt.video_description, expectedVideoFacts);
  assert.deepEqual(files.slice(cacheStart.files), ["thumb-video"], "a cached video still needs its preview frame");

  await send(command("/babblesettings video off", videoAdmin));
  const videoOff = { calls: calls.length, files: files.length };
  assert.match((await send(videoCommand())).text, /Просмотр видео выключен/u);
  assert.equal(calls.length, videoOff.calls);
  assert.equal(files.length, videoOff.files);
  await send(command("/babblesettings video on", videoAdmin));

  const fallbackFacts = "Видео 0:12, 640×360. Полный разбор недоступен; приложен только кадр-превью.";
  async function fallbackVideoAnswer(delivery) {
    const before = { calls: calls.length, sent: sent.length };
    assert.equal(await send(delivery), undefined);
    await waitFor(() => calls.length > before.calls && sent.length > before.sent);
    assert.equal(calls.length, before.calls + 1, "a rejected clip goes straight to the thumbnail");
    assert.equal(calls.at(-1).prompt.video_description, fallbackFacts);
    assert.deepEqual(calls.at(-1).image, imagePart("png", png));
    assert.equal(sent[before.sent].text, videoReply);
  }

  const oversizedVideo = update(undefined, { ...videoFields, video: makeVideo("video-big", { file_size: 9 * 1024 * 1024 }) });
  const oversizedStart = { calls: calls.length, files: files.length, downloads: downloads.length };
  await fallbackVideoAnswer(videoCommand(oversizedVideo.message));
  assert.deepEqual(files.slice(oversizedStart.files), ["thumb-video"], "reject by file_size before downloading the clip");
  assert.deepEqual(downloads.slice(oversizedStart.downloads), ["thumb-video.png"]);

  const invalidVideo = update(undefined, { ...videoFields, video: makeVideo("invalid-video") });
  const invalidStart = { calls: calls.length, files: files.length, downloads: downloads.length };
  await fallbackVideoAnswer(videoCommand(invalidVideo.message));
  assert.deepEqual(files.slice(invalidStart.files), ["invalid-video", "thumb-video"]);
  assert.deepEqual(downloads.slice(invalidStart.downloads), ["invalid-video.mp4", "thumb-video.png"]);

  const noPreviewVideo = update(undefined, { ...videoFields,
    video: makeVideo("video-no-preview", { file_size: 9 * 1024 * 1024, thumbnail: undefined }) });
  const noPreviewStart = { calls: calls.length, files: files.length, sent: sent.length };
  assert.equal(await send(videoCommand(noPreviewVideo.message)), undefined);
  await waitFor(() => sent.length > noPreviewStart.sent);
  assert.match(sent[noPreviewStart.sent].text, /Видео слишком большое/u);
  assert.equal(calls.length, noPreviewStart.calls);
  assert.equal(files.length, noPreviewStart.files, "no clip or preview download when the thumbnail is unavailable");

  const videoNote = update(undefined, { ...videoFields, video_note: { file_id: "video-note", file_unique_id: "u-video-note",
    length: 480, duration: 5, file_size: 1000, thumbnail: videoThumb("thumb-note") } });
  await videoAnswer(videoCommand(videoNote.message),
    "Видео 0:05, 480×480. Сцена: в помещении. Действие: разговор. Тон: смешное. Люди: да. Животные: нет. Речь: да. Музыка: нет. Текст на экране: нет.");
  assert.deepEqual(files.slice(-2), ["video-note", "thumb-note"]);

  const textOnlyChat = { ...group, id: group.id - 27 };
  const textOnlyFields = { chat: textOnlyChat, ...videoTopic };
  await send(command("/babblesettings ai", { ...textOnlyFields, from: admin }));
  await send(command("/babblesettings memory on", { ...textOnlyFields, from: admin }));
  const textOnlyRequest = command("/babble Привет", textOnlyFields);
  const textOnlyStart = { calls: calls.length, files: files.length, sent: sent.length };
  assert.equal(await send(textOnlyRequest, { "x-test-ai-setup": "text-only" }), undefined);
  await waitFor(() => calls.length > textOnlyStart.calls && sent.length > textOnlyStart.sent);
  assert.equal(calls.at(-1).model, "@cf/meta/llama-3.2-3b-instruct");
  assert.equal(calls.at(-1).image, undefined);
  assert.equal(calls.at(-1).prompt.image_kind, undefined);
  assert.equal(files.length, textOnlyStart.files, "a text-only chat model does not touch media");
  assert.equal(sent[textOnlyStart.sent].text, "Это ответ ИИ.");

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

  await askForMemory(update(`Бабл, ${signOff}`, webFields), { args: signature });
  const webRequest = command(`/babble web ${githubPage}#L1 Что делает этот файл?`, { ...webFields, reply_to_message: quote.message });
  const webReply = await aiReply(webRequest, { request: "Что делает этот файл?" }, webRequest.message.message_id, webModelReply);
  await send(command("/babblesettings rules clear", { ...webFields, from: admin }));
  assert.equal(webReply.message_thread_id, topic.message_thread_id);
  assert.equal(webReply.link_preview_options.is_disabled, true);
  assert.deepEqual(webDownloads, ["README"]);
  const webCall = calls.at(-1);
  assert.deepEqual(webCall.prompt, {
    request: "Что делает этот файл?", web_source: { url: githubRaw, text: webText, truncated: false }, remembered: [signature],
  });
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
  const ruleChat = { ...group, id: group.id - 22, is_forum: true };
  const ruleFields = { chat: ruleChat, ...topic };
  const ruleAdmin = { ...ruleFields, from: admin };
  const currentMemory = async (option = "") => {
    await send(command(`/babblesettings rules${option ? ` ${option}` : ""}`, ruleAdmin));
    return sent.at(-1).text;
  };
  const freshTopic = { ...ruleFields, message_thread_id: 87 };
  const plainRequest = "Сохрани дословный ответ модели";
  const askIn = (fields, question = plainRequest, expected = exactReply) => aiReply(command(`/babble ${question}`, fields), { request: question }, undefined, expected);
  await send(command("/babblesettings ai", ruleAdmin));
  const oldMemory = update("Бабл, запомни: старый текст.", ruleFields);
  const stored = async (path, chatId = ruleChat.id, extra = {}) => {
    const res = await worker.fetch(path, {
      method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "test" }, body: JSON.stringify({ chatId, ...extra }),
    });
    assert.equal(res.status, 200);
    return res.json();
  };
  const styleMemory = update(`Бабл, ${signOff}`, ruleFields);
  const beforeStyleSave = Date.now();
  await askForMemory(styleMemory, { args: signature });
  const [initialStyle] = await stored("/test/remembered");
  assert.equal(initialStyle.key, signature.key);
  assert.ok(initialStyle.expires_at >= beforeStyleSave + PREFERENCE_TTL_MS && initialStyle.expires_at <= Date.now() + PREFERENCE_TTL_MS);
  assert.equal(await stored("/test/next-alarm"), initialStyle.expires_at, "expiry is scheduled even with background memory off");
  assert.equal(await send({ ...styleMemory, update_id: nextMessage++ }), undefined, "duplicate requests are ignored");
  await askForMemory(oldMemory, { args: { key: "signature", kind: "style", text: "старый текст." }, result: "stale", answer: "Уже есть новая запись." });
  await askForMemory(update(`Бабл, запомни: ${projectName}`, ruleFields), { args: project, answer: "Запомнил название." });
  for (let i = 0; i < 7; i++) {
    await askIn({ ...freshTopic, ...from(800 + i) });
    assert.deepEqual(calls.at(-1).prompt.remembered, [project, signature]);
    assert.equal(calls.at(-1).input.tools, undefined, "ordinary replies do not have memory write tools");
  }
  await askIn(freshTopic, "Как называется наш проект?", "Проект называется «Маяк».");
  assert.match(await currentMemory(), /signature \(стиль на 24 ч\.\): заканчивай каждое сообщение словом «увы»/u);

  await send(command("/babblesettings memory on", ruleAdmin));
  memoryInference = ({ input }) => {
    assert.deepEqual(input.tools.map(({ function: descriptor }) => descriptor.name), ["chat_history"]);
    return { choices: [{ message: { content: exactReply, tool_calls: [{
      type: "function", id: "unexpected_write", function: { name: "remember", arguments: JSON.stringify({ ...signature, text: plainRequest }) },
    }] } }] };
  };
  try {
    await askIn(freshTopic);
  } finally {
    memoryInference = undefined;
  }
  assert.match(await currentMemory(), /signature \(стиль на 24 ч\.\): заканчивай каждое сообщение словом «увы»/u, "an unsolicited tool call cannot overwrite memory");
  await send(command("/babblesettings memory clear", ruleAdmin));
  await send(command("/babblesettings memory off", ruleAdmin));
  await askIn(freshTopic);
  assert.deepEqual(calls.at(-1).prompt.remembered, [project, signature]);
  for (const chat of [group, privateChat]) {
    await askIn({ chat });
    assert.equal(calls.at(-1).prompt.remembered, undefined, "remembered entries do not cross chats");
  }

  assert.equal(await send(update("End every reply with no", ruleFields)), undefined, "unaddressed text cannot save a memory");
  for (const fields of [
    { has_protected_content: true },
    { forward_origin: { type: "hidden_user", date: 1, sender_user_name: "Пример" } },
    { entities: [{ type: "blockquote", offset: 0, length: styleMemory.message.text.length }] },
  ]) assert.equal(await send(update(styleMemory.message.text, { ...ruleFields, ...fields })), undefined);
  await askForMemory(update("Бабл, запомни: у нас встреча в пятницу.", ruleFields), {
    args: { key: "meeting", kind: "fact", text: "у нас встреча в субботу." }, result: "invalid", answer: "Не удалось сохранить эту запись.",
  });
  await askForMemory(update("Бабл, запомни: наш пароль — пример.", ruleFields), {
    args: { key: "credential", kind: "fact", text: "наш пароль — пример." }, result: "invalid", answer: "Секреты не сохраняю.",
  });
  const botParent = { ...original, ...ruleFields, from: bot };
  const visionWithMemory = update(undefined, { ...ruleFields, reply_to_message: botParent, photo: previews });
  await aiReply(visionWithMemory, { quoted_message: botParent.text }, undefined, photoReply);
  assert.deepEqual(calls.at(-1).prompt.remembered, [project, signature]);
  assert.equal(calls.at(-1).input.tools, undefined, "vision can read remembered entries but cannot change them");
  await aiReply(command("/babble Проверка квоты", ruleFields), { request: "Проверка квоты" }, undefined, "Дневная квота Workers AI исчерпана. Попробуйте завтра.");
  assert.equal(await send(command("/babblesettings rules clear", ruleFields)), undefined, "controls are admin-only");
  assert.match(await currentMemory(), /signature/u);

  assert.match(await currentMemory("off"), /Память по просьбе: выключена/u);
  await askForMemory(update("Бабл, запомни: у нас новый девиз.", ruleFields), { name: null, answer: "Запись не изменена." });
  await askIn(freshTopic);
  assert.equal(calls.at(-1).prompt.remembered, undefined);
  assert.match(await currentMemory("on"), /signature/u);
  const expiredRows = await stored("/test/remembered", ruleChat.id, { expireKey: signature.key });
  const lastExpiry = expiredRows.find(({ key }) => key === signature.key).expires_at;
  await askIn(freshTopic);
  assert.deepEqual(calls.at(-1).prompt.remembered, [project], "only style preferences expire after one day");
  assert.deepEqual(calls.at(-1).prompt.expired_preferences, { count: 1, last_expired_at: lastExpiry });
  assert.doesNotMatch(JSON.stringify(calls.at(-1).input), /увы|signature/u, "an expired preference's text and key are not supplied to the model");
  assert.deepEqual(await stored("/test/remembered"), [{ ...project, expires_at: null }], "expiry removes the wording from storage, even before alarm cleanup");
  assert.match(await currentMemory(), /Истёкшие пожелания к стилю: 1/u);
  await askForMemory(update(`Бабл, ${signOff}`, ruleFields), { args: signature });
  await askForMemory(update("Бабл, забудь правило про подпись.", ruleFields), {
    name: "forget", args: { key: "signature" }, result: "removed", answer: "Больше не буду так подписываться.",
  });
  await askIn(freshTopic);
  assert.deepEqual(calls.at(-1).prompt.remembered, [project]);
  const lateMemory = update("Бабл, запомни: поздний пример.", ruleFields);
  assert.match(await currentMemory("clear"), /Нет сохранённых записей/u);
  await askForMemory(lateMemory, { args: { key: "late", kind: "fact", text: "поздний пример." }, result: "stale", answer: "Архив уже очищен." });
  await askIn(freshTopic);
  assert.equal(calls.at(-1).prompt.remembered, undefined);
  assert.equal(calls.at(-1).prompt.expired_preferences, undefined, "rules clear removes the expiry summary too");

  const alarmChat = { ...group, id: group.id - 24 };
  await send(command("/babblesettings ai", { chat: alarmChat, from: admin }));
  await askForMemory(update(`Бабл, ${signOff}`, { chat: alarmChat }), { args: signature });
  const [dueStyle] = await stored("/test/remembered", alarmChat.id, { expireKey: signature.key });
  const alarmResponse = await worker.fetch("/test/memory-alarm", {
    method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "test" }, body: JSON.stringify({ chatId: alarmChat.id }),
  });
  assert.equal(alarmResponse.status, 200);
  assert.deepEqual(await stored("/test/remembered", alarmChat.id), [], "the alarm archives a preference even if nobody asks for it");
  await askIn({ chat: alarmChat });
  assert.deepEqual(calls.at(-1).prompt.expired_preferences, { count: 1, last_expired_at: dueStyle.expires_at });

  const legacyChat = { ...group, id: group.id - 23 };
  assert.equal((await worker.fetch("/test/legacy-rules", {
    method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "test" }, body: JSON.stringify({ chatId: legacyChat.id }),
  })).status, 200);
  await send(command("/babblesettings ai", { chat: legacyChat, from: admin }));
  await askIn({ chat: legacyChat });
  assert.equal(calls.at(-1).prompt.remembered, undefined, "the old paused setting survives migration");
  await send(command("/babblesettings rules on", { chat: legacyChat, from: admin }));
  await askIn({ chat: legacyChat });
  assert.equal(calls.at(-1).prompt.remembered, undefined, "an undated legacy preference is not reactivated on upgrade");
  assert.equal(calls.at(-1).prompt.expired_preferences.count, 1);
  assert.deepEqual(await stored("/test/remembered", legacyChat.id), []);

  const tagChat = { ...group, id: group.id - 25, is_forum: true };
  const tagFields = { ...topic, chat: tagChat };
  // Telegram IDs can be larger than 32 bits. These two members have the same display name after the rename.
  const oldAlex = { ...user, id: 4_000_000_030_001, first_name: "Алекс", username: "shared_handle" };
  const alex = { ...oldAlex, first_name: "Алексей", username: "alex_new" };
  const namesake = { ...alex, id: alex.id + 1, username: "SHARED_handle" };
  const alexWithoutHandle = { ...alex, username: undefined };
  const setMember = (member, status = "member") => memberResults.set(memberKey(tagChat.id, member.id), { user: member, status });
  const activityRows = async () => (await stored("/test/activity", tagChat.id)).filter(({ user_id }) => user_id >= oldAlex.id);
  await send(command("/babblesettings ai", { ...tagFields, from: admin }));
  const legacyActivity = await worker.fetch("/test/legacy-activity", {
    method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "test" }, body: JSON.stringify({ chatId: tagChat.id, userId: oldAlex.id }),
  });
  assert.equal(legacyActivity.status, 200, await legacyActivity.text());
  assert.deepEqual(await activityRows(), [{ user_id: oldAlex.id, name: "@legacy_handle", username: null, message_count: 7 }]);
  const legacyRequest = "Бабл, позови @legacy_handle.";
  await aiReply(update(legacyRequest, tagFields), { request: legacyRequest });
  assert.equal(calls.at(-1).prompt.tag_targets, undefined, "old leaderboard labels are not verified usernames");

  const oldMessage = update("Проверяю проект.", { ...tagFields, from: oldAlex });
  const late = update("Старое сообщение пришло позже.", { ...tagFields, from: oldAlex });
  await send(oldMessage);
  await send(update("Я тоже здесь.", { ...tagFields, from: namesake }));
  assert.deepEqual(await activityRows(), [
    { user_id: alex.id, name: oldAlex.first_name, username: null, message_count: 8 },
    { user_id: namesake.id, name: namesake.first_name, username: namesake.username, message_count: 1 },
  ], "case-insensitive handle reuse clears the previous owner without merging activity");
  await send(update("Поменял ник.", { ...tagFields, from: alex }));
  await send(late);
  await send({ ...oldMessage, update_id: nextMessage++ });
  assert.deepEqual(await activityRows(), [
    { user_id: alex.id, name: alex.first_name, username: alex.username, message_count: 10 },
    { user_id: namesake.id, name: namesake.first_name, username: namesake.username, message_count: 1 },
  ], "late updates and retries do not restore stale identity");
  setMember(alex);
  setMember(namesake);

  const tagPrompt = (member) => ({ user_id: member.id, name: member.first_name, username: member.username ?? null });
  const exactTag = (member, text, label = member.first_name) => ({ type: "text_mention", offset: text.indexOf(label), length: label.length,
    user: JSON.parse(JSON.stringify(member)),
  });
  const askTag = async (request, text, proposed, { fields = tagFields, quote, targets, verified = [], entities, toolText } = {}) => {
    const before = { lookups: memberLookups.length, calls: calls.length };
    memoryInference = ({ input, prompt }) => {
      assert.deepEqual(prompt.tag_targets, targets?.map(tagPrompt));
      assert.equal(input.tools?.some(({ function: descriptor }) => descriptor.name === "reply_with_mentions") ?? false, !!targets?.length);
      return proposed ? taggedCompletion(toolText ?? text, proposed, toolText === undefined && targets?.length ? null : text) : completion(text);
    };
    try {
      const reply = await aiReply(update(request, fields), { request, ...quote }, undefined, text);
      assert.equal(reply.parse_mode, undefined);
      assert.deepEqual(reply.entities, entities);
      assert.deepEqual(memberLookups.slice(before.lookups), verified.map((id) => ({ chat_id: fields.chat.id, user_id: id })));
      assert.equal(calls.length, before.calls + 1, "tagging doesn't buy a second completion");
      return calls.at(-1).prompt;
    } finally {
      memoryInference = undefined;
    }
  };
  for (const [wire, expected] of [
    ["<|start|>assistant<|channel|>final <|constrain|>text=Чистый ответ без разметки.<|return|>", "Чистый ответ без разметки."],
    ["<|start|>assistant<|channel|>analysis<|message|>Скрытые рассуждения.<|end|><|start|>assistant<|channel|>final<|message|>Видимый ответ.<|return|>", "Видимый ответ."],
  ]) {
    memoryInference = () => completion(wire);
    try {
      await aiReply(update("Бабл, проверь формат", tagFields), { request: "Бабл, проверь формат" }, undefined, expected);
    } finally {
      memoryInference = undefined;
    }
  }
  memoryInference = ({ prompt }) => {
    assert.ok(prompt.tag_targets?.length, "the embedded mention JSON case needs a tag target");
    return completion('{"text":"👋 Алексей, привет.","mentions":[],"label":"Бабл"}');
  };
  try {
    const before = sent.length;
    assert.equal(await send(update("Бабл, позови @shared_handle.", tagFields)), undefined);
    await waitFor(() => sent.length > before);
    assert.equal(sent[before].text, "👋 Алексей, привет.", "tool-argument JSON must not be sent as the reply");
    assert.doesNotMatch(sent[before].text, /mentions|label/u);
  } finally {
    memoryInference = undefined;
  }
  memoryInference = () => completion('{"text":"Обычный ответ.","mentions":[],"label":"Бабл"}');
  try {
    const before = sent.length;
    assert.equal(await send(update("Бабл, привет", tagFields)), undefined);
    await waitFor(() => sent.length > before);
    assert.equal(sent[before].text, "Обычный ответ.", "leaked mention JSON is extracted without a tag target too");
  } finally {
    memoryInference = undefined;
  }
  const tagQuote = { quoted_message: oldMessage.message.text, quoted_author: alex.first_name };
  const hello = "  👋 Алексей, есть минутка?\n*Это текст модели.*  ";
  const quotedTag = await askTag("Бабл, позови автора цитаты.", hello, [{ user_id: alex.id, label: alex.first_name }], {
    fields: { ...tagFields, from: namesake, reply_to_message: oldMessage.message }, quote: tagQuote,
    targets: [alex], verified: [alex.id], entities: [exactTag(alex, hello)],
  });
  assert.equal(quotedTag.current_author, quotedTag.reply_to.author, "display names can collide");
  assert.equal(quotedTag.current_author_username, namesake.username);
  assert.equal(quotedTag.reply_to.author_username, alex.username, "stale inline quotes take the latest name and handle by ID");
  assert.equal(quotedTag.prior_turns.at(-1).author_id, alex.id);
  assert.deepEqual(quotedTag.addressee, { speaker: "assistant", reason: "name" });

  const callByHandle = "Бабл, позови @sHaReD_hAnDlE.";
  const handleReply = "👋 @shared_handle, подойди.";
  const handleTag = [{ user_id: namesake.id, label: "@shared_handle" }];
  const bareHandle = { type: "code", offset: 3, length: "@shared_handle".length };
  await askTag(callByHandle, handleReply, handleTag, { targets: [namesake], verified: [namesake.id], entities: [exactTag(namesake, handleReply, "@shared_handle")] });
  await askTag(callByHandle, handleReply, handleTag, {
    toolText: "@shared_handle, это не видимый ответ.", targets: [namesake], verified: [namesake.id],
    entities: [exactTag(namesake, handleReply, "@shared_handle")],
  });
  await askTag(callByHandle, handleReply, undefined, { targets: [namesake], entities: [bareHandle] });
  await askTag(callByHandle, handleReply, [{ user_id: 9_999_999, label: "@shared_handle" }, { user_id: alex.id, label: "@shared_handle" }], {
    fields: { ...tagFields, reply_to_message: oldMessage.message }, quote: tagQuote, targets: [namesake, alex], entities: [bareHandle],
  });
  setMember({ ...namesake, username: "server_side_rename" });
  await askTag(callByHandle, handleReply, handleTag, { targets: [namesake], verified: [namesake.id], entities: [bareHandle] });
  await askTag(callByHandle, hello, [{ user_id: namesake.id, label: namesake.first_name }], { targets: [namesake], verified: [namesake.id] });
  setMember(namesake, "left");
  await askTag(callByHandle, handleReply, handleTag, { targets: [namesake], verified: [namesake.id], entities: [bareHandle] });
  const anotherChat = { ...tagChat, id: tagChat.id - 1 };
  await send(command("/babblesettings ai", { chat: anotherChat, from: admin }));
  await askTag(callByHandle, handleReply, handleTag, { fields: { ...tagFields, chat: anotherChat }, entities: [bareHandle] });

  await send(update("Теперь без username.", { ...tagFields, from: alexWithoutHandle }));
  assert.equal((await activityRows())[0].username, null);
  const tagByName = "Бабл, позови Алексей.";
  const tagEntityFields = { ...tagFields, entities: [exactTag(alexWithoutHandle, tagByName)] };
  setMember(alexWithoutHandle);
  await askTag(tagByName, hello, [{ user_id: alex.id, label: alex.first_name }], {
    fields: tagEntityFields, targets: [alexWithoutHandle], verified: [alex.id], entities: [exactTag(alexWithoutHandle, hello)],
  });
  memberResults.set(memberKey(tagChat.id, alex.id), null);
  await askTag(tagByName, hello, [{ user_id: alex.id, label: alex.first_name }], {
    fields: tagEntityFields, targets: [alexWithoutHandle], verified: [alex.id],
  });

  assert.deepEqual(mockErrors, []);
  console.log("AI replies, stable member IDs and tags, automatic media, GitHub reads, and model-managed memory passed.");
} finally {
  releaseFirst();
  releaseDownload?.();
  await worker?.stop();
  await new Promise((resolve) => mock.close(resolve));
}
