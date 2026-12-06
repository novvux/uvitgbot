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
| `/babble [text]` | everyone | reply using the chat's selected Babble mode |
| `/babblesettings status` / `markov` / `ai` / `off` / `reset` | group admins | inspect settings, select one mode, or erase the Markov model |
| `/warn <reason>` | group admins | reply to warn a member; 3 warnings trigger a 1-hour mute |
| `/warns` | group admins | reply to see a member's warnings |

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
Telegram API to send or edit the leaderboard. No additional Cloudflare binding
is needed for activity.

### Russian babble

Babble has two mutually exclusive engines. Group admins use `/babblesettings`:

| Setting | Behavior |
|---|---|
| `status` (or no argument) | Show the active mode, Markov warm-up, or the configured AI model |
| `markov` | Learn from new group messages and generate replies only with the Markov chain |
| `ai` | Use Workers AI for every Babble trigger; stop Markov training |
| `off` | Stop automatic replies and training; keep the Markov model for later |
| `reset` | Delete the group's Markov model and recent-reply fingerprints without changing modes |

The old wordlist generator and the `/babblelearn` and `/babbleai` commands have
been removed. On upgrade, a group that previously enabled full AI (`all`) stays
in AI mode; otherwise, a group with an existing Markov model stays in Markov
mode. Other groups start off, including groups that used only question-based AI:
full AI now includes mentions and replies, so a group admin must opt in.

In either mode, `/babble`, mentions of the bot in text or captions, and direct
replies to the bot can trigger a response. Commands take precedence. Ordinary
messages, bots, edits, and retries don't trigger replies. A bare `/babble` sent
in reply to another message targets the original message; adding text after the
command targets the command itself. Private chats use AI for `/babble` only.

#### Markov chain

Tell participants before enabling `markov`: generated replies can contain
fragments of chat messages. For the bot to receive ordinary messages, make it a
group admin or turn off privacy mode in @BotFather. It trains on new one-line
Russian messages with up to **40 words and 600 characters**. It skips commands,
bots, forwards, messages sent via other bots, protected messages, and text with
links, mentions, or other entities. Training isn't retroactive.

The chain warms up after 16 samples. It stores up to **4,096 contexts**,
**12,288 transitions**, and **8,192 training fingerprints** in the group's
existing SQLite Durable Object, with no message log. It generates up to 40 words
and avoids repeating its last 48 replies. The generator tries to match keywords
from the command or quoted text, then tries without keywords in the same chain.
Whole-message or deterministic copies are allowed only as a last resort, with a
5% chance. When the chain can't create a reply, an explicit `/babble` gives a
notice; automatic triggers stay quiet. Neither case invokes AI.

#### Workers AI

Without memory, the model sees only the current request and the replied-to
text or caption, up to 800 characters each. Workers AI doesn't receive protected
text or media. Tell participants before enabling `ai` in a group.
The bot has no cooldown or daily cap on solicited replies; [Cloudflare's Workers
AI Free quota](https://developers.cloudflare.com/workers-ai/platform/pricing/)
still applies. Inference failures never cause a switch to Markov.

The default is `@cf/google/gemma-4-26b-a4b-it` through the `AI` binding. Override
it with `BABBLE_AI_MODEL` in the top-level `vars` in `wrangler.jsonc`, or set it
to `off` to disable hosted inference without changing group settings. `npm run
dev` uses the offline environment; `npm run test:babble-ai` uses mocks. If AI
isn't responding, check `/babblesettings status` and `npx wrangler tail --env=""`.
Inference failure logs include the model and error category, not the prompt or
reply.

#### Workers AI memory

Memory is **off by default**. Notify participants before enabling it: the
reader model sees eligible group messages even if they aren't addressed to the
bot. A group admin can choose one of the following in `ai` mode:

| Command | Behavior |
|---|---|
| `/babblesettings memory on` | Archive new messages and extract notes; reply only to normal Babble triggers |
| `/babblesettings memory proactive` | Also let the models manage keyword filters and let the bot reply without a command |
| `/babblesettings memory off` | Pause collection, reading, proactive posts, and history lookup |
| `/babblesettings memory clear` | Delete stored history, notes, and keyword filters without changing the mode |
| `/babblesettings memory` | Show the setting and both model IDs |

The bot retains up to 500 characters per eligible message for **24 hours** in
the existing per-group SQLite Durable Object. It can't fetch messages from
before opt-in. Protected text, forwards, links, code, and contact-like messages
are excluded. AI replies and their `/babble` prompts are saved as conversation
turns, but aren't processed by the background reader. Other bot messages and
commands aren't archived. To receive ordinary group messages, the bot must be
an admin or have privacy mode disabled in @BotFather.

Every 20 minutes while there's work, a Durable Object alarm sends a bounded
batch of new messages to `@cf/zai-org/glm-4.7-flash`. It extracts sourced notes
about slang, jokes, decisions, and group projects, not personal profiles. Notes
expire after **30 days** and stay in the same group's SQLite object. The reader
has its own batch cap of 72 per UTC day to leave quota for replies; both models
still share Cloudflare's account quota. On a busy day not every message will be
summarized, but eligible text is still searchable while retained. Set `BABBLE_READER_MODEL` in the
production Wrangler `vars` to override the reader, or `off` to keep recent
history without background inference.

On replies, the chat model gets up to **eight preceding messages from the actual
reply chain**, in order. Previous replies from this bot go in with the actual
`assistant` role; other participants have distinct speaker labels even if they
share a display name. Telegram sender IDs used to assign the labels stay in the
short-lived archive, not in the AI requests. It doesn't use unrelated recent
messages as conversation turns. If a link is missing (for example, from before
the upgrade), the chain stops; Telegram still supplies the immediate quote.
For messages outside a reply chain it gets a few recent messages from the same
topic. It can also use `chat_history` to search or fetch retained text within
the group. This requires a chat model that supports function calling.

#### Live keyword filters

With `ai` and `memory proactive` enabled, admins can use:

- `/babblesettings filters` to list current keyword filters.
- `/babblesettings filters add домашний сервер` to watch a word or short phrase.
- `/babblesettings filters remove домашний сервер` or `/babblesettings filters clear` to remove them.

Both the chat model and the batch reader can use `filter_add` and `filter_remove`
without an admin command. They can add phrases they observed and manage
model-created filters, but cannot change admin-owned filters. Model filters
expire after 24 hours unless renewed; admin filters don't expire. Each group can
keep up to 12 filters.
The Worker checks them on each eligible message as it arrives; matching is
case-insensitive and uses whole words. It doesn't call AI on non-matches.
The chat model can return `SKIP` for any filter match, which sends nothing and
prevents the reader from retrying that message later. Filter evaluations are
limited to 24 per group per UTC day. Proactive posts share the existing one-per-hour
and six-per-day limits, are silent, and stay in the source topic. Normal Babble
commands, direct bot replies, and mentions take precedence and don't use the
filter budget. Switching away from AI or setting `memory off` pauses filters.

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
npm run test:babble              # Markov settings, training, and automatic replies
npm run test:babble-ai           # AI routing, mode migration, and uncapped requests with mocks
npm run test:babble-memory       # reader alarms, history lookup, and autonomous posts with mocks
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
src/babble/              mode settings, reply routing, persistence, Markov chain, and AI inference
src/activity-view.ts     leaderboard options and UTC day boundaries
src/storage/activity.ts per-group counts, recent breakdown, and optional babble model
src/utils/               duration parsing, target resolution, HTML helpers
```

Flow: `POST /webhook` → secret-token verification → count eligible messages →
route commands (including the admin gate) or reply to a message addressed to the bot.
