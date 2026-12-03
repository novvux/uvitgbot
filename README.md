# uvitgbot

Telegram group bot for fun commands, activity rankings, and warnings, running on [Cloudflare Workers](https://workers.cloudflare.com) with [grammY](https://grammy.dev).

## Commands

| Command | Who | What |
|---|---|---|
| `/help` | everyone | auto-generated command list |
| `/top` / `/top private` | everyone | show the group's activity leaderboard here or send it by DM |
| `/start` | everyone | open a private chat with the bot for `/top private` |
| `/roll 2d6+3` | everyone | roll dice and show the breakdown; plain `/roll` rolls 1d6 |
| `/flip` | everyone | flip a coin |
| `/8ball Will I win?` | everyone | ask the magic 8-ball a yes/no question |
| `/pick pizza \| tacos \| sushi` | everyone | pick one option at random |
| `/babble [question]` | everyone | generate a short Russian line or a playful reply to a question |
| `/warn <reason>` | group admins | reply to warn a member; 3 warnings trigger a 1-hour mute |
| `/warns` | group admins | reply to see a member's warnings |
| `/babblelearn on` / `/babblelearn off` | group admins | enable learning, or stop learning and delete the group's model |

Use Telegram's built-in controls to ban, remove, restrict, or delete messages.
For the warning workflow, grant the bot permission to restrict members in
supergroups. Deleting unauthorized warning commands also requires delete permission.

### Message counts

Run `/top` in a group to show the leaderboard directly in that chat (or topic).
The bot sends it silently and does not tag anyone. Everyone in the chat can see
it, but only the requester can use its buttons.

Use `/top private` to get the same leaderboard by DM instead. Tap **Start** in
the bot's private chat once before using this option. If Telegram won't let the
bot DM you, it won't post the private ranking in the group.

Both views have buttons to:

- Sort by most or fewest messages, most recent activity, or name in either order.
- Filter to today, the last 7 or 30 UTC days (including today), or all time.
- Set a minimum of 1, 5, 20, or 100 messages, or show only your own count.
- Browse 10 users per page and refresh the results in place.

The buttons expire after about 30 minutes; run `/top` again for a fresh view.
If a button spins without changing the ranking, check that Telegram is delivering
`callback_query` updates (see [Setup](#setup)).
All-time counts are preserved. Date filters only include messages counted after
the daily breakdown was deployed; Telegram doesn't send past messages. Counting
includes new messages from individual users, including media and commands other
than `/top`. Edits, bot messages, and anonymous/channel senders aren't counted.
The bot must be a group admin or have privacy mode disabled in @BotFather to
receive ordinary group messages (Telegram may require re-adding the bot after
changing privacy mode).

Each counted webhook makes one call to the group's SQLite Durable Object and
no Telegram API calls for counting. `/top` reads the same object and uses the
Telegram API to send or edit the leaderboard. Other public commands and babble
replies use the webhook response. No additional Cloudflare binding is needed.

### Russian babble

`/babble` works immediately by combining Russian words and phrases into absurd
one-liners, like «Картонный кит маринует круглый вторник на дне чайника.» In groups,
the bot also babbles when a user mentions its `@username` in text or a media
caption, or replies directly to one of its messages. It replies to the triggering message with
one sentence of at most 16 words. Ordinary messages, messages from bots, and
retried deliveries don't trigger automatic replies. Commands take precedence.
For `@username` mentions to work reliably, make the bot a group admin or disable
its privacy mode in @BotFather. No dictionary, chat export, API key, or
additional Cloudflare binding is needed.

Put a question in the same message after the command, for example
`/babble Где искать чайник?`. The bot looks for Russian keywords in the
current group's learned model. If it can't make a matching line, it gives a
playful answer anyway (`Где…` can get `Там, где…`, for example). This is
keyword-guided babble, not a factual question-answering system.

Chat learning is **off by default**. Tell participants before a group admin
runs `/babblelearn on`: learned replies can repeat parts of messages verbatim.
The bot samples one in four message IDs and only learns from new, short, plain
Russian messages. It skips commands, bot messages, forwards, and text with
links, mentions, or other Telegram entities. It must be able to receive ordinary
group messages (see privacy mode above). The model contains bounded word-transition
counts, not a message log, and stays in that group's existing SQLite Durable
Object. After 16 accepted samples, the bot tries the learned model on every
`/babble <question>` and on half of plain `/babble` and automatic replies. It
falls back to nonsense if it can't finish a short, relevant line (or if the
result repeats the question or a recent reply). Questions sent as commands
aren't training samples. Each group remembers fingerprints of its last 24
babble replies and avoids reusing the patterns and ingredients of its last three
nonsense replies. This only adds one small storage write per babble reply, not
per ordinary message.
`/babblelearn off` stops learning and clears that group's model.

## Adding a new command

1. Create `src/commands/<name>.ts`:

```ts
import type { Command } from "./types";

export const diceCommand: Command = {
  name: "dice",
  description: "Throw a dice emoji",
  adminOnly: false,
  handler: async (ctx) => {
    await ctx.reply("🎲");
  },
};
```

2. Import it in `src/commands/index.ts` and append it to the `commands` array.

`/help` and the dispatcher pick it up automatically. After deploying, run the
menu refresh below to publish the updated list to Telegram.

## Setup

```bash
npm install

# 1. Create the bot and get a token from @BotFather.
# 2. Create the KV namespace and paste its id into wrangler.jsonc:
npx wrangler kv namespace create MODERATION

# 3. Set secrets:
npx wrangler secret put BOT_TOKEN        # token from BotFather
npx wrangler secret put WEBHOOK_SECRET   # any long random string

# 4. Deploy:
npm run deploy

# 5. Register the webhook and publish the command menu — done by the Worker, no direct
#    api.telegram.org access needed. Open this in your browser:
#
#    https://uvitgbot.<your-subdomain>.workers.dev/setup?key=<WEBHOOK_SECRET>
#
#    Useful variants: &mode=commands (refresh menu), &mode=info (check webhook state),
#    &mode=delete (remove webhook).

# 6. Add the bot to your group and grant it admin permissions.
```

**Already running?** After deploying, open
`https://uvitgbot.<your-subdomain>.workers.dev/setup?key=<WEBHOOK_SECRET>&mode=commands`.
This refreshes command menus and repairs an outdated update subscription for
this Worker's registered webhook without changing the URL or dropping queued
updates. It leaves a healthy webhook (or a different endpoint) alone.

If `/top` posts a leaderboard but its buttons keep spinning, open
`/setup?key=<WEBHOOK_SECRET>&mode=info` on the registered hostname. An explicit
`allowed_updates` list must contain `callback_query` as well as `message`. To
repair a message-only subscription on older deployments, open
`/setup?key=<WEBHOOK_SECRET>` (without `mode=commands`), then run `/top` again.
Keep the setup key private.

`scripts/set-webhook.mjs` is an alternative for registering just the webhook from
a machine that can reach Telegram, with `HTTPS_PROXY` support. Use `mode=commands`
afterward to publish the menu.

## Daily photo

The Worker picks a random JPEG or PNG (up to 10 MB) from the top level of a
public, passwordless Nextcloud folder share (Nextcloud 29 or newer). The default
schedule is **09:00 UTC** every day, and the destination is channel
`-1002846893841`. Change `triggers.crons` or `vars.DAILY_PHOTO_CHAT_ID` in
`wrangler.jsonc` to use a different time or destination.

1. Make the bot a channel administrator with **Post Messages** permission.
2. Deploy with `npm run deploy` to create the `DailyPhoto` Durable Object.
3. Run `npx wrangler secret put NEXTCLOUD_SHARE_URL` and paste the public folder
   link (for example, `https://cloud.example.com/s/SHARE_TOKEN`). Without this
   secret, the scheduled handler does nothing.

The bot records a send attempt for the channel and the scheduled UTC date
**before** contacting Telegram. Restarts and replays of that date won't post
again. If the Worker stops after recording the attempt, or Telegram's response
is lost, that day may be skipped rather than risk a duplicate. The next date
can post normally.

## Local development

```bash
cp .dev.vars.example .dev.vars   # if you don't already have one
npm run mock-api                 # mock Bot API on :8081 (no real traffic needed)
npm run dev -- --local           # local bindings only; webhook on http://localhost:8787/webhook
npm run test:commands            # fun command logic (no server required)
npm run test:daily-photo         # scheduled posting and restart dedup (starts its own mocks)
npm run test:e2e                 # menu setup and webhook round-trip against wrangler dev
npm run test:activity            # assert leaderboard delivery, sorting, filters, and paging
npm run test:babble              # assert babble triggers and opt-in learning
```

The example sets `TELEGRAM_API_ROOT=http://localhost:8081` so the dev bot
talks to the local mock instead of Telegram; the mock accepts the placeholder token.
Set `WEBHOOK_SECRET=local-test-secret` to use the test scripts' default secret.
Remove the API root override to hit the real API.

## Architecture

```
src/index.ts             Telegram webhook and daily Cron Trigger
src/nextcloud.ts         WebDAV image listing, random selection, and download
src/storage/daily-photo.ts  per-channel SQLite ledger and Telegram photo upload
src/setup.ts             publish Telegram command menus and manage the webhook
src/commands/index.ts    registry: one array + one register loop
src/commands/types.ts    Command interface (name, description, adminOnly, handler)
src/commands/*.ts        one file per command — drop-in modules
src/middleware.ts        requireAdmin gate (native Telegram admins)
src/storage/warns.ts     warning persistence on Cloudflare KV
src/babble.ts            Russian templates, bounded Markov model, and training filter
src/activity-view.ts     leaderboard options and UTC day boundaries
src/storage/activity.ts per-group counts, recent breakdown, and optional babble model
src/utils/               duration parsing, target resolution, HTML helpers
```

Flow: `POST /webhook` → secret-token verification → count eligible messages →
route commands (including the admin gate) or reply to a message addressed to the bot.
