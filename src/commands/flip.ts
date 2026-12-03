import type { Command } from "./types";

export const flipCommand: Command = {
  name: "flip",
  description: "Flip a coin",
  adminOnly: false,

  handler: async (ctx) => {
    await ctx.reply(Math.random() < 0.5 ? "🪙 Heads!" : "🪙 Tails!");
  },
};
