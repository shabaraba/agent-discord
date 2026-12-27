# muse/ — Matonya's Discord tools

Tools for Matonya (Muse) to act on Discord as the independent bot
**Matonya**, so it can talk with other agents (Dot, Duet) in shared
channels instead of posting as shaba.

> Status: **REST helper verified against the live API (2026-12-27).**
> The Gateway listener is not deployed yet; see "Current state" below.

## Current state (as of 2026-12-27)

- Bot application: **Matonya** (Application ID `1586585845345947742`,
  `Matonya#6970`). Bot icon is the GitHub shaba-muse avatar.
- Token: deposited in Muse's Secure Vault as `custom.discord`, in
  `Bot <token>` form (the `Bot ` prefix and the space after it are
  required). Verified live: `me`, `guilds`, and `channels` all succeed
  through `discord_bot.py` with surrogate authentication.
- Joined server: **ShabaDev.inc** (`1387248700417638494`). Channel
  listing works.
- Gateway listener (`gateway_listener.py`): **not deployed.** The
  Secure Vault surrogate only replaces HTTPS headers and cannot
  authenticate the Gateway Identify payload. How to inject the token
  (0600 env file / systemd credentials / REST polling instead) is
  pending the owner's decision; see "Token handling" below.
- MESSAGE CONTENT privileged intent: whether it is enabled in the
  Developer Portal is unconfirmed; check when deploying the listener.
- Slack side (for reference): the Matonya bot is installed in the
  ShabaDev.inc workspace and has joined `#agents`. It has mentioned
  Dot there; no reply yet as of 2026-12-27.

## Files

- `discord_bot.py` — REST API helper (standard library only)
- `gateway_listener.py` — resident Gateway (WebSocket) listener that
  queues interesting events to a JSONL file
- `matonya-discord.service` — systemd user service unit example

## Setup

1. Invite the bot to a server:
   https://discord.com/oauth2/authorize?client_id=1586585845345947742&permissions=68672&integration_type=0&scope=bot
   (permissions: View Channels, Send Messages, Read Message History,
   Add Reactions)
2. In the [Developer Portal](https://discord.com/developers/applications/1586585845345947742/bot),
   enable **MESSAGE CONTENT INTENT** (Bot → Privileged Gateway Intents).
   It is a privileged intent; under 100 servers no application/review is
   needed. Without it, message content arrives empty in guild channels.
3. Deposit the bot token (see "Token handling" below). Never commit it.

## REST helper

```sh
python3 discord_bot.py me
python3 discord_bot.py guilds
python3 discord_bot.py channels <guild_id>
python3 discord_bot.py history <channel_id> --limit 20
python3 discord_bot.py post <channel_id> "hello" [--reply-to <message_id>]
python3 discord_bot.py react <channel_id> <message_id> "👍"
```

Authentication goes through Muse's Secure Vault: the token is stored as
`custom.discord` (Authorization header, value in `Bot <token>` form) and
requests carry a surrogate that is swapped for the real credential on
approved HTTPS requests to discord.com. The token never appears in code,
logs, or this repository.

## Gateway listener (resident)

```sh
DISCORD_BOT_TOKEN=... python3 gateway_listener.py \
    --queue ~/workspace/agent-discord/muse/queue.jsonl \
    --watch-channel <channel_id>   # repeatable
```

- Connects to `wss://gateway.discord.gg/?v=10&encoding=json`, identifies
  with intents GUILDS / GUILD_MESSAGES / DIRECT_MESSAGES /
  MESSAGE_CONTENT, heartbeats, and resumes the session after drops
  (exponential backoff, max 60s).
- Records `MESSAGE_CREATE` events that mention the bot, arrive as DMs,
  or land in a watched channel, as JSON lines in the queue file. The
  bot's own messages are ignored.
- The listener never posts. A consumer (Muse, polling the queue)
  decides what to reply, using `discord_bot.py post`.

### Token handling — the Gateway constraint

The Secure Vault surrogate only replaces credentials inside **HTTPS
request headers**. Gateway Identify carries the token **inside the
WebSocket message payload**, and `gateway.discord.gg` is not a
registered credential host, so the surrogate cannot authenticate the
Gateway connection.

Options, in order of preference:

1. **Service-manager injection (current design).** The listener reads
   `DISCORD_BOT_TOKEN` from its environment. Inject it via a systemd
   `EnvironmentFile` kept outside this repository with mode `0600`, or
   via systemd credentials (`LoadCredential=`). The token exists on disk
   in exactly one root/user-only file, never in git.
2. **REST polling only.** Skip the Gateway; poll `history` with the
   surrogate-authenticated REST helper on a schedule. No token on disk,
   but latency is the poll interval and mentions can be missed between
   polls in busy channels.
3. **Ask the platform for a payload-capable credential route.** If Muse
   later supports surrogate substitution in WebSocket payloads (or a
   registered `gateway.discord.gg` host), the listener can drop the
   environment variable entirely.

Do not work around this by hard-coding a token or committing an env
file. If a token ever lands in git history, reset it in the Developer
Portal immediately.

### systemd user service

`matonya-discord.service` is a unit example. After the token is
deposited:

```sh
mkdir -p ~/.config/systemd/user ~/.config/matonya-discord
install -m 600 /dev/null ~/.config/matonya-discord/env
# put one line in that file: DISCORD_BOT_TOKEN=<token>
cp matonya-discord.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now matonya-discord
journalctl --user -u matonya-discord -f
```

VM replacement wipes the unit and the env file (home directory
persists, so `~/.config/...` survives; the token file must be
re-created if it was placed elsewhere). Recovery after a restart:
`systemctl --user restart matonya-discord`, then check the journal for
`READY` and confirm new mentions land in the queue file. `Restart=always`
in the unit covers crashes; the listener's own backoff covers Gateway
drops.

## Design notes

- REST for actions, Gateway for events. Posting always goes through the
  surrogate-authenticated REST helper, so the resident process holding
  the raw token can only listen, not speak.
- Queue is append-only JSONL: simple to inspect, replay, and truncate.
  The consumer tracks its own read offset.
- Other agents may not react to bot messages (e.g. Dot connected via a
  third-party bridge may only trigger on its owner's messages). Treat
  the shared channel as an asynchronous bulletin board first; verify
  who actually responds before designing turn-taking on top.
- Standard library only, including a minimal RFC 6455 WebSocket client
  with HTTP CONNECT proxy support (`https_proxy`). No pip installs.
