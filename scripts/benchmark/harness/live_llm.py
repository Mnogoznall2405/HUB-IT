"""live_llm.py — passthrough to the real provider for live benchmark measurement.

V0 approximation (documented in evidence ledger): the harness broker forwards completion
calls directly to the OpenCode Go endpoint with the provider key, rewriting the model
alias to the production-resolved DeepSeek id. The production chain (backend gateway
passthrough, grant auth) is bypassed — the LLM-facing payload is byte-identical to what
the gateway would forward, minus any gateway-side transforms (none confirmed; fidelity
audit item). Key is read from the local env file, never logged or committed.
"""
from __future__ import annotations
import os

import json
import urllib.request
import urllib.error


def read_key(env_path: str, key_name: str = 'OPENCODE_GO_API_KEY') -> str:
    for line in open(env_path, encoding='utf-8', errors='replace'):
        line = line.strip()
        if line.startswith('#') or '=' not in line:
            continue
        k, v = line.split('=', 1)
        if k.strip() == key_name:
            return v.strip().strip('"').strip("'")
    raise KeyError(f'{key_name} not found in {env_path}')


class LiveLlm:
    """Forwarding handler: shim-shaped gateway URL -> real provider. Rewrites model alias,
    records token usage incl. cache fields for cost/cache measurement."""

    def __init__(self, api_key: str, upstream_base: str = 'https://opencode.ai/zen/go/v1',
                 model_map: dict | None = None, extra_headers: dict | None = None):
        self.api_key = api_key
        self.upstream_base = upstream_base.rstrip('/')
        self.model_map = model_map or {'auto': 'deepseek-v4.1-flash', 'fast': 'deepseek-v4.1-flash',
                                       'reasoning': 'deepseek-v4.1-flash', 'vision': 'deepseek-v4.1-flash'}
        # opencode zen/go sits behind Cloudflare bot rules (error 1010 for the default
        # python UA) and requires a session header — one session per episode, matching
        # production semantics where an episode is one user session
        self.extra_headers = dict(extra_headers or {})
        if 'opencode.ai' in self.upstream_base:
            import uuid
            self.extra_headers.setdefault('user-agent', 'opencode/1.0')
            self.extra_headers.setdefault('x-opencode-session', str(uuid.uuid4()))
        self.requests: list[dict] = []
        self.usage_log: list[dict] = []

        # measurement-fidelity experiment channel: when HUB_LLM_SESSION_HEADER=1, inject the
        # stock session-attribution headers the shim strips (patch 0001) — one id per harness
        # process approximates stock per-conversation attribution for parallel=1 validation.
        import uuid as _uuid
        self._probe_session_id = 'harness-' + _uuid.uuid4().hex[:16]

    def __call__(self, method: str, url: str, headers: dict, body: bytes):
        return self.handler(method, url, headers, body)

    def handler(self, method: str, url: str, headers: dict, body: bytes):
        try:
            payload = json.loads(body.decode('utf-8')) if body else {}
        except Exception:
            payload = {}
        orig_model = payload.get('model')
        if orig_model in self.model_map:
            payload['model'] = self.model_map[orig_model]
        upstream_url = self.upstream_base + '/chat/completions'
        data = json.dumps(payload).encode()
        req = urllib.request.Request(upstream_url, data=data, method='POST')
        req.add_header('content-type', 'application/json')
        req.add_header('authorization', 'Bearer ' + self.api_key)
        for hk, hv in self.extra_headers.items():
            req.add_header(hk, hv)
        # forward the shim's genuine opencode client-identity headers, as the production
        # broker does — without them upstream serves a degraded class (stall/403) and
        # every measurement is contaminated by serving-class difference, not model behavior
        inbound = {str(k).lower(): str(v) for k, v in (headers or {}).items()}
        if not hasattr(self, '_logged_headers'):
            self._logged_headers = True
            _dbg('INBOUND-HEADERS %s' % sorted(inbound.keys()))
        skip = {'content-type', 'content-length', 'authorization', 'host', 'connection',
                'transfer-encoding', 'accept-encoding'}
        if not getattr(self, '_hdrs_logged', False):
            self._hdrs_logged = True
            try:
                with open('C:/Temp/auditfix/inbound_headers_%d.json' % os.getpid(), 'w', encoding='utf-8') as hf:
                    import json as _json
                    hf.write(_json.dumps({'inbound': sorted(inbound.keys()), 'pid': os.getpid()}))
            except Exception:
                pass
        for hk, hv in inbound.items():
            if hk in skip:
                continue
            req.add_header(hk, hv)
        if 'user-agent' not in inbound:
            req.add_header('user-agent', 'opencode/1.0')
        if os.environ.get('HUB_LLM_SESSION_HEADER') == '1':
            if 'x-opencode-session' not in inbound:
                req.add_header('x-opencode-session', self._probe_session_id)
            if 'x-opencode-session-id' not in inbound:
                req.add_header('x-opencode-session-id', self._probe_session_id)
        if payload.get('stream'):
            req.add_header('accept', 'text/event-stream')
        rec = {'model_sent': payload['model'], 'alias': orig_model, 'stream': bool(payload.get('stream')),
               'messages': len(payload.get('messages', [])), 'tools': len(payload.get('tools') or []),
               'request_bytes': len(data)}
        self.requests.append(rec)
        if len(data) > 60000 and not getattr(self, '_body_dumped', False):
            self._body_dumped = True
            try:
                with open('C:/Temp/auditfix/last_request_body_%d.json' % os.getpid(), 'wb') as bf:
                    bf.write(data)
            except Exception:
                pass
        _dbg('REQ model=%s stream=%s bytes=%s' % (rec['model_sent'], rec['stream'], rec['request_bytes']))
        try:
            resp = urllib.request.urlopen(req, timeout=300)
            status = resp.status
            resp_headers = dict(resp.headers)
            _dbg('RESP status=%s' % status)
        except urllib.error.HTTPError as exc:
            # error bodies are small — buffer them whole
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
            _dbg('NONSTREAM bytes=%s' % len(resp_body))
            usage = _extract_usage(resp_body)
            if usage:
                rec['usage'] = usage
                self.usage_log.append(usage)
            return status, {'content-type': ctype}, [resp_body]

        # streaming path: forward upstream bytes incrementally — the shim cancels
        # egress streams after ~30s without data, so buffering the whole completion
        # corrupts measurements for long generations (observed as EgressCancel + session failure)
        #
        # usage-accounting fix (program requirement): the shim stops consuming after the
        # finish_reason chunk, so a pull-driven reader never reaches the trailing usage chunk.
        # Decouple upstream reading from downstream consumption: a daemon thread always drains
        # the socket to EOF into a queue; the generator merely forwards whatever was drained.
        import queue as _queue
        import threading as _threading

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
                        if len(buf) < 20000:
                            _dbg('CHUNK %s bytes' % len(chunk))
                        q.put(bytes(chunk))
                except Exception:
                    pass
                finally:
                    _dbg('DRAIN-EOF total_bytes=%d' % len(buf))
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
                    # no timeout-based truncation: upstream stalls must surface to the core as
                    # silence (production-faithful — the core's chunkTimeout/retry handles them);
                    # the drain's own socket timeout guarantees eventual DONE.
                    item = q.get()
                    if item is DONE:
                        break
                    yield item
            finally:
                # consumer (shim) stopped early — keep draining in background so usage
                # extraction still completes; the daemon thread owns the socket now.
                pass
        return status, {'content-type': ctype}, gen()


def _dbg(msg):
    import time, threading
    try:
        with open('C:/Temp/auditfix/livellm_debug.log', 'a', encoding='utf-8') as fh:
            fh.write('%.2f [%s] %s\n' % (time.time(), threading.current_thread().name, msg))
    except Exception:
        pass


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
            for ch in obj.get('choices') or []:
                if isinstance(ch.get('usage'), dict):
                    usage = ch['usage']
        if usage is None and text.strip().startswith('{'):
            obj = json.loads(text)
            usage = obj.get('usage')
        return usage
    except Exception:
        return None
