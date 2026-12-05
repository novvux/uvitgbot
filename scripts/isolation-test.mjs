import assert from "node:assert/strict";
import { eightBallCommand } from "../src/commands/eightball.ts";
import { flipCommand } from "../src/commands/flip.ts";
import { pickCommand } from "../src/commands/pick.ts";
import { rollCommand } from "../src/commands/roll.ts";
import {
  BABBLE_TEXT_LIMIT, BABBLE_WARMUP, BABBLE_WORD_LIMIT, MAX_CONTEXTS, MAX_TRAINING_FINGERPRINTS,
  MAX_TRANSITIONS, emptyBabbleModel, fingerprint, learnedBabble, trainBabble, trainingWords,
} from "../src/babble/markov.ts";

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

const cleanWords = ["кажется,", "кот", "всё", "перепроверил"];
assert.deepEqual(trainingWords("Кажется, КОТ всё перепроверил!"), cleanWords);
assert.deepEqual(trainingWords("Кот!"), ["кот"]);
for (const text of [
  "", "Это ссылка на https://example.org", "Привет, @user, как дела?",
  "Тут оказалось ровно 123 ответа", "Здесь есть\nперенос строки", "Вторая фраза. Ещё одна!",
  "Проверка для example.рф сегодня", "/неизвестная команда для бота", "слово ".repeat(BABBLE_WORD_LIMIT + 1),
  `${"а".repeat(24)} `.repeat(Math.ceil(BABBLE_TEXT_LIMIT / 25) + 1),
]) assert.equal(trainingWords(text), undefined, text);

const letters = "абвгдежзийклмнопрстуфхцчшщъыьэюя";
const suffix = (i) => letters[(i >> 10) & 31] + letters[(i >> 5) & 31] + letters[i & 31];
const longLine = Array.from({ length: BABBLE_WORD_LIMIT }, (_, i) => `слово${suffix(i)}`).join(" ");
assert.ok(longLine.length > 220 && longLine.length <= BABBLE_TEXT_LIMIT);
assert.equal(trainingWords(longLine).length, BABBLE_WORD_LIMIT);
const longModel = emptyBabbleModel();
for (let i = 0; i < BABBLE_WARMUP; i++) trainBabble(longModel, trainingWords(longLine));
assert.equal(learnedBabble(longModel, () => 0).split(" ").length, BABBLE_WORD_LIMIT);

const model = emptyBabbleModel();
for (let i = 1; i < BABBLE_WARMUP; i++) trainBabble(model, cleanWords);
assert.equal(learnedBabble(model), undefined, "wait for enough examples");
trainBabble(model, cleanWords);
assert.equal(learnedBabble(model, () => 0), "Кажется, кот всё перепроверил.");
trainBabble(model, ["кажется,", "кот", "уже", "ушёл"]);
assert.equal(learnedBabble(model, () => 0.999), undefined, "a recorded copy is penalized even on a branching path");
assert.equal(learnedBabble(model, () => 0, "", () => false), undefined, "no fallback generator");

const remix = emptyBabbleModel();
const lines = [["старый", "кот", "тихо", "считает", "звёзды"], ["новый", "пёс", "тихо", "считает", "облака"]];
for (let i = 0; i < BABBLE_WARMUP; i++) trainBabble(remix, lines[i % lines.length]);
let remixDraws = 0;
const novel = learnedBabble(remix, () => remixDraws++ === 10 ? 0.999 : 0);
assert.equal(novel, "Старый кот тихо считает облака.", "try another draw before allowing a whole-message copy");

const topics = emptyBabbleModel();
for (let i = 0; i < BABBLE_WARMUP - 1; i++) trainBabble(topics, ["тихий", "вагон", "сегодня", "дрожит"]);
trainBabble(topics, ["плотник", "сегодня", "зажёг", "маяк"]);
const topicalReply = "Плотник сегодня зажёг маяк.";
assert.equal(learnedBabble(topics, () => 0, "Где видели маяк?"), topicalReply, "find a keyword late in the sentence");
assert.equal(learnedBabble(topics, () => 0, "Кто зажег?"), topicalReply, "match ё and е");
assert.equal(learnedBabble(topics, () => 0, "Где гироскоп?"), "Тихий вагон сегодня дрожит.", "unknown topics stay in the same chain");
assert.equal(learnedBabble(topics, () => 0, "Где маяк?", (text) => fingerprint(text) !== fingerprint(topicalReply)),
  "Тихий вагон сегодня дрожит.", "don't repeat a recent topical reply");

const edgeCount = (m) => Array.from(m.transitions.values()).reduce((sum, choices) => sum + choices.size, 0);
const legacy = { examples: topics.examples, transitions: topics.transitions };
assert.equal(learnedBabble(legacy, () => 0.5, "Где маяк?"), undefined, "penalize unbranched old lines");
trainBabble(legacy, trainingWords("Плотник, сегодня зажёг маяк!"));
trainBabble(legacy, trainingWords("ПЛОТНИК сегодня зажёг маяк?"));
assert.equal(legacy.trainingFingerprints.size, 1, "fingerprints ignore case and punctuation");
assert.equal(legacy.transitionCount, edgeCount(legacy), "old models acquire an accurate edge count");

const capped = emptyBabbleModel();
trainBabble(capped, ["самое", "старое"]);
const [oldest] = capped.trainingFingerprints;
for (let i = 0; i < MAX_TRAINING_FINGERPRINTS + 1; i++) trainBabble(capped, ["строка", suffix(i)]);
assert.equal(capped.trainingFingerprints.size, MAX_TRAINING_FINGERPRINTS);
assert.ok(!capped.trainingFingerprints.has(oldest), "evict the oldest fingerprint when full");
assert.equal(capped.transitions.size, MAX_CONTEXTS);
assert.equal(capped.transitionCount, edgeCount(capped));

const branched = emptyBabbleModel();
for (let i = 0; i < 32; i++) {
  for (let j = 0; j < 32; j++) {
    for (let k = 0; k < 16; k++) trainBabble(branched, [`основа${suffix(i)}`, `узел${suffix(j)}`, `ветка${suffix(k)}`]);
  }
}
assert.ok(branched.transitions.size < MAX_CONTEXTS);
assert.ok(branched.transitionCount <= MAX_TRANSITIONS && branched.transitionCount > MAX_TRANSITIONS - 32);
assert.equal(branched.transitionCount, edgeCount(branched));

const loops = emptyBabbleModel();
for (let i = 0; i < BABBLE_WARMUP; i++) trainBabble(loops, ["кот", "кот", "кот", "кот"]);
assert.equal(learnedBabble(loops, () => 0), undefined, "don't return truncated loops");

console.log("Fun command and Markov model tests passed.");
