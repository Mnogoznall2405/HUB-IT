"""stand_client.py — live-stand integration for production-chain benchmark runs.

FU-1 migration support: the benchmark measures the production-compatible chain
(shim -> HUB Gateway -> upstream, real MCP tool catalog) instead of the V0
direct-upstream approximation. This module provides:

- login(): session token acquisition through the real auth endpoint;
- mint_grant(): assistant grant issuance through the real grant endpoint;
- fetch_live_catalog(): real MCP tools/list capture in fixture-catalog shape,
  replacing the stale prod_mcp_tools.json snapshot.

Security posture: credentials come from the environment or an env file, never
hardcoded, never logged. The stand backend may share production data sources —
this module performs ONLY read-only/auth endpoints; benchmark tool execution
stays fixture-backed by design (no production writes).
"""
from __future__ import annotations

import json
import urllib.error
import urllib.request


def _post_json(url: str, payload: dict, bearer: str | None = None,
               accept: str = 'application/json', timeout: float = 30.0) -> tuple[int, dict, bytes]:
    data = json.dumps(payload).encode('utf-8')
    req = urllib.request.Request(url, data=data, method='POST')
    req.add_header('content-type', 'application/json')
    req.add_header('accept', accept)
    if bearer:
        req.add_header('authorization', 'Bearer ' + bearer)
    try:
        resp = urllib.request.urlopen(req, timeout=timeout)
        return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as exc:
        return exc.code, dict(exc.headers or {}), exc.read()


def login(stand_base: str, username: str, password: str) -> str:
    """Real /api/v1/auth/login — returns the access token or raises with detail."""
    status, _headers, body = _post_json(
        stand_base.rstrip('/') + '/api/v1/auth/login',
        {'username': username, 'password': password},
    )
    if status != 200:
        raise RuntimeError('stand login failed: HTTP %s — %s' % (status, body[:200].decode('utf-8', errors='replace')))
    payload = json.loads(body.decode('utf-8'))
    token = payload.get('access_token')
    if not token:
        raise RuntimeError('stand login: no access_token in response (2fa or policy?)')
    return token


def mint_grant(stand_base: str, access_token: str, ttl_seconds: int | None = None) -> str:
    """POST /api/v1/assistant/grant with the session bearer — returns the grant token."""
    payload: dict = {}
    if ttl_seconds:
        payload['ttl_seconds'] = ttl_seconds
    status, _headers, body = _post_json(
        stand_base.rstrip('/') + '/api/v1/assistant/grant', payload, bearer=access_token)
    if status != 200:
        raise RuntimeError('grant issuance failed: HTTP %s — %s' % (status, body[:200].decode('utf-8', errors='replace')))
    data = json.loads(body.decode('utf-8'))
    grant = data.get('grant') or data.get('token')
    if not grant:
        raise RuntimeError('grant issuance: unexpected response shape %s' % sorted(data.keys()))
    return grant


def _parse_mcp_response(headers: dict, body: bytes) -> dict:
    """MCP streamable-HTTP answers either JSON or an SSE stream carrying one JSON-RPC message."""
    ctype = ''
    for k, v in headers.items():
        if k.lower() == 'content-type':
            ctype = v
            break
    text = body.decode('utf-8', errors='replace')
    if 'event-stream' in ctype or text.startswith('event:') or '\ndata:' in text:
        for line in text.splitlines():
            if line.startswith('data:'):
                chunk = line[5:].strip()
                if chunk and chunk != '[DONE]':
                    return json.loads(chunk)
        raise RuntimeError('MCP SSE response carried no data frame')
    return json.loads(text)


def mcp_rpc(stand_base: str, grant: str, method: str, params: dict | None = None,
            rpc_id: int = 1, timeout: float = 30.0) -> dict:
    status, headers, body = _post_json(
        stand_base.rstrip('/') + '/api/v1/assistant/mcp',
        {'jsonrpc': '2.0', 'id': rpc_id, 'method': method, 'params': params or {}},
        bearer=grant,
        accept='application/json, text/event-stream',
        timeout=timeout,
    )
    if status != 200:
        raise RuntimeError('MCP %s failed: HTTP %s — %s' % (method, status, body[:200].decode('utf-8', errors='replace')))
    return _parse_mcp_response(headers, body)


def fetch_live_catalog(stand_base: str, grant: str) -> list[dict]:
    """Real tools/list from the live backend MCP endpoint, reshaped to fixture-catalog entries.

    The fixture server serves only name/description/inputSchema/annotations on the wire and
    dispatches by wire name, so the capture needs no tool_id reversal — entries are drop-in.
    """
    mcp_rpc(stand_base, grant, 'initialize', {
        'protocolVersion': '2024-11-05',
        'capabilities': {},
        'clientInfo': {'name': 'benchmark-catalog-capture', 'version': '1.0'},
    }, rpc_id=1)
    reply = mcp_rpc(stand_base, grant, 'tools/list', {}, rpc_id=2, timeout=60.0)
    tools = ((reply.get('result') or {}).get('tools')) or []
    entries = []
    for tool in tools:
        entries.append({
            'name': tool.get('name'),
            'description': tool.get('description') or '',
            'inputSchema': tool.get('inputSchema') or {'type': 'object'},
            'annotations': tool.get('annotations') or {},
        })
    if not entries:
        raise RuntimeError('live catalog capture returned zero tools')
    return entries


class StandSession:
    """Grant lifecycle for a benchmark batch: mint once, re-mint before server TTL expiry.

    Grant TTL is server-configured (default 3600s, clamped 60..14400) and not
    client-negotiable, so long batches need refresh. Re-minting uses the same session
    token — the production desktop does the same through its own renewal flow.
    """

    def __init__(self, stand_base: str, access_token: str | None = None,
                 refresh_after_seconds: float = 3000.0, token_factory=None):
        self.stand_base = stand_base.rstrip('/')
        self.access_token = access_token
        # token_factory: zero-arg callable returning a FRESH access token — the durable
        # path for long batches (re-login), since harvested browser tokens rotate silently.
        self._token_factory = token_factory
        self.refresh_after = refresh_after_seconds
        self._grant: str | None = None
        self._minted_at: float = 0.0

    def grant(self) -> str:
        import time
        if self._grant is None or (time.time() - self._minted_at) > self.refresh_after:
            if self._token_factory is not None:
                self.access_token = self._token_factory()
            if not self.access_token:
                raise RuntimeError('stand session has no access token')
            self._grant = mint_grant(self.stand_base, self.access_token)
            self._minted_at = time.time()
        return self._grant
