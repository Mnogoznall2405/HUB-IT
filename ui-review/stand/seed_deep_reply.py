"""Post a reply to the OLDEST message of the long ribbon — deep anchor for WEB-18."""
import json
import sys
import urllib.request

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:18005"
API = BASE.rstrip("/") + "/api/v1"


def login(username, password):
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


def call(opener, method, path, payload=None):
    req = urllib.request.Request(
        API + path,
        data=json.dumps(payload).encode() if payload is not None else None,
        headers={"Content-Type": "application/json"},
        method=method,
    )
    with opener.open(req, timeout=30) as resp:
        return json.loads(resp.read())


admin = login("e2e_admin", "e2e-local-admin-pass")
convs = call(admin, "GET", "/chat/conversations")["items"]
ribbon = next(c for c in convs if "Длинная" in (c.get("title") or ""))
cid = ribbon["id"]

# Идём по страницам к самому старому сообщению.
page = call(admin, "GET", f"/chat/conversations/{cid}/messages?limit=40")
oldest = None
seen = 0
while True:
    items = page.get("items") or []
    seen += len(items)
    if items:
        oldest = items[0]  # список отсортирован по возрастанию — первый самый старый
    cursor = page.get("older_cursor_message_id")
    has_older = page.get("has_older")
    if not has_older or not cursor or not items:
        break
    page = call(admin, "GET",
                f"/chat/conversations/{cid}/messages?limit=40&before_message_id={cursor}")

print(f"scanned {seen} messages; oldest={oldest['id']}: {oldest.get('body', '')[:60]}")

reply = call(admin, "POST", f"/chat/conversations/{cid}/messages",
             {"body": "Ответ на самое старое сообщение ленты — проверка глубокого якоря.",
              "reply_to_message_id": oldest["id"]})
print(json.dumps({"reply_id": reply["id"], "target_id": oldest["id"]}, ensure_ascii=False))
