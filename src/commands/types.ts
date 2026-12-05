import type { Context } from "grammy";
import type { Env } from "../types";

/**
 * Bot context with grammY's `match` narrowed to a string — every `bot.command`
 * handler receives the command arguments here.
 */
export interface BotContext extends Context {
  match: string;
  defer(task: Promise<void>): void;
}

/**
 * A command is a self-contained module. To add a new command:
 *   1. create `src/commands/<name>.ts` exporting a `Command`
 *   2. add it to the list in `src/commands/index.ts`
 * /help, the dispatcher, and menu publishing share the registry.
 */
export interface Command {
  /** Command word without the leading slash, e.g. "roll". */
  name: string;
  /** One-line description shown in the Telegram menu and by /help. */
  description: string;
  /** When true, only chat administrators can invoke the command. */
  adminOnly: boolean;
  /**
   * @param ctx       grammY context (ctx.msg, ctx.chat, ctx.reply, full Bot API…)
   * @param env       Worker bindings/secrets (KV, tokens)
   * @param registry  every registered command — used by /help
   */
  handler(ctx: BotContext, env: Env, registry: Command[]): Promise<void>;
}
