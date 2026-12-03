import type { Command } from "./types";

export const pickCommand: Command = {
  name: "pick",
  description: "Pick one option at random, e.g. /pick pizza | tacos | sushi",
  adminOnly: false,

  handler: async (ctx) => {
    const choices = ctx.match.split("|").map((choice) => choice.replace(/\s+/g, " ").trim());
    if (choices.length < 2 || choices.length > 10 || choices.some((choice) => !choice || choice.length > 80)) {
      await ctx.reply("Give me 2–10 options, up to 80 characters each, separated by |.\nExample: /pick pizza | tacos | sushi");
      return;
    }

    await ctx.reply(`👉 I pick: ${choices[Math.floor(Math.random() * choices.length)]}`);
  },
};
