"""Пробник upload-sessions: реальный detail 403 на парити-бэкенде 18005."""
import json, urllib.request

BASE = "http://127.0.0.1:18005"

def req(method, path, body=None, token=None, ctype="application/json"):
    r = urllib.request.Request(
        BASE + path,
        data=json.dumps(body).encode() if body is not None else None,
        method=method,
        headers={"Content-Type": ctype,
                 "X-Auth-Client": "mobile",
                 "X-Client-Device-ID": "parity-probe-upload"}
        | ({"Authorization": f"Bearer {token}"} if token else {}),
    )
    try:
        with urllib.request.urlopen(r, timeout=30) as resp:
            return resp.status, resp.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()

login = req("POST", "/api/v1/auth/login", {
    "username": "e2e_admin", "password": "e2e-local-admin-pass"},
    ctype="application/json")
print("login:", login[0], login[1][:200])
lj = json.loads(login[1])
token = lj.get("access_token") or lj.get("access") or lj.get("token")

convs = req("GET", "/api/v1/chat/conversations?limit=20", token=token)
data = json.loads(convs[1])
cid = None
for c in data.get("items", []):
    if "IT" in (c.get("title") or ""):
        cid = c["id"]; print("conv:", c["id"], c.get("title"))
print("status convs:", convs[0])

out = req("POST", f"/api/v1/chat/conversations/{cid}/upload-sessions", {
    "body": "", "files": [{"file_name": "attach-test.txt", "mime_type": "text/plain",
                            "size": 25, "original_size": 25,
                            "transfer_encoding": "identity"}]}, token=token)
print("upload-session:", out[0], out[1][:500])
