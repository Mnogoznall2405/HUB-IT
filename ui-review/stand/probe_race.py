"""Пробник гонки: create → chunk без паузы. Если os.replace ловит лок
свежего manifest.json — будет 403 как у WPF."""
import json, urllib.request

BASE = "http://127.0.0.1:18005"

def req(method, path, body=None, token=None, raw=None):
    r = urllib.request.Request(
        BASE + path,
        data=raw if raw is not None else (json.dumps(body).encode() if body is not None else None),
        method=method,
        headers={"X-Auth-Client": "mobile", "X-Client-Device-ID": "parity-probe-race"}
        | ({"Content-Type": "application/json"} if raw is None else {})
        | ({"Authorization": f"Bearer {token}"} if token else {}),
    )
    try:
        with urllib.request.urlopen(r, timeout=30) as resp:
            return resp.status, resp.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()

login = req("POST", "/api/v1/auth/login",
            {"username": "e2e_admin", "password": "e2e-local-admin-pass"})
token = json.loads(login[1])["access_token"]

for attempt in range(3):
    convs = req("GET", "/api/v1/chat/conversations?limit=20", token=token)
    cid = next(c["id"] for c in json.loads(convs[1])["items"] if "IT" in (c.get("title") or ""))
    s = req("POST", f"/api/v1/chat/conversations/{cid}/upload-sessions",
            {"body": "", "files": [{"file_name": "race.txt", "mime_type": "text/plain",
                                     "size": 25, "original_size": 25,
                                     "transfer_encoding": "identity"}]}, token=token)
    sess = json.loads(s[1])
    sid = sess["session_id"]; fid = sess["files"][0]["file_id"]
    out = req("PUT",
              f"/api/v1/chat/upload-sessions/{sid}/files/{fid}/chunks/0?offset=0",
              token=token, raw=b"WEB-21 attachment probe!!")
    print(f"attempt {attempt}: session={sid[:8]} chunk={out[0]} {out[1][:160]}")
