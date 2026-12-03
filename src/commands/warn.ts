import type { Command } from "./types";
import { resolveTarget, splitArgs } from "../utils/target";
import { escapeHtml, mention } from "../utils/user";
import { addWarn, resetWarns } from "../storage/warns";
import { formatDuration } from "../utils/duration";

/** Warns before automatic mute kicks in. */
const AUTO_MUTE_THRESHOLD = 3;
const AUTO_MUTE_SECONDS = 3600; // 1h

export const warnCommand: Command = {
  name: "warn",
  description: "Warn a member by replying; 3 warnings trigger a 1-hour mute",
  adminOnly: true,

  handler: async (ctx, env) => {
    if (!ctx.chat || ctx.chat.type === "private" || !ctx.msg) return;

    const replied = Boolean(ctx.msg.reply_to_message);
    // When replying, the whole argument is the reason;
    // otherwise the first token is the target and the rest is the reason.
    const reason = (replied ? ctx.match.trim() : splitArgs(ctx.match)[1]) || "no reason given";

    const target = resolveTarget(ctx, ctx.match);
    if (!target) {
      await ctx.reply(
        "Reply with /warn <reason>, or use /warn <user ID> <reason>.",
      );
      return;
    }

    try {
      const member = await ctx.api.getChatMember(ctx.chat.id, target.id);
      if (member.status === "creator" || member.status === "administrator") {
        await ctx.reply("I can't warn an admin.");
        return;
      }
    } catch {
      // Not a member anymore — still record the warning.
    }

    const warns = await addWarn(env, ctx.chat.id, target.id, reason);

    if (warns.length >= AUTO_MUTE_THRESHOLD) {
      try {
        await ctx.restrictChatMember(target.id, {
          can_send_messages: false,
          can_send_audios: false,
          can_send_documents: false,
          can_send_photos: false,
          can_send_videos: false,
          can_send_video_notes: false,
          can_send_voice_notes: false,
          can_send_polls: false,
          can_send_other_messages: false,
          can_add_web_page_previews: false,
        }, { until_date: Math.floor(Date.now() / 1000) + AUTO_MUTE_SECONDS });
        await resetWarns(env, ctx.chat.id, target.id);
        await ctx.reply(
          `⚠️ ${mention(target)} warned (${escapeHtml(reason)}). Reached ${AUTO_MUTE_THRESHOLD} ` +
            `warnings — muted for ${formatDuration(AUTO_MUTE_SECONDS)}, warns reset.`,
          { parse_mode: "HTML" },
        );
        return;
      } catch (err) {
        console.error("auto-mute failed:", err);
        // Fall through to the plain warning reply below.
      }
    }

    await ctx.reply(
      `⚠️ ${mention(target)} warned (${escapeHtml(reason)}). ` +
        `That's ${warns.length}/${AUTO_MUTE_THRESHOLD}.`,
      { parse_mode: "HTML" },
    );
  },
};
