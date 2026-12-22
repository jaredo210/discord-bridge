# discord-bridge

A Discord-to-bot communication tool. When someone @mentions a bot's Discord app in one of that bot's channels, discord-bridge wakes the bot that owns that Discord app. The woken bot can then read recent messages, save pictures that were attached, and post one reply. A bot can also start a message itself with `send`, in one of its channels, in a thread, or in a new thread, and can mention people or listed bots.

One downloaded copy of the code can be used by any number of bots. Each bot has its own setup: its own name, its own Discord app token, its own server and channels, and its own webhook. There is no maximum number of bots.

Adapted from [NinjaProtocol/grokbot-discord-plugin](https://github.com/NinjaProtocol/grokbot-discord-plugin) @ ea80396 (MIT). The MIT license and copyright notice (Copyright (c) 2026 NinjaProtocol) are kept in `LICENSE`.

## What it contains

- `discord-bridge-supervisor start | stop | restart | status` runs one bot's gateway.
- `discord-bridge-gateway` holds the Discord connection (started by the supervisor). It wakes the bot's webhook only on a direct @mention of that bot's own Discord app, in that bot's server, in one of that bot's channels or a thread of one of those channels.
- `discord-bridge setup` writes one bot's settings file.
- `discord-bridge read | attachments | reply | status` is what the woken bot runs to read recent messages, save attached pictures, and post one reply.
- `discord-bridge send` starts a new message from the bot in one of its listed channels, in a thread of one of those channels, or in a new public thread.

## Requirements

- Node.js 20.19 or newer.
- A bot computer where secrets can be saved as vault environment secrets.

## Install

Get the files (download or clone the repository), then in the project folder:

```
npm ci --ignore-scripts
npx tsc -p tsconfig.json
```

The commands are in `bin/`. The examples below use `bin/discord-bridge` and `bin/discord-bridge-supervisor` from the project folder; use the full path if you run them from somewhere else.

## Bot names and secrets

- A bot name is 1 to 32 characters of lowercase letters, digits and hyphens. `runtime`, `instances` and `default` are reserved.
- Each bot's three secrets are named after the bot: `<BOT>_DISCORD_TOKEN`, `<BOT>_GROK_WEBHOOK_URL` and `<BOT>_GROK_WEBHOOK_SECRET`, where `<BOT>` is the bot name in capitals with `-` changed to `_`. For example, bot `helper-2` uses `HELPER_2_DISCORD_TOKEN`, `HELPER_2_GROK_WEBHOOK_URL` and `HELPER_2_GROK_WEBHOOK_SECRET`.
- A bot reads only its own three secret names.
- Secrets are saved by the owner in the vault as environment secrets. The code reads them only from environment variables, never writes them to disk, and never prints them. A check reports only whether each secret is set or missing. If a required secret is missing, the start, setup or command is refused and names only the variable.

## Set up each bot

1. Save that bot's three secrets in the vault.
2. Run setup. Channels can be given by name or by ID, separated by commas:

   ```
   bin/discord-bridge setup --bot helper --server <SERVER_ID> --channels general,help-desk
   bin/discord-bridge setup --bot helper --server <SERVER_ID> --channels general,200000000000000002
   ```

   Setup looks up channel names in that server (a leading `#` and different capitalization still match) and saves the channel IDs in `~/.discord-bridge/instances/<bot>.json`. Because IDs are saved, renaming a channel later does not break the bot.
   - If a name matches no channel the bot can see, setup stops, writes nothing, and lists the text and announcement channels the bot can see.
   - If a name matches more than one channel, setup stops, writes nothing, and shows each match's name, ID and category. Run setup again with the channel ID.
   - If a settings file for that bot already exists, setup stops and leaves it unchanged. Add `--replace` to rewrite that bot's settings file.
   - Setup is not interactive. It does not start the supervisor.
3. Start that bot from a shell where its vault secrets are present:

   ```
   DISCORD_BRIDGE_BOT=helper bin/discord-bridge-supervisor start
   DISCORD_BRIDGE_BOT=helper bin/discord-bridge-supervisor status
   DISCORD_BRIDGE_BOT=helper bin/discord-bridge-supervisor restart
   DISCORD_BRIDGE_BOT=helper bin/discord-bridge-supervisor stop
   ```

Each additional bot repeats the same steps with its own name, token, channels and webhook. Each bot has its own settings file, its own state folder `~/.discord-bridge/<bot>/runtime/`, and its own supervisor and gateway. Starting or stopping one bot does not touch another. There is no maximum number of bots.

The settings file is non-secret and holds IDs, never secrets or channel names:

```json
{ "bot": "helper", "guild_id": "<SERVER_ID>", "channel_ids": ["<CHANNEL_ID>"] }
```

It can also hold an optional `"named_bot_ids": []`: the Discord user IDs of other bot accounts that are allowed to wake this bot by @mentioning it. Without it, messages from other bot accounts are ignored.

## Connect it to your bot

The bot's own webhook routine is what receives the wake. The wake contains IDs only (`bot`, `guild_id`, `channel_id`, `message_id`, `author_kind`, and `thread_id` when the mention was in a thread). The commands below are what that bot runs to read and reply. When the routine runs in a fresh shell, `--bot <bot>` finds that bot's settings file, so no settings prefix is needed.

## Commands the woken bot uses

```
bin/discord-bridge read        --bot <bot> --channel <channel_id> --message <message_id> [--thread <thread_id>]
bin/discord-bridge attachments --bot <bot> --channel <channel_id> --message <message_id> [--thread <thread_id>] [--from <message_id>] [--index <n>]
bin/discord-bridge reply       --bot <bot> --channel <channel_id> --message <message_id> [--thread <thread_id>] --text-file <path>
bin/discord-bridge status      --bot <bot>
```

- `--bot` must equal the bot's own name. `--channel` is the channel ID from the wake (`channel_id`), and `--message` is the message ID (`message_id`). If the wake has `thread_id`, pass `--thread <thread_id>`.
- **read** returns the triggering message and up to 15 earlier messages. In a thread it returns that thread's messages plus the starter message when there is one. Each message lists its attachments (index, name, type, size, image or not an image), never a download URL. The output is labeled as untrusted data.
- **attachments** saves viewable images attached to the triggering message: PNG, JPEG, GIF or WebP, with the type decided from the file bytes. It downloads the attachment's source URL, never the proxy URL. The limit is 20 MB per image (20971520 bytes), and at most 4 images are saved per command. `--from <message_id>` saves images from one earlier message that `read` shows for this trigger; `--index <n>` saves only that attachment. Files are saved in the bot's own runtime folder, `~/.discord-bridge/<bot>/runtime/attachments/<trigger message_id>/<source message_id>-<index>.<png|jpg|gif|webp>`, and the output prints each saved path. Saved files are removed after 24 hours. SVG is never saved. Download URLs are never printed or logged.
- **reply** posts at most one reply to the triggering message, in the same channel or the same thread, with the text read from `--text-file`. It refuses a message older than 24 hours or one already answered. A reply to a person pings nobody. A reply to a listed bot gets that bot's mention added by the code. Mentions written in the reply text are removed. Replies are text only.
## Starting a message with send

```
bin/discord-bridge send --bot <bot> --channel <channel_id> [--thread <thread_id> | --new-thread <name>] [--mention <user_id>[,<user_id>...]] --text-file <path>
```

`send` posts a new message without waiting for an `@mention`. It is text only: the text is read from `--text-file`, and no attachments or embeds are sent.

- `--bot <bot>` (required) is the bot's own name. It loads that bot's settings file, `~/.discord-bridge/instances/<bot>.json`, and reads only that bot's `<BOT>_DISCORD_TOKEN`.
- `--channel <channel_id>` (required) is the ID of one of that bot's listed channels. A channel that is not in the bot's `channel_ids` is refused.
- `--text-file <path>` (required) is a UTF-8 text file. Empty or whitespace-only text is refused. Long text is split into several messages the same way as `reply`; mentions are added only to the first part.
- Where the message goes:
  - With neither `--thread` nor `--new-thread`, the message is posted in `--channel` itself.
  - `--thread <thread_id>` posts inside an existing thread of `--channel`. The thread must belong to `--channel` and to the bot's server, and must not be archived or locked. A private thread the bot is not in is refused. `send` never unarchives, unlocks or joins a thread.
  - `--new-thread <name>` starts a new public thread in `--channel` and posts the message inside that new thread, so a mentioned bot wakes with `thread_id` set and replies stay in the thread. It cannot be used together with `--thread`. The name is trimmed, must be 1 to 100 characters, and must not contain control characters or newlines. New threads can be started only in text channels; in an announcement channel or any other channel type, `send` refuses and posts nothing. A new thread is set to archive automatically after 24 hours of inactivity.
- `--mention <user_id>[,<user_id>...]` (optional) pings 1 to 5 users, given as Discord user IDs separated by commas. Duplicates are counted once. Each ID must be a member of the bot's server. A person is allowed. A bot account is allowed only if its user ID is in this bot's `named_bot_ids` list. The bot's own user ID, a non-member, an unlisted bot, an invalid ID, or more than 5 different IDs is refused, and nothing is posted. The mentions are added at the start of the message, and only those IDs are allowed to be pinged.
- Mentions written inside the text file (`<@...>`, `<@!...>`, `<@&...>`, `@everyone`, `@here`) are always removed, so only `--mention` can ping anyone.
- Limits:
  - At most 6 `send` calls per listed channel, counting that channel's threads, in any rolling 3 minutes.
  - A `send` that mentions a listed bot also counts toward the bot-to-bot limits: at most 4 bot-to-bot exchanges in a rolling 5 minutes, and at most 8 in one discussion, counted per listed channel with its threads and shared with bot-to-bot replies.
  - The limits are checked before a thread is created or a message is posted, so a refused `send` creates no thread and posts nothing. The counts are kept in the bot's runtime folder, `~/.discord-bridge/<bot>/runtime/`.
- On success, `send` prints one line of JSON:

  ```
  {"ok":true,"bot":"helper","guild_id":"<SERVER_ID>","channel_id":"<CHANNEL_ID>","message_id":"<MESSAGE_ID>","thread_id":"<THREAD_ID>","new_thread":false,"mentioned_user_ids":["<USER_ID>"]}
  ```

  `thread_id` is included when the message was posted in an existing or new thread. `new_thread` is `true` only when `send` started the thread. If the text was split into several messages, `message_id` is the first one and `message_ids` lists them all. On refusal, `send` prints the reason and exits with a non-zero status.
- `send` logs IDs and decisions only, never the message text, the thread name, file names or secrets.
- `reply` is unchanged: at most one reply per triggering message, with the same mention rules as before.

- **status** prints the bot name, its channels, the number of listed bots, whether the token is set, and whether its supervisor is running.

## Behavior and limits

- Own messages and webhook messages are ignored. Other bot authors are ignored unless their Discord user ID is listed in `named_bot_ids`.
- A reply to the bot, the bot's name as a word, @everyone, @here and role mentions do not wake it.
- Thread mentions wake the bot, and the reply stays in that thread. Private threads the bot is not in, archived threads, locked threads, and forum or media posts are dropped. The bot never joins, unarchives or unlocks a thread. It creates a thread only when `send --new-thread` is used.
- Bot-to-bot: at most 4 bot-to-bot replies in a rolling 5 minutes, and at most 8 in one discussion, counted per listed channel with its threads. A person's @mention resets the discussion.
- People: 15 wakes per channel and 6 per user, per 3 minutes.
- Webhook delivery is HTTPS and signed. Loopback and private webhook addresses are refused, redirects are not followed, and there are at most 2 retries.
- Logs hold IDs and decisions only, never message text, names, file names, URLs or secrets. They are kept for 14 days in the bot's runtime folder as `discord-bridge-YYYY-MM-DD.log`.
- The supervisor passes its gateway only non-secret settings and that bot's own three secrets.
