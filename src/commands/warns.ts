import type { Command } from "./types";
import { resolveTarget } from "../utils/target";
import { mention, escapeHtml } from "../utils/user";
import { getWarns } from "../storage/warns";

export const warnsCommand: Command = {
  name: "warns",
  description: "Show a member's warning history by replying to them",
  adminOnly: true,

  handler: async (ctx, env) => {
    if (!ctx.chat || ctx.chat.type === "private") return;

    const target = resolveTarget(ctx, ctx.match);
    if (!target) {
      await ctx.reply("Reply with /warns, or use /warns <user ID>.");
      return;
    }

    const warns = await getWarns(env, ctx.chat.id, target.id);
    if (warns.length === 0) {
      await ctx.reply(`${mention(target)} has no warnings.`, { parse_mode: "HTML" });
      return;
    }

    const list = warns
      .map((reason, i) => `${i + 1}. ${escapeHtml(reason)}`)
      .join("\n");
    await ctx.reply(
      `⚠️ ${mention(target)} has ${warns.length} warning(s):\n${list}`,
      { parse_mode: "HTML" },
    );
  },
};
