import type { Command } from "./types";

/** Limits that keep a dice roll cheap and Telegram-safe. */
const MAX_DICE = 20;
const MAX_SIDES = 1000;
const MAX_MODIFIER = 10_000;

export const rollCommand: Command = {
  name: "roll",
  description: "Roll dice, e.g. /roll 2d6+3 (default: 1d6)",
  adminOnly: false,

  handler: async (ctx) => {
    const input = ctx.match.trim() || "1d6";
    const match = input.match(/^(\d*)d(\d+)(?:\s*([+-])\s*(\d+))?$/i);

    if (!match) {
      await ctx.reply(
        "Usage: /roll 2d6 — also /roll 1d20+5, /roll d100-2 (default: 1d6).",
      );
      return;
    }

    const count = match[1] ? Number(match[1]) : 1;
    const sides = Number(match[2]);
    const modifier = match[3] ? Number(match[3] + match[4]) : 0;

    if (count < 1 || count > MAX_DICE || sides < 2 || sides > MAX_SIDES || Math.abs(modifier) > MAX_MODIFIER) {
      await ctx.reply("Roll limit: 1–20 dice, 2–1,000 sides, and a modifier between −10,000 and +10,000.");
      return;
    }

    const rolls = Array.from(
      { length: count },
      () => Math.floor(Math.random() * sides) + 1,
    );
    const total = rolls.reduce((a, b) => a + b, 0) + modifier;

    const sign = modifier < 0 ? "-" : "+";
    const notation = `${count}d${sides}${modifier ? `${sign}${Math.abs(modifier)}` : ""}`;
    const detail =
      count > 1 || modifier ? `\nRolls: [${rolls.join(", ")}]${modifier ? ` ${sign} ${Math.abs(modifier)}` : ""}` : "";
    await ctx.reply(`🎲 ${notation} → ${total}${detail}`);
  },
};
