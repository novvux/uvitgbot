import { Bot } from "grammy";
import type { Command, BotContext } from "./types";
import type { Env } from "../types";
import { requireAdmin } from "../middleware";
import { helpCommand } from "./help";
import { warnCommand } from "./warn";
import { warnsCommand } from "./warns";
import { rollCommand } from "./roll";
import { flipCommand } from "./flip";
import { eightBallCommand } from "./eightball";
import { pickCommand } from "./pick";
import { startCommand, topCommand } from "./top";
import { babbleCommand } from "../babble/command";
import { babbleSettingsCommand } from "../babble/settings";

/**
 * Every command the bot serves. To add a new one:
 *   1. create `src/commands/<name>.ts` exporting a `Command`
 *   2. import it here and append it to this array
 */
export const commands: Command[] = [
  helpCommand,
  topCommand,
  rollCommand,
  flipCommand,
  eightBallCommand,
  pickCommand,
  babbleCommand,
  startCommand,
  warnCommand,
  warnsCommand,
  babbleSettingsCommand,
];

const commandIndex = new Map(commands.map((cmd) => [cmd.name, cmd]));
export { commandIndex };

/** Wire all commands (and error handling) onto a bot instance. */
export function registerCommands(bot: Bot<BotContext>, env: Env): void {
  bot.catch((err) => {
    console.error("unhandled handler error:", err.error);
  });

  for (const cmd of commands) {
    // grammY's bot.command() matches /name and /name@OurBot in groups alike.
    bot.command(
      cmd.name,
      ...(cmd.adminOnly ? [requireAdmin] : []),
      async (ctx) => cmd.handler(ctx, env, commands),
    );
  }
}
