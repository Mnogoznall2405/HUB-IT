"""gateway_llm.py — production-chain LLM forwarding for the benchmark harness (FU-1).

Replaces the V0 direct-upstream approximation: the shim's completion calls are forwarded
to the stand HUB Gateway (assistant grant auth, server-side model resolution, memory
injection, rate limits — the real production chain) instead of opencode zen/go directly.

Key fidelity differences from live_llm.LiveLlm:
- the model alias is forwarded UNCHANGED (the gateway resolves aliases server-side —
  rewriting here would bypass production resolution logic);
- auth is the assistant grant bearer, not the provider key (the provider key never
  touches the harness);
- headers follow the production egress contract (content-type/accept/user-agent only).

Streaming machinery mirrors live_llm: upstream is drained by a daemon thread so usage
extraction completes even when the shim stops consuming after finish_reason.
"""
from __future__ import annotations

import json
import queue as _queue
import threading as _threading
import urllib.error
import urllib.request


class GatewayLlm:
    """Forwarding handler: shim-shaped gateway URL -> stand HUB Gateway with grant auth."""

    def __init__(self, grant: str, stand_base: str = 'http://127.0.0.1:18081'):
        self.grant = grant
        self.upstream_url = stand_base.rstrip('/') + '/api/v1/assistant/llm/v1/chat/completions'
        self.requests: list[dict] = []
        self.usage_log: list[dict] = []

    def __call__(self, method: str, url: str, headers: dict, body: bytes):
        return self.handler(method, url, headers, body)

    def handler(self, method: str, url: str, headers: dict, body: bytes):
        try:
            payload = json.loads(body.decode('utf-8'))
        except Exception:
            return 400, {'content-type': 'application/json'}, [b'{"error":"bad json"}']

        orig_model = payload.get('model', 'auto')
        # NO alias rewrite — the gateway resolves aliases server-side (production fidelity).
        data = json.dumps(payload).encode('utf-8')
        req = urllib.request.Request(self.upstream_url, data=data, method='POST')
        req.add_header('content-type', 'application/json')
        req.add_header('authorization', 'Bearer ' + self.grant)
        # production egress contract: only content-type/accept/user-agent cross the broker.
        inbound = {str(k).lower(): str(v) for k, v in (headers or {}).items()}
        req.add_header('user-agent', inbound.get('user-agent', 'opencode/1.0'))
        if payload.get('stream'):
            req.add_header('accept', 'text/event-stream')

        rec = {'model_sent': payload.get('model'), 'alias': orig_model,
               'stream': bool(payload.get('stream')),
               'messages': len(payload.get('messages', [])), 'tools': len(payload.get('tools') or []),
               'request_bytes': len(data)}
        self.requests.append(rec)
        try:
            resp = urllib.request.urlopen(req, timeout=900)
            status = resp.status
            resp_headers = dict(resp.headers)
        except urllib.error.HTTPError as exc:
            err_body = exc.read()
            rec['error'] = err_body[:300].decode('utf-8', errors='replace')
            rec['status'] = exc.code
            rec['response_bytes'] = len(err_body)
            return exc.code, {'content-type': 'application/json'}, [err_body]
        rec['status'] = status
        ctype = resp_headers.get('content-type') or resp_headers.get('Content-Type') or 'text/event-stream'
        streaming = bool(payload.get('stream')) and 'event-stream' in ctype
        if not streaming:
            resp_body = resp.read()
            rec['response_bytes'] = len(resp_body)
            usage = _extract_usage(resp_body)
            if usage:
                rec['usage'] = usage
                self.usage_log.append(usage)
            return status, {'content-type': ctype}, [resp_body]

        # streaming path — see live_llm for the rationale: decouple upstream draining from
        # downstream consumption so usage extraction survives the shim's early finish_reason stop.
        def gen():
            buf = bytearray()
            q = _queue.Queue()
            DONE = object()

            def drain():
                try:
                    while True:
                        chunk = resp.read1(8192)
                        if not chunk:
                            break
                        buf.extend(chunk)
                        q.put(bytes(chunk))
                except Exception:
                    pass
                finally:
                    q.put(DONE)
                    try:
                        resp.close()
                    except Exception:
                        pass
                    rec['response_bytes'] = len(buf)
                    usage = _extract_usage(bytes(buf))
                    rec['truncated'] = usage is None
                    if usage:
                        rec['usage'] = usage
                        self.usage_log.append(usage)

            th = _threading.Thread(target=drain, daemon=True)
            th.start()
            try:
                while True:
                    item = q.get()
                    if item is DONE:
                        break
                    yield item
            finally:
                pass
        return status, {'content-type': ctype}, gen()


def _extract_usage(body: bytes) -> dict | None:
    try:
        text = body.decode('utf-8', errors='replace')
        usage = None
        for line in text.splitlines():
            if not line.startswith('data: ') or line.strip() == 'data: [DONE]':
                continue
            try:
                obj = json.loads(line[6:])
            except Exception:
                continue
            if obj.get('usage'):
                usage = obj['usage']
        if usage:
            return usage
        # non-stream single JSON body
        try:
            obj = json.loads(text)
            return obj.get('usage')
        except Exception:
            return None
    except Exception:
        return None
