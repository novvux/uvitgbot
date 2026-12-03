import assert from "node:assert/strict";
import { eightBallCommand } from "../src/commands/eightball.ts";
import { flipCommand } from "../src/commands/flip.ts";
import { pickCommand } from "../src/commands/pick.ts";
import { rollCommand } from "../src/commands/roll.ts";
import {
  BABBLE_RECENT_REPLIES, BABBLE_WARMUP, BABBLE_WORD_LIMIT, chooseBabble, emptyBabbleModel,
  learnedBabble, starterBabble, trainBabble, trainingWords,
} from "../src/babble.ts";

async function replyFor(command, match = "") {
  const replies = [];
  await command.handler({ match, reply: async (text) => replies.push(text) });
  assert.equal(replies.length, 1);
  return replies[0];
}

assert.match(await replyFor(rollCommand), /^🎲 1d6 → [1-6]$/u);
const roll = /^🎲 2d6-3 → (-?\d+)\nRolls: \[([1-6]), ([1-6])\] - 3$/u.exec(
  await replyFor(rollCommand, " 2D6 - 3 "),
);
assert.ok(roll);
assert.equal(Number(roll[1]), Number(roll[2]) + Number(roll[3]) - 3);
assert.match(await replyFor(rollCommand, "banana"), /^Usage:/);
for (const input of ["0d6", "21d6", "d1001", "1d1", "d6+10001"]) {
  assert.match(await replyFor(rollCommand, input), /^Roll limit:/);
}

assert.match(await replyFor(flipCommand), /^🪙 (Heads|Tails)!$/u);
assert.match(await replyFor(eightBallCommand, "   "), /Example: \/8ball/);
assert.match(await replyFor(eightBallCommand, "Should I roll again?"), /^🎱 /u);
assert.match(await replyFor(pickCommand, "pizza | fish   tacos"), /^👉 I pick: (pizza|fish tacos)$/u);
for (const input of ["one", "one||two", `one|${"a".repeat(81)}`, Array(11).fill("one").join("|")]) {
  assert.match(await replyFor(pickCommand, input), /Example: \/pick/);
}

for (let i = 0; i < 100; i++) {
  const sentence = starterBabble(() => i / 100);
  assert.match(sentence, /^[А-ЯЁ][а-яё ,]+[.!?]$/u);
  assert.ok(sentence.split(" ").length <= BABBLE_WORD_LIMIT);
  const answer = starterBabble(() => i / 100, "Почему расстроился чайник?");
  assert.match(answer, /^Потому что [а-яё ,]+\.$/u);
  assert.ok(answer.split(" ").length <= BABBLE_WORD_LIMIT);
}
const recent = [];
for (let i = 0; i < 2 * BABBLE_RECENT_REPLIES; i++) {
  // A constant draw forces the generator to find a fresh combination without relying on luck.
  const { memory } = chooseBabble(recent, undefined, () => 0);
  assert.ok(!recent.some((entry) => entry.fingerprint === memory.fingerprint));
  const lastThree = recent.slice(-3);
  assert.ok(!lastThree.some((entry) => entry.shape === memory.shape));
  for (const [part, index] of Object.entries(memory.parts)) {
    assert.ok(!lastThree.some((entry) => entry.parts?.[part] === index), `reused recent ${part}`);
  }
  recent.push(memory);
  if (recent.length > BABBLE_RECENT_REPLIES) recent.shift();
}
const cleanWords = ["кажется,", "кот", "всё", "перепроверил"];
assert.deepEqual(trainingWords("Кажется, КОТ всё перепроверил!"), cleanWords);
for (const text of [
  "Очень коротко", "Это ссылка на https://example.org", "Привет, @user, как дела?",
  "Тут оказалось ровно 123 ответа", "Здесь есть\nперенос строки", "Вторая фраза. Ещё одна!",
  "Проверка для example.рф сегодня", "/неизвестная команда для бота", "слово ".repeat(BABBLE_WORD_LIMIT + 1),
]) assert.equal(trainingWords(text), undefined, text);

const model = emptyBabbleModel();
for (let i = 1; i < BABBLE_WARMUP; i++) trainBabble(model, cleanWords);
assert.equal(learnedBabble(model), undefined, "wait for enough examples");
trainBabble(model, cleanWords);
assert.equal(learnedBabble(model, () => 0), "Кажется, кот всё перепроверил.");
trainBabble(model, ["кажется,", "кот", "уже", "ушёл"]);
assert.equal(learnedBabble(model, () => 0), "Кажется, кот всё перепроверил.");
assert.equal(learnedBabble(model, () => 0.999), "Кажется, кот уже ушёл.");
const learnedReply = chooseBabble([], model, () => 0);
assert.equal(learnedReply.text, "Кажется, кот всё перепроверил.");
const freshReply = chooseBabble([learnedReply.memory], model, () => 0);
assert.notEqual(freshReply.text, learnedReply.text);
assert.notEqual(freshReply.memory.shape, undefined, "a repeated learned reply falls back to nonsense");

const topics = emptyBabbleModel();
for (let i = 0; i < BABBLE_WARMUP - 1; i++) trainBabble(topics, ["тихий", "вагон", "сегодня", "дрожит"]);
trainBabble(topics, ["плотник", "сегодня", "зажёг", "маяк"]);
assert.equal(learnedBabble(topics, () => 0), "Тихий вагон сегодня дрожит.");
const topicalReply = chooseBabble([], topics, () => 0, "Где видели маяк?");
assert.equal(topicalReply.text, "Плотник сегодня зажёг маяк.", "steer to a rare keyword late in the sentence");
assert.equal(learnedBabble(topics, () => 0, "Кто зажег?"), topicalReply.text, "match ё and е");
assert.match(chooseBabble([], topics, () => 0, "Где гироскоп?").text, /^Там, где /u, "unfamiliar topics get nonsense");
assert.match(chooseBabble([topicalReply.memory], topics, () => 0, "Где маяк?").text, /^Там, где /u, "don't repeat a recent topical reply");
assert.notEqual(chooseBabble([], topics, () => 0, "Плотник  сегодня зажёг маяк?").text, topicalReply.text, "don't echo the question");

const loops = emptyBabbleModel();
for (let i = 0; i < BABBLE_WARMUP; i++) trainBabble(loops, ["кот", "кот", "кот", "кот"]);
assert.equal(learnedBabble(loops, () => 0), undefined, "don't return truncated loops");

console.log("Fun command and babble model tests passed.");
