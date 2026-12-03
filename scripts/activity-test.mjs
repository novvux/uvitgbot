// Run against wrangler dev and the local mock Bot API.
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";

const URL = `${process.env.WORKER_URL ?? "http://localhost:8787"}/webhook`;
const MOCK = `${process.env.MOCK_API_ROOT ?? "http://localhost:8081"}/botFAKE`;
const SECRET = process.env.WEBHOOK_SECRET ?? "local-test-secret";
const group = { id: -randomInt(1_000_000_000, 9_000_000_000), type: "supergroup", title: "Test" };
const otherGroup = { ...group, id: group.id - 1, title: "Other group" };
const alice = { id: 111, is_bot: false, first_name: "Alice" };
const bob = { id: 222, is_bot: false, first_name: "Bob" };
const today = Math.floor(Date.now() / 1000);
const day = 86400;
let sequence = 1;
let callCount = 0;

function privateChat(user) {
  return { id: user.id, type: "private", first_name: user.first_name };
}

function update(fields = {}, kind = "message") {
  const id = sequence++;
  return {
    update_id: id,
    [kind]: { message_id: id, date: today, chat: group, from: alice, text: "Hello", ...fields },
  };
}

function command(text, fields = {}) {
  const length = text.split(/\s/u, 1)[0].length;
  return update({ text, entities: [{ type: "bot_command", offset: 0, length }], ...fields });
}

async function send(body, secret = SECRET, status = 200) {
  const res = await fetch(URL, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": secret },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  assert.equal(res.status, status, text);
  return status === 200 && text ? JSON.parse(text) : undefined;
}

async function takeCalls() {
  const res = await fetch(`${MOCK}/getTestCalls`);
  const { result } = await res.json();
  const calls = result.slice(callCount);
  callCount = result.length;
  return calls;
}

async function top(chat = group, name = "/top", from = alice, fields = {}) {
  assert.equal(await send(command(name, { chat, from, ...fields })), undefined);
  const calls = await takeCalls();
  assert.equal(calls.length, 1, "send to exactly one chat");
  const [reply] = calls;
  assert.equal(reply.method, "sendMessage");
  const isPrivate = chat.type === "private" || name.endsWith(" private");
  assert.equal(reply.chat_id, isPrivate ? from.id : chat.id);
  return reply;
}

function buttonData(panel, label) {
  const buttons = panel.reply_markup.inline_keyboard.flat();
  assert.ok(buttons.every((button) => Buffer.byteLength(button.callback_data) <= 64));
  const button = buttons.find((item) => item.text === label);
  assert.ok(button, `missing ${label}`);
  return button.callback_data;
}

function callback(panel, data, user = alice, chat = group) {
  const id = sequence++;
  return {
    update_id: id,
    callback_query: {
      id: String(id), from: user, chat_instance: "test", data,
      message: { message_id: 999, date: today, chat, from: { id: 1, is_bot: true, first_name: "TestBot" }, text: panel.text },
    },
  };
}

async function click(panel, label, chat = group, expired = false) {
  const update = callback(panel, buttonData(panel, label), alice, chat);
  if (expired) update.callback_query.id = `expired-${update.callback_query.id}`;
  assert.equal(await send(update), undefined);
  const calls = await takeCalls();
  assert.deepEqual(calls.map(({ method }) => method).sort(), ["answerCallbackQuery", "editMessageText"]);
  const reply = calls.find(({ method }) => method === "editMessageText");
  assert.equal(reply.chat_id, chat.id);
  assert.equal(reply.message_id, 999);
  return reply;
}

await takeCalls(); // Ignore API calls from other test suites.
assert.match((await top()).text, /No matching users\.$/u);
const retried = update();
const late = update({ date: today - 8 * day, from: { ...alice, first_name: "Old Alice" } });
assert.equal(await send(update({ from: bob }), "wrong-secret", 403), undefined);
const messages = [
  retried,
  { ...retried, update_id: sequence++ },
  update({ from: bob, text: undefined, photo: [{ file_id: "a", file_unique_id: "a", width: 1, height: 1 }] }),
  command("/other_command", { from: bob, date: today - 4 * day }),
  update(),
  update({ from: { id: 333, is_bot: true, first_name: "Bot" } }),
  update({ sender_chat: group }),
  update({ from: bob }, "edited_message"),
  update({ from: bob, chat: privateChat(bob) }),
  update({ from: bob, chat: otherGroup }),
  ...Array.from({ length: 10 }, (_, i) => update({
    date: i === 0 ? today - 31 * day : today,
    from: { id: 400 + i, is_bot: false, first_name: `User${i}`, username: `User${i}` },
  })),
];
for (const reply of await Promise.all(messages.map((message) => send(message)))) assert.equal(reply, undefined);
assert.equal(await send(late), undefined);
assert.equal(await send(command("/top@another_bot")), undefined);
assert.equal(await send(command("/top", { sender_chat: group })), undefined);
assert.deepEqual(await takeCalls(), []);

const expected = [
  "Activity · Test", "All time · Most messages · Min 1 · Everyone", "Page 1", "", "1. Alice — 3 messages", "2. Bob — 2 messages",
  ...Array.from({ length: 8 }, (_, i) => `${i + 3}. User${i} — 1 message`),
].join("\n");
const first = await top(group, "/top@test_bot");
assert.equal(first.text, expected);
assert.equal(first.disable_notification, true);
assert.doesNotMatch(first.text, /@/u, "listed usernames must not turn into mentions");
const topic = await top({ ...group, is_forum: true }, "/top", alice, { is_topic_message: true, message_thread_id: 91 });
assert.equal(topic.message_thread_id, 91);
assert.equal(topic.text, expected);
assert.equal((await top()).text, expected, "/top must not alter the ranking");
const next = await click(first, "Next ›");
assert.match(next.text, /Page 2\n\n11\. User8 — 1 message\n12\. User9 — 1 message$/u);
assert.equal((await click(next, "‹ Back")).text, expected);

const least = await click(first, "Sort: Most messages ↻");
assert.match(least.text, /\n1\. User0 — 1 message/u);
const latest = await click(least, "Sort: Fewest messages ↻");
assert.match(latest.text, /\n1\. User9 — 1 message/u);
const alphabetical = await click(latest, "Sort: Recent activity ↻");
assert.match(alphabetical.text, /\n\n1\. Alice — 3 messages\n2\. Bob — 2 messages\n3\. User0/u);
assert.match((await click(alphabetical, "Sort: Name A–Z ↻")).text, /\n1\. User9 — 1 message/u);
assert.match((await click(first, "Min: 1 ↻")).text, /Min 5[\s\S]*No matching users\.$/u);
assert.match((await click(first, "Only me")).text, /Requester only\nPage 1\n\n1\. Alice — 3 messages$/u);
const daily = await click(first, "Today");
assert.match(daily.text, /Today \(UTC\)[\s\S]*\n1\. Alice — 2 messages\n2\. Bob — 1 message/u);
const lateClick = await click(first, "Today", group, true);
assert.equal(lateClick.text, daily.text, "a rejected acknowledgement must not prevent the filter edit");
const weekly = await click(first, "7 days");
assert.match(weekly.text, /Last 7 UTC days[\s\S]*\n1\. Alice — 2 messages\n2\. Bob — 2 messages/u);
assert.doesNotMatch(weekly.text, /User0/u);
const monthly = await click(first, "30 days");
assert.match(monthly.text, /Last 30 UTC days[\s\S]*\n1\. Alice — 3 messages\n2\. Bob — 2 messages/u);
assert.doesNotMatch(monthly.text, /User0/u);
assert.match((await top(otherGroup)).text, /Other group[\s\S]*1\. Bob — 1 message$/u);

const dm = await top(group, "/top@test_bot private");
assert.equal(dm.text, expected);
assert.equal(dm.protect_content, true);
assert.match((await click(dm, "Only me", privateChat(alice))).text, /Only you\nPage 1\n\n1\. Alice — 3 messages$/u);

const validButton = buttonData(first, "Today");
const forgedScope = validButton.replace(/^(top:)[^:]+/u, (_, prefix) => `${prefix}${(-otherGroup.id).toString(36)}`);
const invalidCallbacks = [
  callback(first, validButton, bob),
  callback(first, validButton, alice, otherGroup),
  callback(first, validButton, alice, privateChat(alice)),
  callback(dm, buttonData(dm, "Today")),
  callback(first, forgedScope),
];
for (const invalid of invalidCallbacks) {
  assert.equal(await send(invalid), undefined);
  assert.deepEqual((await takeCalls()).map(({ method }) => method), ["answerCallbackQuery"], "only the requester in the matching chat can edit the leaderboard");
}
const blockedDM = { ...bob, id: 44499 };
assert.equal((await top(group, "/top", blockedDM)).text, expected, "group display needs no active DM");
await top(group, "/top private", blockedDM); // Mock Telegram refuses the DM; the group receives nothing.
assert.match((await top(group, "/top private please")).text, /^Use \/top /u, "an invalid private command must not publish the leaderboard");
assert.match((await top(privateChat(alice))).text, /Run \/top in a group/u);
assert.match((await send(command("/start", { chat: privateChat(alice) })))?.text, /Run \/top in a group/u);

console.log("Activity leaderboard webhook tests passed.");
