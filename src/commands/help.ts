import type { Command } from "./types";

export const helpCommand: Command = {
  name: "help",
  description: "List available commands",
  adminOnly: false,

  handler: async (ctx, _env, registry) => {
    const list = (adminOnly: boolean) => registry.filter((cmd) => cmd.adminOnly === adminOnly)
      .map(({ name, description }) => `/${name} — ${description}`);
    const lines = ["🤖 Commands", "", ...list(false)];
    if (ctx.chat?.type === "group" || ctx.chat?.type === "supergroup") {
      lines.push("", "Group admins only:", ...list(true));
    }
    await ctx.reply(lines.join("\n"));
  },
};
