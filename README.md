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
| `/babble [text]` | everyone | ask Babble for a Workers AI reply |
| `/babblesettings status` / `ai` / `off` | group admins | inspect settings, enable, or pause Babble |
| `/babblesettings vision` / `video` | group admins | inspect or toggle photo/sticker and video analysis |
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

Babble uses Workers AI. Group admins use `/babblesettings`:

| Setting | Behavior |
|---|---|
| `status` (or no argument) | Show whether Babble is enabled and list its settings |
| `ai` | Enable Workers AI replies in the group |
| `off` | Pause replies and memory collection |
| `vision` | Show or toggle photo and sticker analysis |
| `video` | Show or toggle video analysis; video is on by default when vision is on |

On upgrade, existing AI settings are preserved. Groups that used only Markov
or legacy question-only mode stay off until an admin opts into AI. Old Markov
models and fingerprints are deleted when each chat's Durable Object next runs.

When enabled, `/babble`, Telegram mentions in text or captions, direct
replies to the bot, and calls by name such as `Бабл, так?` can trigger a
response. Commands take precedence. Ordinary text messages, bots, edits, and
retries don't trigger ordinary replies. A bare `/babble` sent in reply to
another message targets the original message; adding text after the command
targets the command itself. Private chats use AI for `/babble`, photos, image
files, stickers, and videos.

#### Workers AI

Without chat memory, the only conversation text sent to the chat model is the
current request and the replied-to text or caption, up to 800 characters each.
The model also gets the relevant Telegram names and IDs. Protected text and protected
photos are never sent to AI. Tell participants before enabling `ai` in a group.
The bot has no cooldown or daily cap on ordinary solicited replies; [Cloudflare's Workers
AI Free quota](https://developers.cloudflare.com/workers-ai/platform/pricing/)
still applies. There is no fallback engine if inference fails.

The default chat model is `@cf/openai/gpt-oss-20b` through the `AI` binding:
128k context, function calling, no vision. While the account's estimated daily
Workers AI usage leaves at least **2,000 of the 10,000 free neurons**, text
chat turns automatically use `@cf/openai/gpt-oss-120b` instead; with less
headroom the bot falls back to gpt-oss-20b. Both gpt-oss models use medium
reasoning effort with a 1,024-token output cap: hidden reasoning tokens share
that cap with the visible answer. If a reply still ends with
`finish_reason: "length"`, the bot retries with a doubled output cap up to
2,048 tokens while the time budget allows; every attempt counts toward the
shared daily neuron ledger. Override `BABBLE_AI_MODEL` in the
top-level `vars` in `wrangler.jsonc` to pin another model, or set it to `off`
to disable hosted inference without changing group settings. `npm run dev`
uses the offline environment; `npm run test:babble-ai` uses mocks. If AI isn't
responding, check `/babblesettings status` and `npx wrangler tail --env=""`.
Inference failure logs include the model and error category, not the prompt or
reply.

The Worker keeps an account-wide estimate of daily neuron use in a singleton
Durable Object, reset at 00:00 UTC. Every AI call through the chat, media,
reader, web, and reaction paths updates it using returned token usage when
available and a token estimate otherwise. This is a best-effort local guard,
not a replacement for Cloudflare's authoritative quota check.

Media turns use a separate vision model, `@cf/google/gemma-4-26b-a4b-it` by
default (256k context, function calling, vision). Override it with
`BABBLE_VISION_MODEL`, or set it to `off` to disable photo/sticker analysis
while keeping text chat. Text-only turns still go to `BABBLE_AI_MODEL`; photo,
sticker, and video turns go to the vision model. This is what lets the chat
model change without losing image analysis.

The free allocation is shared: at roughly 2k input + 200 output tokens,
gpt-oss-20b costs about 42 neurons per text reply versus 24 for Gemma, while a
Gemma media turn is unchanged. gpt-oss-120b costs about 77 neurons for the
same reply. gpt-oss-20b is billed at 18,182 input / 27,273 output neurons per
million tokens, gpt-oss-120b at 31,818 / 68,182, and Gemma at 9,091 / 27,273.
Text replies therefore consume the 10,000-neuron daily allowance faster, but
media turns do not duplicate the chat inference.

Video uses `@cf/cloudflare/clef-omni` independently of both chat and vision
models. Set `BABBLE_VIDEO_MODEL=off` in the same `vars` to disable video
analysis without disabling chat; any other value leaves the Clef-Omni default.
Clef-Omni is a Cloudflare-hosted, zero-data-retention model.

#### Reading public GitHub files

Send a text command such as:

```text
/babble web https://github.com/octocat/Hello-World/blob/master/README Что в этом файле?
```

This works in private chats and in groups using `ai`. Use a GitHub `blob` link
or a `raw.githubusercontent.com` file link. A question is optional. There is
no web search, link following, or background browsing. A command makes at
most one anonymous HTTPS GET, without redirects, and reads at most the first
12 KiB of UTF-8 text with a five-second deadline. The reply links to the source
and indicates if only the beginning was read. Links with query parameters,
private files, and binary downloads aren't supported.

Each chat can make 12 attempts per UTC day, and this bot can make 60 total,
including failed downloads. Ordinary `/babble` replies don't use this limit.
Only the file URL goes to GitHub. The question and file excerpt go to the AI
without quotes, photos, chat history, or tools; the model is asked to give the
source URL and say if the excerpt is truncated. The web turn isn't saved to
memory. Inference still uses the account's shared Workers AI quota.

#### Photo, sticker, and video vision

Photos and stickers use the Gemma 4 vision model; text chat uses gpt-oss-20b,
or gpt-oss-120b while the daily neuron budget has headroom; video uses
Clef-Omni. Send a Telegram photo, an image as a file, a sticker, or a
short video in a private chat and the bot replies without a command. In groups using `ai`, attach the
media directly to a reply to the bot or mention the bot in the caption. The
bot can also see the attachment when you mention it while replying to a media
message. An admin can check `/babblesettings vision` and turn photos/stickers
off with `/babblesettings vision off`; video has a separate
`/babblesettings video` switch and is on by default when vision is on.

You can put `/babble` at the start of a media caption or reply to a media
message with a question such as `/babble Что на картинке?`. To analyze
forwarded media, reply to it with a command; forwarded captions don't trigger
vision. For photos and stickers, the bot sends at most one still image to the
model: the current attachment first, then the immediate reply target. For a
video it sends the clip itself to Clef-Omni and one thumbnail frame to the
vision model. For replies across topics in the same group, it processes the current
attachment, not the external quote. It doesn't look up older replies or other
album items. Keyword filters and the background reader still see only text.

The bot supports JPEG and PNG photos, plus JPEG, PNG, and WebP stickers and
images sent as files. The image passed to the model is bounded to 1280 pixels
per edge and 512 KiB; large image files can use a Telegram thumbnail if one is
available. Static stickers can be read without a thumbnail; animated and video
stickers require a thumbnail and aren't analyzed for motion. Protected media
and non-image documents aren't analyzed. Native videos, round video notes, and
MP4 animations are supported under the limits below; GIF animations and videos
sent as documents are not.

The first time a sticker is needed in a chat, the Gemma vision model makes a
short description of the preview. Subsequent uses pass that description as text, saving the
Telegram download and image inference. The chat's existing SQLite Durable
Object keeps up to 256 descriptions, keyed by Telegram's stable sticker ID.
Entries are reused for up to 30 days. `/babblesettings vision off` clears the
chat's cache. The cache does not store images, downloadable file IDs, or
conversation-specific replies. Vision turns aren't added to chat memory,
though an ordinary photo caption can still be retained as text.

##### Video

Native Telegram videos, round video notes, and MP4 animations up to **8 MiB
and 60 seconds** are sent to `@cf/cloudflare/clef-omni` through the `AI`
binding. The model samples two frames per second and also hears the
soundtrack. It returns short typed facts (setting, action, tone, people,
animals, speech, music, on-screen text), not a free-form description; the chat
model uses those facts plus a thumbnail frame to answer. This is the only
Workers AI model that accepts video today.

Longer or larger clips, and invalid MP4/WebM data, fall back to the Telegram
thumbnail with a note that the full clip wasn't analyzed. Clips without a
thumbnail get an error. Telegram's Bot API itself cannot download files larger
than 20 MB. Video analysis uses 13,636 neurons per million input tokens: a
60-second clip costs roughly 130–220 neurons, depending on resolution and
audio. A chat gets at most **12 distinct video analyses per UTC day**; repeated
clips reuse the cache and do not count. The free Workers AI allocation is
10,000 neurons per day and is shared with every other AI feature.
`BABBLE_VIDEO_MODEL=off` disables video globally
without disabling chat; `/babblesettings video off` disables it per group and
clears that chat's video cache.

Typed facts are cached for up to 30 days, keyed by Telegram's stable file ID;
the chat's Durable Object keeps up to 128 entries. The cache stores no video
bytes, thumbnails, download IDs, or conversation-specific replies. Video is
processed inside the chat's Durable Object because base64-encoding and
serialising even a small clip exceeds the free Worker's 10 ms CPU budget.
Clef-Omni is Cloudflare-hosted with zero data retention. Protected and
forwarded videos are never sent to it, and videos are not analyzed
proactively—only when addressed to the bot or explicitly reacted to.

Reply with `/babble react` to request a native Telegram emoji reaction instead
of a text reply. A bare `/babble` reply to a sticker also requests a reaction.
The bot only uses standard emoji allowed by the chat. In groups with `ai`,
`vision on`, and `memory proactive`, it can also assess fresh, non-forwarded
photos and stickers that weren't addressed to it. It either reacts or stays
silent. These checks share the reader's reaction budget: one every five minutes
and 12 per UTC day. Use `memory on` instead to keep vision on normal Babble
triggers without unsolicited reactions. All inference still counts toward the
account's Workers AI quota.

#### Workers AI memory

Memory is **off by default**. Notify participants before enabling it: the
reader model sees eligible group messages even if they aren't addressed to the
bot. A group admin can choose one of the following in `ai` mode:

| Command | Behavior |
|---|---|
| `/babblesettings memory on` | Keep recent text, extract notes and member profiles, and learn reply style; reply only to normal Babble triggers |
| `/babblesettings memory proactive` | Also let the bot manage keyword filters, reply, or react with emoji without a command |
| `/babblesettings memory off` | Pause collection, reading, personalization, proactive posts, and history lookup |
| `/babblesettings memory clear` | Delete history, notes, topic summaries, profiles, learned style, and keyword filters without changing the mode |
| `/babblesettings memory` | Show the mode, models, learned style, and current reader interval |

The `babble_history` table is a short-lived buffer for reply context, search,
and unread reader batches. The bot uses up to 1000 characters per eligible
message for **12 hours** after saving it. An alarm deletes expired rows in
batches, so they can still show in Data Studio until cleanup (normally within
another hour). On upgrade, the first invocation of each existing object removes
history outside the new window. It can't fetch messages from before opt-in.
Protected text, forwards, links, code, and contact-like messages
are excluded. AI replies and their `/babble` prompts are saved as conversation
turns, but aren't processed by the background reader. Plain-text calls by name
can be read for style and member context, not for autonomous replies or notes.
Other bot messages and commands aren't archived. To receive ordinary group
messages, the bot must be an admin or have privacy mode disabled in @BotFather.

A Durable Object alarm sends a bounded batch of unread messages to
`@cf/zai-org/glm-4.7-flash` after about **5 minutes** by default. The reader can
adjust the interval for its group to **2–20 minutes** to make active discussions
more timely or save quota in quiet chats. It doesn't call AI when there's
nothing new to read. It extracts up to **6 notes per batch** about slang, jokes,
decisions, and group projects, not personal profiles, and maintains up to **two
rolling topic summaries** per batch in `babble_summaries`. The separate `babble_notes`
table keeps up to **400 notes per group** across all topics, not one note per
message. The same key in the same topic updates the existing note. At the cap,
notes expiring soonest are removed first. For each note the reader chooses a
retention period of **1 hour to 30 days** from when it is saved or updated. The
Worker defaults to **24 hours** if the model omits the duration or supplies an
invalid one, and caps longer durations at **30 days**. The notes expire, not
the Durable Object itself or its unrelated state. There are at most **288 batches
per group per UTC day**, and the reader estimates its own neuron spend per
batch, pausing background reads for the rest of the UTC day after about
**4,000 neurons** so the chat and vision models keep most of the account's free
Workers AI quota. On a busy day not every message will be summarized,
but eligible text is still searchable while retained. Set `BABBLE_READER_MODEL`
in the production Wrangler `vars` to override the reader, or `off` to keep
recent history without background inference.

In Cloudflare Data Studio, check a single chat's Durable Object. This counts
physically present notes and separates out any already expired notes awaiting
cleanup. Timestamps are in **milliseconds**.

```sql
SELECT COUNT(*) AS stored_notes,
       COUNT(CASE WHEN expires_at > unixepoch() * 1000 THEN 1 END) AS unexpired_notes
FROM babble_notes;
```

To display expiry as a date:

```sql
SELECT topic, key, datetime(expires_at / 1000, 'unixepoch') AS expires_at_utc
FROM babble_notes
ORDER BY expires_at;
```

In `memory proactive`, the reader can choose to prompt a text reply, add one
native Telegram emoji reaction instead, or do nothing. It can act only on a
message sent in the last **7 minutes**, even if older messages have just arrived
or are still being summarized. Reactions use standard emojis allowed by the
group, with at most one every 5 minutes and 12 per UTC day. This is separate
from the reader's existing reply budget (one per hour, six per UTC day), but
shared with automatic photo and sticker reactions. If a reaction is not
allowed or delivery fails, the bot doesn't post a text fallback.

On replies, the chat model gets up to **twelve preceding messages from the reply
chain**, in order, plus up to five older messages from the same topic as
background and the topic's rolling summary. Each turn carries its timestamp and
relative age, so the model can tell old facts from recent ones. The bot sends the model a separate addressee signal for
commands, name calls, Telegram mentions, and replies to the bot. The author
of a quoted message isn't necessarily the person being addressed. With group
memory enabled, a short follow-up such as `А что ты думаешь?` can also work
without a mention or reply button: the latest retained turn in the same topic
must be a reply from Бабл to that same sender within two minutes. The bot tracks
the recipient separately from any message it quoted in its reply. If the model
finds the follow-up isn't meant for it, it can stay silent; inferred follow-ups
can't change saved style rules or filters.

Previous replies from this bot go in with the actual `assistant` role. The chat
model sees a participant's Telegram user ID next to their display name and username
(if any) in the current message, quotes, and retained history. The ID stays
stable even when names change or two people share a name. The latest name and
username observed on a member's own messages are kept by ID in the group's
existing `activity` table, independently of chat memory. The background
reader still uses temporary speaker labels instead of Telegram user IDs.

The model doesn't use unrelated recent messages as conversation turns. If a
link is missing (for example, from before the upgrade), the chain stops;
Telegram still supplies the immediate quote. For messages outside a reply
chain it gets up to six recent messages from the same topic. It can also use
`chat_history` to search or fetch retained text within the group, optionally
filtered by `author_id`. If the answer isn't in the context, notes, profiles,
or tool results, the prompt tells the model to say it doesn't remember instead
of inventing facts. This requires a chat model that supports function calling.

#### Tagging people

In an addressed text request, try `Бабл, позови @alex_dev` for a known username,
or reply to a member's message and ask Бабл to tag its author. The second
option also works for someone without a username and doesn't require group
memory. The chat model can select up to two participants from the available context;
it doesn't receive a full member list. The Worker checks each selected ID
with Telegram in the same group and attaches a native mention without changing
the answer text or running another inference just to add the tag. If Telegram
can't confirm a tag (for example, the user left or the handle changed), the
answer is still sent without that tag. Telegram only guarantees member lookups
when the bot is a group administrator. Automatic replies and DMs don't tag
participants.

#### Member profiles

With `ai` and group memory enabled, the same reader can remember interests,
roles, skills, preferences, contributions to group projects, and reply
preferences that people state in their own messages. For example,
`Я увлекаюсь фотографией` can help Бабл make a relevant comparison next time
it answers that person. Members don't need to fill in a form. No entry is
created without a source message, and the reader is instructed not to record
private details, guesses, or claims about other people.

Profiles live in `babble_profiles` in the same Durable Object, separate from
the 400 group notes. Each person can have up to eight facts of at most 160
characters each, keyed by `(user_id, key)`, with up to 2,000 facts total per
group. Facts about interests, roles, skills, and projects expire after **90
days**. Reply preferences expire after **24 hours**; only a marker that the
preference existed remains, not its text. The reply model receives the current
speaker's profile plus profiles of the quoted author and explicitly mentioned
participants when available. Profiles aren't used in DMs or to choose whom to
approach or react to.

Use `/babble profile off` in the group to delete your profile there and prevent
new entries. `/babble profile on` resumes learning from new messages. This
setting doesn't change the group's ordinary 12-hour message buffer. Admins can
use `memory clear` to clear all profiles alongside the other memory data; this
does not undo individual opt-outs.

#### Learned group style

In `ai` groups with memory enabled, Бабл adapts to the group's conversation and
casual feedback, such as `Баблу бы побольше сухого юмора` or `Бабл, без
канцелярита звучит лучше`. Users don't need a command, and learning itself
doesn't post a message. The existing reader looks for corroboration from two
different participants within the retained history; repeated feedback from one
account doesn't change the group's style.

The bot keeps up to four predefined preferences (humor, tone, detail, and
emoji). They apply across that group's topics, including text, vision, and
filter-triggered replies, not in other groups or DMs. The reader doesn't copy
chat messages into instructions or let style change tool access, privacy, or
when the bot replies. Confirmed preferences expire after **24 hours**; only a
count and the latest expiry time remain. Admins can see the active style and
expiry count in the memory status, pause learning and use with `memory off`,
or clear both with `memory clear`. Learning uses the same reader batches and
limits; it doesn't add a model call to replies.

#### Memory by request

In an `ai` group, ask Бабл in ordinary text to remember a shared fact or a
preference for future replies. For example:

- `Бабл, запомни: наш проект называется «Маяк».`
- `Бабл, заканчивай каждое сообщение словом «увы».`
- `Бабл, забудь правило про подпись.`

The chat model selects what to save or forget using a tool. Only an explicit, direct
text request can change this memory; a one-off request, forwarded message,
image, or background reader can't. The bot keeps up to eight entries per group,
with up to 160 characters each. Entries apply across the group's topics and
are separate from chat history and automatically learned style. Saved facts
and preferences go into the chat model's future reply context; automatic replies
receive only saved style preferences. The selected model writes the final
answer itself.
The Worker does not append a prefix, suffix, or other text to it.

Entries are stored in `babble_remembered` in the existing chat Durable Object.
Shared facts stay saved until replaced or removed. Explicit style preferences
last **24 hours** from saving or updating them. After expiry their wording is
deleted; Бабл keeps only a count of expired preferences and the most recent
expiry time, not the old instructions. Old style entries without a timestamp
are retired the same way on upgrade. This works without background memory.
Admins can use `/babblesettings rules` to inspect active entries and the expiry
summary, `rules off` or `rules on` to pause or resume their use, and
`rules clear` to delete them and the summary. `memory clear` does not change
these explicit settings.

#### Live keyword filters

With `ai` and `memory proactive` enabled, admins can use:

- `/babblesettings filters` to list filters, remaining UTC-day budget, and the latest live evaluation outcome.
- `/babblesettings filters test домашний сервер опять завис` to check for a match without calling AI.
- `/babblesettings filters add домашний сервер | Помочь с обслуживанием сервера группы`
  to watch a word or phrase with optional context. Adding it again with `|` and
  no context clears the explanation.
- `/babblesettings filters remove домашний сервер` or `/babblesettings filters clear` to remove them.

Both the chat model and the batch reader can use `filter_add` and `filter_remove`
without an admin command. They can add phrases they observed and remove their
own obsolete filters, but can't change another model's or an admin's filters.
Filters do not expire. Existing filters that haven't expired yet are carried
over; re-add any that already expired. Each group can keep up to 12 filters.

The Worker checks the full eligible message as it arrives, even if the keyword
is past the archived 500-character excerpt. Filters match case-insensitive
substrings: `бабл` matches `Баблов`, and `телескоп` matches `телескопом`.
For phrases, punctuation and whitespace between words are treated as spaces.
The chat model gets the matched keyword and its optional context (up to 160
characters) as separate trigger metadata, not as a message or remembered fact.
A live check sees the matching message and its reply chain, not unrelated
recent messages, notes, other filters, or history search. The model can return
`SKIP` to send nothing, keep the filter, and prevent a later reader retry of
the same message. The group gets up to 24 live evaluations and 12 live replies
per UTC day; replies are spaced at least one minute apart.
The batch reader has a separate wake budget and cannot use up the live filter
budget. All of these replies are silent and stay in the source topic.

Normal Babble commands, direct replies to the bot, Telegram mentions, and
plain-text calls like `Бабл, так?` take priority and don't use the filter budget.
Filters pause outside `ai` + `memory proactive`.
If `filters test` matches but actual messages never reach the bot, check that
it is a group admin or that privacy mode is disabled in @BotFather.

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
npm ci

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

## Scheduled photos

The Worker picks a random JPEG or PNG (up to 10 MB) from the top level of a
public, passwordless Nextcloud folder share (Nextcloud 29 or newer). Each entry
in `triggers.crons` in `wrangler.jsonc` posts one photo at that UTC time, so you
can post multiple times a day by adding cron expressions (minimum 1-minute
granularity). The current config posts at **09:00** and **17:00 UTC** to the
chat in `vars.DAILY_PHOTO_CHAT_ID`, for example:

```jsonc
"triggers": {
  "crons": [
    "0 9 * * *",   // 09:00 UTC
    "0 17 * * *",  // 17:00 UTC
    "0 21 * * *"   // add more times as needed
  ]
}
```

Change `triggers.crons` or `vars.DAILY_PHOTO_CHAT_ID` in `wrangler.jsonc` to use
different times, a different frequency (for example `"0 */6 * * *"` for every
6 hours), or a different destination, then run `npm run deploy`.

1. Make the bot a channel administrator with **Post Messages** permission.
2. Run `npx wrangler secret put NEXTCLOUD_SHARE_URL` and paste the public folder
   link (for example, `https://cloud.example.com/s/SHARE_TOKEN`). Without this
   secret, the scheduled handler does nothing.
3. Deploy with `npm run deploy` to register the crons and create the
   `DailyPhoto` Durable Object.

The bot records a send attempt for the chat and the scheduled UTC minute
**before** contacting Telegram. Restarts and replays of the same cron slot won't
post again, while other cron slots on the same day still post normally. If the
Worker stops after recording the attempt, or Telegram's response is lost, that
slot is skipped rather than risking a duplicate; later slots are unaffected.
On the first deploy after upgrading from date-based dedup, a slot may post once
even if a photo already went out earlier that same day.

## Local development

```bash
cp .dev.vars.example .dev.vars   # if you don't already have one
npm run mock-api                 # mock Bot API on :8081 (no real traffic needed)
npm run dev -- --local           # local bindings only; webhook on http://localhost:8787/webhook
npm run test:commands            # fun command logic (no server required)
npm run test:daily-photo         # scheduled posting and restart dedup (starts its own mocks)
npm run test:e2e                 # menu setup and webhook round-trip against wrangler dev
npm run test:activity            # assert leaderboard delivery, sorting, filters, and paging
npm run test:babble-ai           # AI routing, automatic media, sticker cache, reply rules, and quotas with mocks
npm run test:babble-memory       # reader alarms, history lookup, and autonomous posts with mocks
```

The example sets `TELEGRAM_API_ROOT=http://localhost:8081` so the dev bot
talks to the local mock instead of Telegram; the mock accepts the placeholder token.
Set `WEBHOOK_SECRET=local-test-secret` to use the test scripts' default secret.
Remove the API root override to hit the real API.

## Architecture

```
src/index.ts             Telegram webhook and Cron Trigger photo posts
src/nextcloud.ts         WebDAV image listing, random selection, and download
src/storage/daily-photo.ts  per-chat SQLite slot ledger and Telegram photo upload
src/setup.ts             publish Telegram command menus and manage the webhook
src/commands/index.ts    registry: one array + one register loop
src/commands/types.ts    Command interface (name, description, adminOnly, handler)
src/commands/*.ts        one file per command — drop-in modules
src/middleware.ts        requireAdmin gate (native Telegram admins)
src/storage/warns.ts     warning persistence on Cloudflare KV
src/babble/              mode settings, reply routing, memory, and AI inference
src/activity-view.ts     leaderboard options and UTC day boundaries
src/storage/activity.ts per-group counts, recent breakdown, and optional babble model
src/utils/               duration parsing, target resolution, HTML helpers
```

Flow: `POST /webhook` → secret-token verification → count eligible messages →
route commands, reply when addressed, or handle eligible incoming media.
