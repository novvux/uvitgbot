import type { Command } from "./types";

const answers = [
  "Absolutely.",
  "The signs point to yes.",
  "Yes, but act surprised.",
  "Ask again after snacks.",
  "Even the crystal ball needs a minute.",
  "The universe left you on read.",
  "My sources say no.",
  "Not in this timeline.",
  "No, but I admire the optimism.",
];

export const eightBallCommand: Command = {
  name: "8ball",
  description: "Ask the magic 8-ball a yes/no question",
  adminOnly: false,

  handler: async (ctx) => {
    if (!ctx.match.trim()) {
      await ctx.reply("Ask me a yes/no question. Example: /8ball Will I finish my backlog?");
      return;
    }

    await ctx.reply(`🎱 ${answers[Math.floor(Math.random() * answers.length)]}`);
  },
};
