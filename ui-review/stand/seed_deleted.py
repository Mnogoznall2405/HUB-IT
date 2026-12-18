"""Send a message to the group and delete it — tombstone for WEB-18 menu check."""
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
grp = next(c for c in convs if c.get("title") == "IT-отдел")
msg = call(admin, "POST", f"/chat/conversations/{grp['id']}/messages",
           {"body": "Это сообщение будет удалено — tombstone-проверка меню."})
deleted = call(admin, "DELETE", f"/chat/conversations/{grp['id']}/messages/{msg['id']}")
print(json.dumps({"group": grp["id"], "message": msg["id"],
                  "is_deleted": deleted.get("is_deleted")}, ensure_ascii=False))
