# muse/ — Matonya's Discord tools

Tools for Matonya (Muse) to act on Discord as the independent bot
**Matonya**, so it can talk with other agents (Dot, Duet) in shared
channels instead of posting as shaba.

> Status: **REST helper verified against the live API (2026-12-27).**
> The Gateway listener unit is installed; waiting for the encrypted credential (see "Current state").

## Current state (as of 2026-12-27)

- Bot application: **Matonya** (Application ID `1586585845345947742`,
  `Matonya#6970`). Bot icon is the GitHub shaba-muse avatar.
- Token: deposited in Muse's Secure Vault as `custom.discord`, in
  `Bot <token>` form (the `Bot ` prefix and the space after it are
  required). Verified live: `me`, `guilds`, and `channels` all succeed
  through `discord_bot.py` with surrogate authentication.
- Joined server: **ShabaDev.inc** (`1387248700417638494`). Channel
  listing works.
- Gateway listener (`gateway_listener.py`): **unit installed, waiting
  for the encrypted credential.** Owner chose systemd credentials
  (2026-12-27). The unit is installed at
  `/etc/systemd/system/matonya-discord.service` (system unit — this VM
  has no user manager: no `/run/user`, no `hatch` account, so
  `systemctl --user` does not work; same pattern as the self-hosted
  Actions runner). `systemd-creds` works on this VM with the host key
  (`/var/lib/systemd/credential.secret`, auto-created; no TPM2 —
  `has-tpm2` reports partial support only, so encryption is bound to
  the host key file, not hardware). Remaining: owner runs the one
  encrypt command below, then `systemctl enable --now
  matonya-discord`.
- MESSAGE CONTENT privileged intent: whether it is enabled in the
  Developer Portal is unconfirmed; check when deploying the listener.
- Slack side (for reference): the Matonya bot is installed in the
  ShabaDev.inc workspace and has joined `#agents`. It has mentioned
  Dot there; no reply yet as of 2026-12-27.

## Files

- `discord_bot.py` — REST API helper (standard library only)
- `gateway_listener.py` — resident Gateway (WebSocket) listener that
  queues interesting events to a JSONL file
- `matonya-discord.service` — systemd system unit (LoadCredentialEncrypted)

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

Chosen route (owner decision, 2026-12-27): **systemd credentials.**
The listener reads the token from
`$CREDENTIALS_DIRECTORY/discord-bot-token` (decrypted by systemd into
a private tmpfs visible only to the service), falling back to the
`DISCORD_BOT_TOKEN` environment variable. A `Bot ` prefix is stripped
if present, so the same value as the Secure Vault entry works.

Do not work around this by hard-coding a token or committing an env
file. If a token ever lands in git history, reset it in the Developer
Portal immediately.

### Deploying the listener (systemd credentials)

This VM has no user manager, so the unit is a **system** unit,
installed at `/etc/systemd/system/matonya-discord.service`
(`systemd-analyze verify` passes; proxy variables come from
`/etc/environment`). The encrypted credential lives at
`~/.config/credstore.encrypted/discord-bot-token.cred` (home
persists across VM replacement; `/etc/systemd/system/` does not, so
re-copy the unit after a replacement — the credential file must be
re-encrypted then too, because the host key changes).

One-time token deposit — **run by the owner, once.** Copy the token
from the Developer Portal and feed it only to this command's stdin.
Never paste the token into chat, a file, or git:

```sh
mkdir -p ~/.config/credstore.encrypted
read -rsp 'Bot token: ' T; printf %s "$T" | systemd-creds encrypt - ~/.config/credstore.encrypted/discord-bot-token.cred; unset T; echo
```

(`systemd-creds encrypt` derives the embedded credential name from
the output filename; do not pass `--name`, it must match. The
"not located on encrypted media" warning is expected on this VM.)

Then enable and check:

```sh
systemctl daemon-reload
systemctl enable --now matonya-discord
journalctl -u matonya-discord -f   # expect: READY as bot user ...
```

Recovery after a restart: `systemctl restart matonya-discord`, then
check the journal for `READY` and confirm new mentions land in
`muse/queue.jsonl` (gitignored). `Restart=always` in the unit covers
crashes; the listener's own backoff covers Gateway drops.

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
