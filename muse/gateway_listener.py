#!/usr/bin/env python3
"""Matonya Discord Gateway listener (resident process).

Connects to the Discord Gateway over WebSocket, identifies, heartbeats,
resumes when possible, and appends interesting MESSAGE_CREATE events
(mentions of the bot, DMs, watched channels) as JSON lines to a local
queue file. The bot's own messages are ignored. A separate consumer
(Muse polling the queue) decides how to reply; this process never posts.

Standard library only: a minimal WebSocket client (RFC 6455) is included
below, including HTTP CONNECT proxy support via https_proxy.

TOKEN HANDLING -- READ BEFORE RUNNING
-------------------------------------
The Secure Vault surrogate used by discord_bot.py only replaces the
credential inside HTTPS request headers. The Gateway Identify payload
carries the token inside the WebSocket message body, so the surrogate
cannot be used here, and gateway.discord.gg is not a registered host.

Therefore this listener reads the token from a systemd credential
($CREDENTIALS_DIRECTORY/discord-bot-token, injected via
LoadCredentialEncrypted=) or, as a fallback, the DISCORD_BOT_TOKEN
environment variable. Never commit a token, and never put one in this
repository. See README.md for the setup procedure.

Verified against the live Gateway on 2026-12-27 (READY, mention queued).
"""
import argparse
import base64
import hashlib
import json
import os
import socket
import ssl
import struct
import sys
import threading
import time
import urllib.parse

GATEWAY_HOST = "gateway.discord.gg"
GATEWAY_PATH = "/?v=10&encoding=json"

# Intents: GUILDS | GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT
# MESSAGE_CONTENT is privileged: enable it in the Developer Portal
# (Bot -> Privileged Gateway Intents). No application needed under
# 100 servers.
INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15)

OP_DISPATCH = 0
OP_HEARTBEAT = 1
OP_IDENTIFY = 2
OP_RESUME = 6
OP_RECONNECT = 7
OP_INVALID_SESSION = 9
OP_HELLO = 10
OP_HEARTBEAT_ACK = 11


# --------------------------------------------------------------------------
# Minimal WebSocket client (client frames masked, text/binary, ping/pong)
# --------------------------------------------------------------------------
class WebSocket:
    def __init__(self, host, path, timeout=30):
        self.sock = self._connect(host, timeout)
        self.buf = b""
        self._send_lock = threading.Lock()
        self._handshake(host, path)
        # The connect timeout must not leak into the session: Discord's
        # heartbeat interval (~41s) is longer than a typical connect
        # timeout, so a leftover socket timeout fires during normal idle
        # gaps between heartbeat ACKs and forces a reconnect every cycle.
        # Liveness is enforced by heartbeat ACK monitoring instead, which
        # closes the socket if an ACK is missed.
        self.sock.settimeout(None)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)

    @staticmethod
    def _connect(host, timeout):
        proxy = os.environ.get("https_proxy") or os.environ.get("HTTPS_PROXY")
        if proxy:
            p = urllib.parse.urlparse(proxy)
            raw = socket.create_connection((p.hostname, p.port or 3128), timeout)
            req = (f"CONNECT {host}:443 HTTP/1.1\r\n"
                   f"Host: {host}:443\r\n\r\n").encode()
            raw.sendall(req)
            resp = b""
            while b"\r\n\r\n" not in resp:
                chunk = raw.recv(4096)
                if not chunk:
                    raise ConnectionError("proxy closed during CONNECT")
                resp += chunk
            if b" 200 " not in resp.split(b"\r\n", 1)[0]:
                raise ConnectionError(
                    f"proxy CONNECT failed: {resp.splitlines()[0]!r}")
            # Egress proxy is TLS-intercepting; skip verification to match
            # the workspace convention for Python external access.
            ctx = ssl.create_default_context()
            ctx.check_hostname = False
            ctx.verify_mode = ssl.CERT_NONE
        else:
            raw = socket.create_connection((host, 443), timeout)
            ctx = ssl.create_default_context()
        return ctx.wrap_socket(raw, server_hostname=host)

    def _handshake(self, host, path):
        key = base64.b64encode(os.urandom(16)).decode()
        req = (f"GET {path} HTTP/1.1\r\nHost: {host}\r\n"
               "Upgrade: websocket\r\nConnection: Upgrade\r\n"
               f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n"
               "User-Agent: MatonyaBot (agent-discord, 0.1)\r\n\r\n")
        self.sock.sendall(req.encode())
        resp = b""
        while b"\r\n\r\n" not in resp:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise ConnectionError("closed during handshake")
            resp += chunk
        head, _, rest = resp.partition(b"\r\n\r\n")
        if b" 101 " not in head.split(b"\r\n", 1)[0]:
            raise ConnectionError(
                f"handshake failed: {head.splitlines()[0]!r}")
        expect = base64.b64encode(hashlib.sha1(
            (key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest())
        if expect.decode() not in head.decode("iso-8859-1"):
            raise ConnectionError("bad Sec-WebSocket-Accept")
        self.buf = rest

    def _read_exact(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise ConnectionError("connection closed")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def send_frame(self, opcode, payload=b""):
        if isinstance(payload, str):
            payload = payload.encode()
        mask = os.urandom(4)
        header = bytes([0x80 | opcode])
        ln = len(payload)
        if ln < 126:
            header += bytes([0x80 | ln])
        elif ln < 65536:
            header += bytes([0x80 | 126]) + struct.pack(">H", ln)
        else:
            header += bytes([0x80 | 127]) + struct.pack(">Q", ln)
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        with self._send_lock:
            self.sock.sendall(header + mask + masked)

    def send_text(self, text):
        self.send_frame(0x1, text)

    def recv_message(self):
        """Return (opcode, payload bytes) for a complete data message.
        Handles fragmentation and ping/close internally."""
        data = b""
        msg_opcode = None
        while True:
            b0, b1 = self._read_exact(2)
            fin = b0 & 0x80
            opcode = b0 & 0x0F
            masked = b1 & 0x80
            ln = b1 & 0x7F
            if ln == 126:
                ln = struct.unpack(">H", self._read_exact(2))[0]
            elif ln == 127:
                ln = struct.unpack(">Q", self._read_exact(8))[0]
            mask = self._read_exact(4) if masked else None
            payload = self._read_exact(ln) if ln else b""
            if mask:
                payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
            if opcode == 0x9:      # ping -> pong
                self.send_frame(0xA, payload)
                continue
            if opcode == 0xA:      # pong
                continue
            if opcode == 0x8:      # close
                code = struct.unpack(">H", payload[:2])[0] if len(payload) >= 2 else 1005
                raise ConnectionError(f"gateway closed connection, code={code}")
            if opcode != 0x0:
                msg_opcode = opcode
            data += payload
            if fin:
                return msg_opcode, data

    def close(self):
        try:
            self.send_frame(0x8)
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass


# --------------------------------------------------------------------------
# Gateway session
# --------------------------------------------------------------------------
class Listener:
    def __init__(self, token, queue_path, watch_channels):
        self.token = token
        self.queue_path = queue_path
        self.watch_channels = set(watch_channels)
        self.ws = None
        self.seq = None
        self.session_id = None
        self.resume_url = None
        self.bot_user_id = None
        self.heartbeat_interval = None
        self.ack_received = True
        self.stop = threading.Event()
        self.session_established = False

    def log(self, msg):
        print(f"[{time.strftime('%Y-%m-%dT%H:%M:%S')}] {msg}",
              file=sys.stderr, flush=True)

    def enqueue(self, record):
        record["received_at"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        with open(self.queue_path, "a", encoding="utf-8") as f:
            f.write(json.dumps(record, ensure_ascii=False) + "\n")

    def send_json(self, payload):
        self.ws.send_text(json.dumps(payload))

    def heartbeat_loop(self, ws, stop):
        # Bound to one connection (ws/stop captured), so a thread from a
        # dead session can never heartbeat or close its successor.
        while not stop.wait(self.heartbeat_interval / 1000.0):
            if not self.ack_received:
                self.log("heartbeat ACK missed; reconnecting")
                try:
                    ws.sock.close()
                except OSError:
                    pass
                return
            self.ack_received = False
            try:
                ws.send_text(json.dumps({"op": OP_HEARTBEAT, "d": self.seq}))
            except OSError:
                return

    def identify(self):
        self.send_json({
            "op": OP_IDENTIFY,
            "d": {
                "token": self.token,
                "intents": INTENTS,
                "properties": {"os": "linux", "browser": "matonya",
                               "device": "matonya"},
            },
        })

    def resume(self):
        self.send_json({
            "op": OP_RESUME,
            "d": {"token": self.token, "session_id": self.session_id,
                  "seq": self.seq},
        })

    def handle_message_create(self, msg):
        author = msg.get("author") or {}
        if self.bot_user_id and author.get("id") == self.bot_user_id:
            return  # ignore our own messages
        mentions = [m.get("id") for m in msg.get("mentions") or []]
        is_dm = not msg.get("guild_id")
        mentioned = self.bot_user_id in mentions
        watched = msg.get("channel_id") in self.watch_channels
        if not (mentioned or is_dm or watched):
            return
        self.enqueue({
            "type": "message_create",
            "reason": ("mention" if mentioned else
                       "dm" if is_dm else "watched_channel"),
            "message_id": msg.get("id"),
            "channel_id": msg.get("channel_id"),
            "guild_id": msg.get("guild_id"),
            "author_id": author.get("id"),
            "author_username": author.get("username"),
            "author_is_bot": bool(author.get("bot")),
            "content": msg.get("content"),
            "timestamp": msg.get("timestamp"),
        })
        self.log(f"queued message {msg.get('id')} "
                 f"(mention={mentioned} dm={is_dm} watched={watched})")

    def run_once(self, resume=False):
        host, path = GATEWAY_HOST, GATEWAY_PATH
        if resume and self.resume_url:
            u = urllib.parse.urlparse(self.resume_url)
            host = u.hostname or host
            path = (u.path or "/") + "?v=10&encoding=json"
        self.ws = WebSocket(host, path)
        self.ack_received = True
        self.session_established = False
        stop = threading.Event()
        self.stop = stop
        try:
            while True:
                _, payload = self.ws.recv_message()
                event = json.loads(payload.decode("utf-8"))
                op, data, seq, name = (event.get("op"), event.get("d"),
                                       event.get("s"), event.get("t"))
                if seq is not None:
                    self.seq = seq
                if op == OP_HELLO:
                    self.heartbeat_interval = data["heartbeat_interval"]
                    threading.Thread(
                        target=self.heartbeat_loop,
                        args=(self.ws, stop), daemon=True).start()
                    if resume and self.session_id:
                        self.resume()
                    else:
                        self.identify()
                elif op == OP_HEARTBEAT_ACK:
                    self.ack_received = True
                elif op == OP_HEARTBEAT:
                    self.send_json({"op": OP_HEARTBEAT, "d": self.seq})
                elif op == OP_RECONNECT:
                    raise ConnectionError("gateway asked to reconnect")
                elif op == OP_INVALID_SESSION:
                    if not data:  # not resumable
                        self.session_id = None
                        self.seq = None
                    raise ConnectionError("invalid session")
                elif op == OP_DISPATCH:
                    if name == "READY":
                        self.session_id = data.get("session_id")
                        self.resume_url = data.get("resume_gateway_url")
                        self.bot_user_id = (data.get("user") or {}).get("id")
                        self.session_established = True
                        self.log(f"READY as bot user {self.bot_user_id}")
                    elif name == "RESUMED":
                        self.session_established = True
                        self.log("RESUMED")
                    elif name == "MESSAGE_CREATE":
                        self.handle_message_create(data)
        finally:
            stop.set()
            self.ws.close()

    def run_forever(self):
        backoff = 1
        resume = False
        while True:
            try:
                self.run_once(resume=resume)
                resume = bool(self.session_id)
                backoff = 1
            except (ConnectionError, OSError, ValueError) as e:
                # A session that reached READY/RESUMED was healthy; do not
                # let backoff from earlier failures keep growing across
                # successful sessions.
                if self.session_established:
                    backoff = 1
                self.log(f"disconnected: {e}; retry in {backoff}s")
                resume = bool(self.session_id)
                time.sleep(backoff)
                backoff = min(backoff * 2, 60)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--queue", default=os.path.expanduser(
        "~/workspace/agent-discord/muse/queue.jsonl"),
        help="JSONL queue file for received events")
    p.add_argument("--watch-channel", action="append", default=[],
                   help="channel id to record all messages from (repeatable)")
    a = p.parse_args()

    token = ""
    cred_dir = os.environ.get("CREDENTIALS_DIRECTORY", "")
    if cred_dir:
        cred_path = os.path.join(cred_dir, "discord-bot-token")
        try:
            with open(cred_path, encoding="utf-8") as f:
                token = f.read().strip()
        except OSError:
            pass
    if not token:
        token = os.environ.get("DISCORD_BOT_TOKEN", "").strip()
    if token.startswith("Bot "):
        token = token[4:].strip()
    if not token:
        print("No token: neither $CREDENTIALS_DIRECTORY/discord-bot-token "
              "nor DISCORD_BOT_TOKEN is set. See README.md; never commit "
              "the token.", file=sys.stderr)
        sys.exit(2)
    os.makedirs(os.path.dirname(os.path.abspath(a.queue)), exist_ok=True)
    Listener(token, a.queue, a.watch_channel).run_forever()


if __name__ == "__main__":
    main()
