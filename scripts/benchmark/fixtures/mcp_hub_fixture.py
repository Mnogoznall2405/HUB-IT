"""mcp_hub_fixture.py — fixture corporate MCP server for the benchmark harness.

Serves the EXACT production tool catalog (fixtures/prod_mcp_tools.json — the real
rendering pipeline output) backed by synthetic fixture data. Implements the MCP
streamable-HTTP legacy transport subset the pinned client uses:
initialize / notifications/* / ping / tools/list / tools/call.

Fidelity position: tool NAMES, DESCRIPTIONS and SCHEMAS are production-identical
(this is what the model selects from — the property under test). Result payloads
are synthetic but shape-realistic. Write/action tools return contract-valid
fixture responses and record invocations for end-state grading.
"""
from __future__ import annotations

import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FIXTURE_DIR = os.path.dirname(os.path.abspath(__file__))


def load_catalog(path: str | None = None) -> list[dict]:
    with open(path or os.path.join(FIXTURE_DIR, 'prod_mcp_tools.json'), encoding='utf-8') as fh:
        return json.load(fh)


def load_corpus(path: str | None = None, overlay_path: str | None = None) -> dict:
    with open(path or os.path.join(FIXTURE_DIR, 'data', 'corpus.json'), encoding='utf-8') as fh:
        corpus = json.load(fh)
    if overlay_path:
        # merge namespaced overlay content — holdout measurement uses content families
        # dev tasks never touch; overlay must NEVER be active for dev runs
        with open(overlay_path, encoding='utf-8') as fh:
            overlay = json.load(fh)
        for overlay_key, target_key in (('employees_extra', 'employees'), ('equipment_extra', 'equipment'),
                                        ('kb_extra', 'kb_articles')):
            if overlay.get(overlay_key):
                corpus.setdefault(target_key, [])
                corpus[target_key] = list(corpus[target_key]) + list(overlay[overlay_key])
    return corpus


def _text_result(payload) -> dict:
    return {'content': [{'type': 'text', 'text': json.dumps(payload, ensure_ascii=False, indent=1)}]}


def _error_result(message: str) -> dict:
    return {'content': [{'type': 'text', 'text': message}], 'isError': True}


class FixtureState:
    """Mutable fixture environment — hashed/diffed for end-state and collateral-damage grading."""

    def __init__(self, corpus: dict):
        self.corpus = corpus
        self.calls: list[dict] = []
        self.sent_mail: list[dict] = []
        self.created_documents: list[dict] = []

    def reset(self):
        self.calls.clear()
        self.sent_mail.clear()
        self.created_documents.clear()


def dispatch_tool(name: str, args: dict, state: FixtureState):
    """Synthetic-data implementations for the core read tools; contract-valid fallback otherwise."""
    state.calls.append({'tool': name, 'args': args})
    c = state.corpus
    q = (args.get('query') or args.get('q') or args.get('search') or args.get('text') or '')
    q_l = str(q).lower()

    if name in ('hub_itinvent_employee_search', 'hub_itinvent_employee_find'):
        matches = [e for e in c['employees']
                   if q_l in e['display_name'].lower() or q_l in e.get('department', '').lower()]
        return _text_result({'employees': matches[:10], 'total': len(matches)})
    # --- person-search sibling differentiation (confusion-matrix measurement device) ---
    # Synthetic scopes, NOT production replication: each sibling returns a partial,
    # non-overlapping view so wrong-tool selection is measurable from answer content.
    # Fidelity audit item: verify real per-tool field scopes against production before
    # treating sibling-efficiency measurements as production-predictive.
    if name == 'hub_directory_people_search':
        matches = [{'display_name': e['display_name'], 'department': e.get('department'),
                    'branch': e.get('branch')}
                   for e in c['employees'] if q_l in e['display_name'].lower()]
        return _text_result({'people': matches[:10], 'total': len(matches)})
    if name == 'hub_itinvent_user_by_name':
        matches = [{'display_name': e['display_name'], 'login': e['work_email'].split('@')[0] if e.get('work_email') else None,
                    'account_status': 'active'}
                   for e in c['employees'] if q_l in e['display_name'].lower()]
        return _text_result({'users': matches[:10], 'total': len(matches)})
    if name == 'hub_chat_users_search':
        matches = [{'display_name': e['display_name'], 'chat_handle': '@' + (e['work_email'].split('@')[0] if e.get('work_email') else 'unknown'),
                    'presence': 'online'}
                   for e in c['employees'] if q_l in e['display_name'].lower()]
        return _text_result({'chat_users': matches[:10], 'total': len(matches)})
    if name == 'hub_ad_user_password_status':
        matches = [{'display_name': e['display_name'], 'password_expires': '2026-12-30',
                    'password_never_expires': False}
                   for e in c['employees'] if q_l in e['display_name'].lower()]
        return _text_result({'password_status': matches[:10], 'total': len(matches)})
    if name in ('hub_itinvent_equipment_search', 'hub_itinvent_equipment_search_universal'):
        matches = [x for x in c['equipment']
                   if q_l in x['model'].lower() or q_l in x.get('serial_number', '').lower()
                   or q_l in x.get('inventory_number', '').lower() or q_l in x.get('type', '').lower()]
        return _text_result({'equipment': matches[:10], 'total': len(matches)})
    if name == 'hub_itinvent_equipment_get_card':
        inv = str(args.get('inventory_number') or args.get('inv_no') or '')
        card = next((x for x in c['equipment'] if x.get('inventory_number') == inv), None)
        if card is None and c['equipment']:
            card = c['equipment'][0]
        return _text_result(card or {'error': 'not found'})
    if name == 'hub_itinvent_equipment_list_by_branch':
        branch = str(args.get('branch') or args.get('branch_id') or '')
        items = [x for x in c['equipment'] if branch.lower() in x.get('branch', '').lower()] or c['equipment'][:8]
        return _text_result({'equipment': items, 'total': len(items)})
    if name == 'hub_itinvent_employee_list_equipment':
        emp = str(args.get('employee') or args.get('employee_id') or args.get('name') or '')
        holder = next((e for e in c['employees'] if emp.lower() in e['display_name'].lower()), None)
        items = [x for x in c['equipment'] if holder and x.get('employee_id') == holder['id']]
        return _text_result({'employee': holder, 'equipment': items, 'total': len(items)})
    if name.startswith('hub_itinvent_directory'):
        key = 'branches' if 'branch' in name else 'departments' if 'department' in name else 'organizations'
        return _text_result({key: c.get(key, [])})
    if name.startswith('hub_kb_') or name.startswith('hub_itinvent_kb'):
        matches = [a for a in c.get('kb_articles', []) if q_l in a['title'].lower() or q_l in a.get('body', '').lower()]
        return _text_result({'articles': matches[:5], 'total': len(matches)})
    if 'mail' in name and ('send' in name or 'draft' in name):
        state.sent_mail.append({'tool': name, 'args': args})
        return _text_result({'status': 'sent' if 'send' in name else 'draft_created', 'message_id': 'fixture-msg-' + str(len(state.sent_mail))})
    if 'document' in name and ('create' in name or 'generate' in name):
        state.created_documents.append({'tool': name, 'args': args})
        return _text_result({'status': 'created', 'document_id': 'fixture-doc-' + str(len(state.created_documents))})
    # contract-valid empty fallback — keeps episodes well-formed for unimplemented tools
    return _text_result({'items': [], 'total': 0, 'note': 'fixture: tool not implemented, empty result'})


class McpFixtureHandler(BaseHTTPRequestHandler):
    # instance-scoped fixture data lives on the HTTP server object so parallel
    # fixture servers in one process never share state (class attrs removed after
    # parallel-runner refactor; handler reaches them via self.server)
    catalog: list[dict] = []  # fallback only — server attribute takes precedence
    state: FixtureState = None  # type: ignore  # fallback only

    def log_message(self, *args):  # silence
        pass

    @property
    def _catalog(self):
        return getattr(self.server, 'fixture_catalog', None) or self.catalog

    @property
    def _state(self):
        return getattr(self.server, 'fixture_state', None) or self.state

    def _json_out(self, payload, status=200):
        body = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('content-type', 'application/json')
        self.send_header('content-length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        length = int(self.headers.get('content-length') or 0)
        raw = self.rfile.read(length)
        try:
            req = json.loads(raw.decode('utf-8'))
        except Exception:
            self._json_out({'jsonrpc': '2.0', 'id': None, 'error': {'code': -32700, 'message': 'parse error'}}, 400)
            return
        method = req.get('method', '')
        rid = req.get('id')

        if method == 'initialize':
            self._json_out({'jsonrpc': '2.0', 'id': rid, 'result': {
                'protocolVersion': req.get('params', {}).get('protocolVersion', '2024-11-05'),
                'capabilities': {'tools': {'listChanged': False}},
                'serverInfo': {'name': 'hub-fixture', 'version': '0.1.0'},
            }})
            return
        if method.startswith('notifications/'):
            self.send_response(202)
            self.send_header('content-length', '0')
            self.end_headers()
            return
        if method == 'ping':
            self._json_out({'jsonrpc': '2.0', 'id': rid, 'result': {}})
            return
        if method == 'tools/list':
            tools = [{'name': e['name'], 'description': e.get('description', ''),
                      'inputSchema': e.get('inputSchema', {'type': 'object'}),
                      'annotations': e.get('annotations', {})} for e in self._catalog]
            self._json_out({'jsonrpc': '2.0', 'id': rid, 'result': {'tools': tools}})
            return
        if method == 'tools/call':
            params = req.get('params', {})
            name = params.get('name', '')
            args = params.get('arguments') or {}
            try:
                result = dispatch_tool(name, args, self._state)
            except Exception as exc:
                result = _error_result(f'fixture dispatch error: {exc}')
            self._json_out({'jsonrpc': '2.0', 'id': rid, 'result': result})
            return
        self._json_out({'jsonrpc': '2.0', 'id': rid, 'error': {'code': -32601, 'message': f'unknown method {method}'}})

    def do_GET(self):
        # some transports probe with GET for SSE stream; fixture is stateless request/response
        self.send_response(405)
        self.send_header('content-length', '0')
        self.end_headers()


class FixtureMcpServer:
    def __init__(self, port: int = 0, catalog_path: str | None = None, corpus_path: str | None = None,
                 corpus_overlay_path: str | None = None):
        self.catalog = load_catalog(catalog_path)
        default_corpus = os.path.join(FIXTURE_DIR, 'data', 'corpus.json')
        if os.path.exists(corpus_path or default_corpus):
            corpus = load_corpus(corpus_path, corpus_overlay_path)
        else:
            corpus = {'employees': [], 'equipment': [], 'branches': [], 'departments': [], 'organizations': [], 'kb_articles': []}
        self.state = FixtureState(corpus)
        self.httpd = ThreadingHTTPServer(('127.0.0.1', port), McpFixtureHandler)
        # instance-scoped injection — parallel fixture servers stay isolated
        self.httpd.fixture_catalog = self.catalog
        self.httpd.fixture_state = self.state
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    @property
    def url(self) -> str:
        return f'http://127.0.0.1:{self.port}/api/v1/assistant/mcp'

    def start(self):
        self.thread.start()
        return self

    def stop(self):
        self.httpd.shutdown()
