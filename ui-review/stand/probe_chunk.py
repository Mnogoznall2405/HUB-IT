"""Пробник: PUT чанка в сессию e8ed2498 — смотрим реальный detail ошибки."""
import json, urllib.request

BASE = "http://127.0.0.1:18005"

def req(method, path, body=None, token=None, raw=None):
    r = urllib.request.Request(
        BASE + path,
        data=raw if raw is not None else (json.dumps(body).encode() if body is not None else None),
        method=method,
        headers={"X-Auth-Client": "mobile", "X-Client-Device-ID": "parity-probe-chunk"}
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

SID = "64fcf4dc-bc5b-4537-9156-53d2bf2890e2"
FID = "74343e0d-f9bd-4d6b-8a70-0b215b5120c7"
payload = b"WEB-21 attachment probe!!"  # ровно 25 байт
print("payload len:", len(payload))
out = req("PUT",
          f"/api/v1/chat/upload-sessions/{SID}/files/{FID}/chunks/0?offset=0",
          token=token, raw=payload)
print("chunk:", out[0], out[1][:400])
