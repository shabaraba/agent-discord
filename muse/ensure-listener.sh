#!/usr/bin/env bash
# Self-heal the Matonya Discord Gateway listener after VM replacement.
# VM replacement wipes /etc/systemd/system and the systemd-creds host key,
# but $HOME persists: the RSA-encrypted token ciphertext and private key
# live in muse/.local/ (gitignored), so re-encryption needs no user input.
set -euo pipefail
cd "$(dirname "$0")"

if systemctl is-active --quiet matonya-discord 2>/dev/null; then
  echo "listener already active"
  exit 0
fi

cp matonya-discord.service /etc/systemd/system/
systemctl daemon-reload
mkdir -p "$HOME/.config/credstore.encrypted"
base64 -d .local/token-ciphertext.b64 \
  | openssl pkeyutl -decrypt -inkey .local/token-key.pem \
      -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 \
  | systemd-creds encrypt --name=discord-bot-token - \
      "$HOME/.config/credstore.encrypted/discord-bot-token.cred"
systemctl enable --now matonya-discord
sleep 8
systemctl is-active matonya-discord
journalctl -u matonya-discord -n 3 --no-pager
