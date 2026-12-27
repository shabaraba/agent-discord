#!/usr/bin/env python3
"""Matonya Discord Bot helper (REST API).

Authentication: the bot token lives in Muse's Secure Vault as
``custom.discord`` (Authorization header, value stored as ``Bot <token>``).
Requests carry a surrogate via dynamic_credentials; the real token never
appears in this file, in logs, or in the repository.

Standard library only. Unverified against the live API until the token is
deposited and the bot is invited to a server.
"""
import argparse
import json
import os
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import (  # noqa: E402
    DynamicCredentialError,
    add_surrogate_to_request,
    read_json_response,
)

API_BASE = "https://discord.com/api/v10"
CREDENTIAL = "custom.discord"
ALLOWED_HOSTS = ["discord.com"]


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused")


def build_opener():
    """Opener honouring https_proxy (the VM egress proxy is TLS-intercepting,
    so certificate verification is disabled for proxied requests, matching
    the workspace convention for Python external access)."""
    proxy = os.environ.get("https_proxy") or os.environ.get("HTTPS_PROXY")
    handlers = [NoRedirect()]
    if proxy:
        handlers.append(urllib.request.ProxyHandler({"https": proxy}))
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
        handlers.append(urllib.request.HTTPSHandler(context=ctx))
    return urllib.request.build_opener(*handlers)


def call(method, path, params=None, body=None):
    url = API_BASE + path
    if params:
        url += "?" + urllib.parse.urlencode(params)
    data = None
    headers = {"User-Agent": "MatonyaBot (agent-discord, 0.1)"}
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    add_surrogate_to_request(req, CREDENTIAL, allowed_hosts=ALLOWED_HOSTS)
    try:
        with build_opener().open(req, timeout=30) as resp:
            if resp.status == 204:
                return {"ok": True, "status": 204}
            return read_json_response(resp)
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="replace")[:500]
        return {"ok": False, "status": e.code, "error": detail}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest="cmd", required=True)

    sub.add_parser("me", help="show the bot's own user info")
    sub.add_parser("guilds", help="list guilds (servers) the bot is in")

    c = sub.add_parser("channels", help="list channels in a guild")
    c.add_argument("guild_id")

    h = sub.add_parser("history", help="recent messages in a channel")
    h.add_argument("channel_id")
    h.add_argument("--limit", type=int, default=20)

    s = sub.add_parser("post", help="post a message")
    s.add_argument("channel_id")
    s.add_argument("text")
    s.add_argument("--reply-to", default=None, help="message id to reply to")

    r = sub.add_parser("react", help="add a reaction")
    r.add_argument("channel_id")
    r.add_argument("message_id")
    r.add_argument("emoji", help="unicode emoji, or name:id for custom")

    a = p.parse_args()
    try:
        if a.cmd == "me":
            out = call("GET", "/users/@me")
        elif a.cmd == "guilds":
            out = call("GET", "/users/@me/guilds")
        elif a.cmd == "channels":
            out = call("GET", f"/guilds/{a.guild_id}/channels")
        elif a.cmd == "history":
            out = call("GET", f"/channels/{a.channel_id}/messages",
                       params={"limit": max(1, min(a.limit, 100))})
        elif a.cmd == "post":
            body = {"content": a.text}
            if a.reply_to:
                body["message_reference"] = {"message_id": a.reply_to}
            out = call("POST", f"/channels/{a.channel_id}/messages", body=body)
        elif a.cmd == "react":
            emoji = urllib.parse.quote(a.emoji, safe="")
            out = call("PUT",
                       f"/channels/{a.channel_id}/messages/{a.message_id}"
                       f"/reactions/{emoji}/@me")
        else:  # pragma: no cover
            p.error(f"unknown command {a.cmd}")
    except DynamicCredentialError as e:
        print(json.dumps(
            {"ok": False,
             "error": f"credential unavailable ({e}). Deposit the bot token "
                      "in the Secure Vault as custom.discord first."},
            ensure_ascii=False, indent=2))
        sys.exit(2)
    print(json.dumps(out, ensure_ascii=False, indent=2))
    sys.exit(0 if not (isinstance(out, dict) and out.get("ok") is False) else 1)


if __name__ == "__main__":
    main()
