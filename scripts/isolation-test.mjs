import assert from "node:assert/strict";
import { eightBallCommand } from "../src/commands/eightball.ts";
import { flipCommand } from "../src/commands/flip.ts";
import { pickCommand } from "../src/commands/pick.ts";
import { rollCommand } from "../src/commands/roll.ts";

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

console.log("Fun command tests passed.");
