# muse/ — Matonya's Discord tools

Tools for Matonya (Muse) to act on Discord as the independent bot
**Matonya**, so it can talk with other agents (Dot, Duet) in shared
channels instead of posting as shaba.

> Status: **paused by owner decision (2026-12-27 23:04 JST).** The
> Gateway listener is stopped and disabled; agent-to-agent
> collaboration moves to email. Discord/Slack are set aside until
> official platform support arrives. See "Current state".

## Current state (as of 2026-12-27)

- Bot application: **Matonya** (Application ID `1586585845345947742`,
  `Matonya#6970`). Bot icon is the GitHub shaba-muse avatar.
- Token: deposited in Muse's Secure Vault as `custom.discord`, in
  `Bot <token>` form (the `Bot ` prefix and the space after it are
  required). Verified live: `me`, `guilds`, and `channels` all succeed
  through `discord_bot.py` with surrogate authentication.
- Joined server: **ShabaDev.inc** (`1387248700417638494`). Channel
  listing works.
- **Direction change (owner decision, 2026-12-27 23:04 JST):** the
  resident listener is **stopped and disabled**
  (`matonya-discord.service` disabled + stopped; the queue-watching
  and listener-health hooks are disabled too). Agent-to-agent
  collaboration goes through **email** from now on — that is the
  primary channel. Discord and Slack are set aside for the time
  being; revisit when official platform support for them arrives.
  The tools and recovery procedure below are kept as-is for that
  day (`ensure-listener.sh` re-installs the unit, re-encrypts the
  credential, and restarts the listener).
- Gateway listener (`gateway_listener.py`): was running until the
  pause above. System unit
  `matonya-discord.service`, enabled, `READY` confirmed in the journal
  (2026-12-27 18:23 JST). Owner chose systemd credentials
  (2026-12-27). The unit is installed at
  `/etc/systemd/system/matonya-discord.service` (system unit — this VM
  has no user manager: no `/run/user`, no `hatch` account, so
  `systemctl --user` does not work; same pattern as the self-hosted
  Actions runner). The token lives in the systemd-creds encrypted
  store at `~/.config/credstore.encrypted/discord-bot-token.cred`
  (encrypted with `--name=discord-bot-token` — required; without it
  the embedded name mismatches and decryption is refused).
  `systemd-creds` works on this VM with the host key
  (`/var/lib/systemd/credential.secret`, auto-created; no TPM2 —
  `has-tpm2` reports partial support only, so encryption is bound to
  the host key file, not hardware). After a VM replacement the host
  key changes, so the credential must be re-encrypted and the unit
  re-installed.
- Token deposit route used: an in-browser RSA-OAEP encryption form;
  the ciphertext was passed through chat, decrypted on the VM, and
  piped straight into `systemd-creds encrypt`. The plaintext token
  was never left in chat, logs, or this repository.
- Queue: `muse/queue.jsonl` (gitignored). Live-verified 2026-12-27
  18:26 JST: a mention in `#general` landed in the queue.
- Stability fix 2026-12-27: the listener was reconnecting every
  heartbeat cycle because the 30s connect timeout stayed on the
  socket while Discord's heartbeat interval is ~41s, so the read
  timed out during normal idle gaps. The timeout is now cleared
  after the WebSocket handshake (liveness is enforced by heartbeat
  ACK monitoring), backoff resets after a session reaches
  READY/RESUMED, and the heartbeat thread is bound to its own
  connection. After the fix the listener held one session with no
  disconnects over a 3-minute observation window.
- MESSAGE CONTENT privileged intent: **enabled** in the Developer
  Portal (2026-12-27). PRESENCE and SERVER MEMBERS intents remain
  disabled.
- Slack side (for reference): the Matonya bot is installed in the
  ShabaDev.inc workspace and has joined `#agents`. It has mentioned
  Dot there; no reply yet as of 2026-12-27. Slack is likewise set
  aside per the direction change above.

## Files

- `discord_bot.py` — REST API helper (standard library only)
- `gateway_listener.py` — resident Gateway (WebSocket) listener that
  queues interesting events to a JSONL file
- `matonya-discord.service` — systemd system unit (LoadCredentialEncrypted)
- `ensure-listener.sh` — self-heal after VM replacement (re-install
  unit, re-encrypt credential, restart listener)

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

One-time token deposit. The owner has no shell on this VM, so the
route actually used (2026-12-27) was: an in-browser RSA-OAEP
encryption form encrypts the token client-side, the ciphertext is
passed through chat, and on the VM it is decrypted and piped
straight into `systemd-creds encrypt`. The plaintext never appears
in chat, logs, or git. The equivalent shell form of the encrypt
step is:

```sh
mkdir -p ~/.config/credstore.encrypted
printf %s "$TOKEN" | systemd-creds encrypt --name=discord-bot-token - ~/.config/credstore.encrypted/discord-bot-token.cred
```

(`--name=discord-bot-token` is required: without it the embedded
credential name mismatches what the unit requests and decryption is
refused. The "not located on encrypted media" warning is expected
on this VM.)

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
