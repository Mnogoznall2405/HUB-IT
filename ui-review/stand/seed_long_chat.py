"""Seed a long conversation for WEB-11 history paging (local backend 18001).

Creates group "E2E Длинная лента" with 145 messages of varying length so the
three history pages have different heights; last message is a marker text.

Usage:  python ui-review/stand/seed_long_chat.py [base_url]
"""
from __future__ import annotations

import json
import sys
import urllib.request

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:18001"
API = BASE.rstrip("/") + "/api/v1"


def login(username: str, password: str) -> urllib.request.OpenerDirector:
    req = urllib.request.Request(
        API + "/auth/login",
        data=json.dumps({"username": username, "password": password}).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor())
    with opener.open(req, timeout=30) as resp:
        json.loads(resp.read())
    return opener


def call(opener, method: str, path: str, payload=None):
    req = urllib.request.Request(
        API + path,
        data=json.dumps(payload).encode() if payload is not None else None,
        headers={"Content-Type": "application/json"},
        method=method,
    )
    with opener.open(req, timeout=30) as resp:
        return json.loads(resp.read())


def main() -> None:
    admin = login("e2e_admin", "e2e-local-admin-pass")
    user = login("e2e_user", "e2e-local-user-pass")

    users = call(admin, "GET", "/chat/users")["items"]
    by_name = {u["username"]: u for u in users}
    uid_user = by_name["e2e_user"]["id"]

    grp = call(admin, "POST", "/chat/conversations/group",
               {"title": "E2E Длинная лента", "member_user_ids": [uid_user]})
    gid = grp["id"]

    senders = [admin, user]
    filler = ("Текст для наполнения ленты: проверяем автоподгрузку страниц, "
              "якорь видимого сообщения и повтор после сбоя. ")
    for i in range(145):
        who = senders[i % 2]
        # Разная длина строки → разная высота строк и страниц.
        body = f"Сообщение {i + 1:03d}. " + filler * (1 + (i % 3))
        call(who, "POST", f"/chat/conversations/{gid}/messages", {"body": body})

    call(admin, "POST", f"/chat/conversations/{gid}/messages",
         {"body": "МАРКЕР КОНЦА ИСТОРИИ: самое новое сообщение."})
    print(json.dumps({"group": gid}, ensure_ascii=False))


if __name__ == "__main__":
    main()
