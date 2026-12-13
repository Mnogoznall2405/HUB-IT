"""shim_runner.py — benchmark harness core: boot the production pipe-shim under a Python broker.

Replicates the desktop broker contract (PipeFrameCodec protocol v2) exactly:
  wire: [u32le length = 5 + len(payload)][u8 type][u32le streamId][payload]

The harness broker role gives complete observability: every LLM completion call and every
MCP call passes through the egress channel and is captured here — tokens, cache fields,
latency, arguments — the measurement foundation for the whole program.
"""
from __future__ import annotations

import base64
import json
import os
import queue
import struct
import subprocess
import threading
import time
import urllib.request
import urllib.error

# frame types (PipeFrameType enum, desktop/Hub.AgentIsolation/PipeFrameCodec.cs)
INIT, READY, REQUEST = 0x01, 0x02, 0x03
RESPONSE_START, RESPONSE_DATA, RESPONSE_END = 0x04, 0x05, 0x06
CANCEL, SHUTDOWN, ERROR = 0x07, 0x08, 0x09
EGRESS_REQUEST_START, EGRESS_REQUEST_DATA, EGRESS_REQUEST_END = 0x0A, 0x0B, 0x0C
EGRESS_RESPONSE_START, EGRESS_RESPONSE_DATA, EGRESS_RESPONSE_END = 0x0D, 0x0E, 0x0F
EGRESS_ERROR, EGRESS_CANCEL = 0x10, 0x11

MAX_FRAME = 1024 * 1024

FRAME_NAMES = {
    0x01: 'Init', 0x02: 'Ready', 0x03: 'Request', 0x04: 'ResponseStart', 0x05: 'ResponseData',
    0x06: 'ResponseEnd', 0x07: 'Cancel', 0x08: 'Shutdown', 0x09: 'Error',
    0x0A: 'EgressRequestStart', 0x0B: 'EgressRequestData', 0x0C: 'EgressRequestEnd',
    0x0D: 'EgressResponseStart', 0x0E: 'EgressResponseData', 0x0F: 'EgressResponseEnd',
    0x10: 'EgressError', 0x11: 'EgressCancel',
}


def encode_frame(ftype: int, stream_id: int, payload: bytes) -> bytes:
    length = 5 + len(payload)
    if length > MAX_FRAME:
        raise ValueError('frame too large')
    return struct.pack('<IBI', length, ftype, stream_id) + payload


class FrameReader:
    """Incremental parser for length-prefixed frames from a binary stream."""

    def __init__(self):
        self.buf = bytearray()

    def feed(self, data: bytes) -> list[tuple[int, int, bytes]]:
        self.buf.extend(data)
        out = []
        while True:
            if len(self.buf) < 4:
                break
            (length,) = struct.unpack('<I', self.buf[:4])
            if length < 5 or length > MAX_FRAME:
                raise ValueError(f'invalid frame length {length}')
            if len(self.buf) < 4 + length:
                break
            ftype = self.buf[4]
            stream_id = struct.unpack('<I', self.buf[5:9])[0]
            payload = bytes(self.buf[9:4 + length])
            out.append((ftype, stream_id, payload))
            del self.buf[:4 + length]
        return out


class Capture:
    """JSONL capture of everything observable: frames, egress, LLM usage."""

    def __init__(self, path: str):
        self.path = path
        self._lock = threading.Lock()
        self._fh = open(path, 'a', encoding='utf-8')

    def event(self, kind: str, **fields):
        rec = {'t': round(time.time(), 3), 'kind': kind, **fields}
        with self._lock:
            self._fh.write(json.dumps(rec, ensure_ascii=False, default=str) + '\n')
            self._fh.flush()

    def close(self):
        with self._lock:
            self._fh.close()


class ShimProcess:
    def __init__(self, runtime_dir: str, workspace: str, capture: Capture, extra_env: dict | None = None,
                 *, persistent_sqlite: bool = False):
        self.runtime_dir = runtime_dir
        self.workspace = workspace
        self.capture = capture
        os.makedirs(workspace, exist_ok=True)
        env = {
            'HOME': workspace,
            'USERPROFILE': workspace,
            'TEMP': os.path.join(workspace, 'tmp'),
            'TMP': os.path.join(workspace, 'tmp'),
            'XDG_CACHE_HOME': os.path.join(workspace, '.cache'),
            'XDG_CONFIG_HOME': os.path.join(workspace, '.config'),
            'XDG_DATA_HOME': os.path.join(workspace, '.local', 'share'),
            'XDG_STATE_HOME': os.path.join(workspace, '.local', 'state'),
            'PATH': os.environ.get('PATH', ''),
            'SYSTEMROOT': os.environ.get('SYSTEMROOT', r'C:\Windows'),
            'SYSTEMDRIVE': os.environ.get('SYSTEMDRIVE', 'C:'),
        }
        os.makedirs(env['TEMP'], exist_ok=True)
        if extra_env:
            env.update(extra_env)
        bun = os.path.join(runtime_dir, 'bun.exe')
        shim = os.path.join(runtime_dir, 'pipe-shim.js')
        args = [bun, shim]
        if persistent_sqlite:
            args.append('--persistent-sqlite')
        self.proc = subprocess.Popen(
            args,
            cwd=workspace, env=env,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        self._reader = FrameReader()
        self._frames: queue.Queue = queue.Queue()
        self._stderr_lines: queue.Queue = queue.Queue()
        self._closed = False
        self._t_out = threading.Thread(target=self._pump_stdout, daemon=True)
        self._t_err = threading.Thread(target=self._pump_stderr, daemon=True)
        self._t_out.start()
        self._t_err.start()

    def _pump_stdout(self):
        try:
            while not self._closed:
                chunk = self.proc.stdout.read1(65536) if hasattr(self.proc.stdout, 'read1') else self.proc.stdout.read(65536)
                if not chunk:
                    break
                for frame in self._reader.feed(chunk):
                    self._frames.put(frame)
        except Exception as exc:  # process death ends the pump
            self._frames.put((ERROR, 0, json.dumps({'code': 'harness-pump-error', 'message': str(exc)}).encode()))
        finally:
            self._frames.put(None)  # EOF sentinel

    def _pump_stderr(self):
        try:
            for line in iter(self.proc.stderr.readline, b''):
                text = line.decode('utf-8', errors='replace').rstrip()
                self._stderr_lines.put(text)
                self.capture.event('shim_stderr', line=text[:2000])
        except Exception:
            pass

    def write_frame(self, ftype: int, stream_id: int, payload: bytes):
        try:
            self.proc.stdin.write(encode_frame(ftype, stream_id, payload))
            self.proc.stdin.flush()
        except (BrokenPipeError, OSError):
            # shim exited (or is exiting) while broker threads still drain in-flight
            # egress responses — a benign shutdown race, not a measurement event
            pass

    def read_frame(self, timeout: float = 30.0):
        return self._frames.get(timeout=timeout)

    def stderr_text(self) -> str:
        lines = []
        while not self._stderr_lines.empty():
            lines.append(self._stderr_lines.get())
        return '\n'.join(lines)

    def shutdown(self):
        try:
            if self.proc.poll() is None:
                # Protocol v2 requires an empty control frame, not a JSON object.
                self.write_frame(SHUTDOWN, 0, b'')
                self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            if self.proc.poll() is None:
                self.proc.kill()
                self.proc.wait(timeout=5)
        finally:
            self._closed = True
            self._t_out.join(timeout=1)
            self._t_err.join(timeout=1)


def default_production_instructions() -> str:
    """Full production instructions (BuildInstructionsMarkdown port) — the exact
    content the desktop writes to agent-instructions.md for a real employee session.
    Benchmark episodes run with a fixture employee block so personalization-dependent
    behavior (self-tool rules) is exercised as in production."""
    try:
        from harness.final_instructions import build_final_instructions
    except ModuleNotFoundError:
        from final_instructions import build_final_instructions
    return build_final_instructions(
        display_name='Тестов Тест Тестович',
        username='bench_user',
        position='Специалист',
        department='Отдел тестирования',
    )


PRODUCTION_BUILD_PROMPT = (
    'Use docs tools to read every user attachment under input/, including text files and PDF files '
    'with a text layer. For generated Word and Excel documents use output/<filename>, with ASCII letters, '
    'digits, hyphens or underscores in the filename stem and a lowercase .docx or .xlsx extension. '
    'Validate the document. The interface renders generated files as download cards automatically; '
    'do not add manual download links. Never include an absolute file path.'
)


def build_config(gateway_base_url: str, mcp_url: str, model_alias: str = 'auto',
                 include_docs_mcp: bool = True, extra_model_aliases: list[str] | None = None,
                 build_prompt: str | None = None, instructions_path: str | None = None) -> str:
    """Replicate OpenCodeAssistantRuntimeFactory config shape (desktop source of truth).
    `build_prompt` overrides the production agents.build.prompt — the V1 experiment channel."""
    aliases = [model_alias] + [a for a in (extra_model_aliases or []) if a != model_alias]
    # metadata equivalence with canonical deepseek-v4.1-flash (models.dev) through stock
    # v2.4.5 schema fields — restores limits/cost/modalities/reasoning variants that the
    # models.dev-disabled chain lacks; variants carry reasoning effort as stock body overlays
    canonical = {
        'capabilities': {
            'tools': True, 'input': ['text', 'image'], 'output': ['text'], 'temperature': True,
            # stock path: configured reasoning replaces base variants via Variant.resolve;
            # the openai-compatible protocol maps effort -> settings.reasoningEffort -> wire
            # reasoning_effort. No explicit variants arrays needed (UPSTREAM_FIRST_AUDIT.md).
            'reasoning': {'supported': True, 'effort': ['low', 'high', 'max']},
        },
        'compatibility': {'reasoningField': 'reasoning_content'},
        'limit': {'context': 1_000_000, 'output': 384_000},
        'cost': [{'input': 0.5714, 'output': 2.2857, 'cache': {'read': 0.0114, 'write': 0}}],
        # stock activation path: model settings overlay -> options.reasoningEffort ->
        # wire reasoning_effort (openai-chat.ts). Variant refs are unselectable via config.
        'settings': {'reasoningEffort': os.environ.get('HUB_REASONING_EFFORT', 'max')},
    }
    models = {a: dict(canonical) for a in aliases}
    servers = {
        'hub': {
            'type': 'remote',
            'url': mcp_url,
            'oauth': False,
            'protocol': 'legacy',
            'codemode': False,
        },
    }
    if include_docs_mcp:
        servers['docs'] = {
            'type': 'local',
            'command': ['Hub.AgentTools.exe', '--workspace', '.'],
            'cwd': '.',
            'codemode': False,
            'protocol': 'legacy',
        }
    config = {
        'update': 'disable',
        'share': 'disabled',
        'automations': True,
        'snapshots': False,
        'plugins': [],
        'websearch': False,
        'mcp': {
            'timeout': {'startup': 20_000, 'catalog': 10_000, 'execution': 120_000},
            'servers': servers,
        },
        'model': 'hub/' + model_alias,
        'default_agent': 'build',
        'experimental': {'subagent_depth': 1},
        'media': {'image': {'auto_resize': True, 'max_width': 1600, 'max_height': 1600, 'max_base64_bytes': 1_700_000}},
        'agents': {
            'build': {
                'mode': 'primary',
                'description': 'HUB assistant with corporate and workspace document tools.',
            },
            'plan': {'mode': 'primary', 'description': 'HUB planning assistant.'},
            'general': {'mode': 'subagent'},
            'explore': {'mode': 'subagent'},
        },
        'providers': {
            'hub': {
                'package': '@opencode/ai/providers/openai-compatible',
                'settings': dict(
                    {
                        'baseURL': gateway_base_url,
                        'apiKey': 'broker-injected-placeholder',
                    },
                    **({} if os.environ.get('HUB_STOCK_TIMEOUTS') == '1' else {
                        'headerTimeout': 30_000,
                        'chunkTimeout': 120_000,
                    }),
                ),
                'models': models,
            },
        },
        'permissions': [
            {'action': 'shell', 'resource': '*', 'effect': 'deny'},
            {'action': 'edit', 'resource': '*', 'effect': 'deny'},
            {'action': 'webfetch', 'resource': '*', 'effect': 'deny'},
            {'action': 'websearch', 'resource': '*', 'effect': 'deny'},
            {'action': 'external_directory', 'resource': '*', 'effect': 'deny'},
            {'action': 'subagent', 'resource': '*', 'effect': 'allow'},
            {'action': 'question', 'resource': '*', 'effect': 'allow'},
        ],
        'policies': [
            {'action': 'plugin.use', 'resource': '*', 'effect': 'deny'},
            {'action': 'mcp.use', 'resource': '*', 'effect': 'deny'},
            {'action': 'skill.use', 'resource': '*', 'effect': 'deny'},
            {'action': 'websearch.use', 'resource': '*', 'effect': 'deny'},
            {'action': 'integration.connect', 'resource': '*', 'effect': 'deny'},
            {'action': 'integration.use', 'resource': '*', 'effect': 'deny'},
            {'action': 'integration.use', 'resource': 'hub', 'effect': 'allow'},
            {'action': 'integration.use', 'resource': 'exa', 'effect': 'deny'},
            {'action': 'websearch.use', 'resource': 'exa', 'effect': 'deny'},
            {'action': 'provider.use', 'resource': 'opencode', 'effect': 'deny'},
            {'action': 'provider.use', 'resource': 'hub', 'effect': 'allow'},
            {'action': 'mcp.use', 'resource': 'hub', 'effect': 'allow'},
            {'action': 'mcp.use', 'resource': 'docs', 'effect': 'allow'},
        ],
    }
    # stock config `instructions` entries are explicit requests, active even when
    # discovery scopes are disabled by the shim boot (config plugin/instruction.ts) —
    # the stock-blessed path for carrying workspace instructions in our chain
    if instructions_path:
        config['instructions'] = [instructions_path]
    return json.dumps(config)


class HarnessBroker:
    """Serves the shim's egress requests. Routes LLM calls to a mock or real provider,
    MCP calls to fixture servers, logs everything to capture."""

    def __init__(self, capture: Capture, llm_handler=None, mcp_handler=None):
        self.capture = capture
        self.llm_handler = llm_handler      # callable(method,url,headers,body) -> (status, headers, body_iterable)
        self.mcp_handler = mcp_handler      # same, or None to pass through
        self.egress_log: list[dict] = []

    def handle_egress(self, shim: ShimProcess, stream_id: int, start_payload: dict, body: bytes):
        url = start_payload['url']
        method = start_payload['method']
        headers = {k: v for k, v in (start_payload.get('headers') or [])}
        rec = {'url': url, 'method': method, 'request_bytes': len(body), 't': time.time()}
        self.capture.event('egress_request', url=url, method=method, bytes=len(body),
                           body_preview=body[:400].decode('utf-8', errors='replace'))
        try:
            if self.llm_handler and '/llm/' in url:
                status, resp_headers, resp_body = self.llm_handler(method, url, headers, body)
            elif self.mcp_handler and '/mcp' in url:
                status, resp_headers, resp_body = self.mcp_handler(method, url, headers, body)
            else:
                status, resp_headers, resp_body = self._passthrough(method, url, headers, body)
        except Exception as exc:
            self.capture.event('egress_error', url=url, error=str(exc))
            payload = json.dumps({'code': 'harness-egress-error', 'message': str(exc)[:500]}).encode()
            shim.write_frame(EGRESS_ERROR, stream_id, payload)
            return
        rec['status'] = status
        self.egress_log.append(rec)
        hdr_list = [[k, v] for k, v in resp_headers.items()]
        start = json.dumps({'status': status, 'statusText': '', 'headers': hdr_list}).encode()
        shim.write_frame(EGRESS_RESPONSE_START, stream_id, start)
        write_seconds = 0.0
        chunks = 0
        started = time.monotonic()
        for chunk in resp_body:
            if chunk:
                before_write = time.monotonic()
                shim.write_frame(EGRESS_RESPONSE_DATA, stream_id, chunk)
                write_seconds += time.monotonic() - before_write
                chunks += 1
        shim.write_frame(EGRESS_RESPONSE_END, stream_id, b'')
        self.capture.event('egress_response', url=url, status=status, chunks=chunks,
                           relay_seconds=time.monotonic() - started, write_seconds=write_seconds)

    def _passthrough(self, method, url, headers, body):
        req = urllib.request.Request(url, data=body if body else None, method=method)
        for k, v in headers.items():
            if k.lower() not in ('host', 'content-length', 'connection'):
                req.add_header(k, v)
        try:
            resp = urllib.request.urlopen(req, timeout=120)
            return resp.status, dict(resp.headers), [resp.read()]
        except urllib.error.HTTPError as exc:
            return exc.code, dict(exc.headers or {}), [exc.read()]


class ShimSession:
    """One benchmark episode: shim process + broker + API correlation."""

    def __init__(self, runtime_dir: str, workspace: str, capture: Capture,
                 gateway_base_url: str, mcp_url: str, broker: HarnessBroker,
                 model_alias: str = 'auto', include_docs_mcp: bool = True,
                 build_prompt: str | None = None, *, persistent_sqlite: bool = False):
        self.capture = capture
        self.broker = broker
        self.shim = ShimProcess(runtime_dir, workspace, capture, persistent_sqlite=persistent_sqlite)
        effective_prompt = build_prompt or default_production_instructions()
        instr_path = None
        if effective_prompt:
            # Episode-local instruction file: never write into the shared runtime dir —
            # it may be a production/stand artifact in use elsewhere; parallel trials would race.
            instr_dir = os.path.join(workspace, 'tmp', 'opencode')
            os.makedirs(instr_dir, exist_ok=True)
            instr_path = os.path.join(instr_dir, 'agent-instructions.md').replace('\\', '/')
            with open(instr_path, 'w', encoding='utf-8') as _fh:
                _fh.write(effective_prompt + '\n')
        self.config_json = build_config(gateway_base_url, mcp_url, model_alias, include_docs_mcp,
                                        build_prompt=build_prompt, instructions_path=instr_path)
        self._next_stream = 1
        self._api_responses: dict[int, dict] = {}
        self._egress_pending: dict[int, dict] = {}
        self._egress_bodies: dict[int, bytearray] = {}
        self._ready = False

    def start(self, timeout: float = 30.0):
        env_allowlist = ['HOME', 'USERPROFILE', 'TEMP', 'TMP', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME']
        init = json.dumps({'version': 2, 'envAllowlist': env_allowlist, 'config': json.loads(self.config_json)}).encode()
        self.shim.write_frame(INIT, 0, init)
        deadline = time.time() + timeout
        while time.time() < deadline:
            frame = self.shim.read_frame(timeout=max(0.5, deadline - time.time()))
            if frame is None:
                raise RuntimeError('shim EOF during init. stderr: ' + self.shim.stderr_text()[:2000])
            ftype, stream_id, payload = frame
            if ftype == READY:
                self._ready = True
                self.capture.event('shim_ready')
                return
            if ftype == ERROR:
                raise RuntimeError('shim init error: ' + payload.decode('utf-8', errors='replace'))
            self._dispatch(frame)
        raise RuntimeError('shim init timeout. stderr: ' + self.shim.stderr_text()[:2000])

    def _dispatch(self, frame):
        ftype, stream_id, payload = frame
        name = FRAME_NAMES.get(ftype, hex(ftype))
        if ftype == RESPONSE_START:
            meta = json.loads(payload.decode())
            self._api_responses.setdefault(stream_id, {'meta': meta, 'body': bytearray(), 'done': False})
        elif ftype == RESPONSE_DATA:
            if stream_id in self._api_responses:
                self._api_responses[stream_id]['body'].extend(payload)
        elif ftype == RESPONSE_END:
            if stream_id in self._api_responses:
                self._api_responses[stream_id]['done'] = True
        elif ftype == EGRESS_REQUEST_START:
            self._egress_pending[stream_id] = json.loads(payload.decode())
            self._egress_bodies[stream_id] = bytearray()
        elif ftype == EGRESS_REQUEST_DATA:
            self._egress_bodies.setdefault(stream_id, bytearray()).extend(payload)
        elif ftype == EGRESS_REQUEST_END:
            start = self._egress_pending.pop(stream_id, None)
            body = bytes(self._egress_bodies.pop(stream_id, bytearray()))
            if start is not None:
                threading.Thread(target=self.broker.handle_egress,
                                 args=(self.shim, stream_id, start, body), daemon=True).start()
        elif ftype == ERROR:
            self.capture.event('shim_error_frame', payload=payload.decode('utf-8', errors='replace')[:1000])
        else:
            self.capture.event('shim_frame', type=name, stream=stream_id, bytes=len(payload))

    def pump(self, timeout: float = 0.5):
        """Process pending frames for a while."""
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                frame = self.shim.read_frame(timeout=max(0.05, deadline - time.time()))
            except queue.Empty:
                return
            if frame is None:
                return
            self._dispatch(frame)

    def api_request(self, method: str, path: str, body: dict | bytes | None = None,
                    headers: dict | None = None, timeout: float = 60.0) -> tuple[int, dict, bytes]:
        stream_id = self._next_stream
        self._next_stream += 1
        payload = {
            'method': method,
            'path': path,
            'headers': dict(headers or {}),
        }
        if body is not None:
            raw = body if isinstance(body, bytes) else json.dumps(body).encode()
            payload['bodyBase64'] = base64.b64encode(raw).decode()
        self.shim.write_frame(REQUEST, stream_id, json.dumps(payload).encode())
        deadline = time.time() + timeout
        while time.time() < deadline:
            resp = self._api_responses.get(stream_id)
            if resp and resp['done']:
                return resp['meta'].get('status', 0), resp['meta'], bytes(resp['body'])
            try:
                frame = self.shim.read_frame(timeout=max(0.1, deadline - time.time()))
            except queue.Empty:
                break
            if frame is None:
                raise RuntimeError('shim EOF during api request')
            self._dispatch(frame)
        resp = self._api_responses.get(stream_id)
        if resp:
            return resp['meta'].get('status', 0), resp['meta'], bytes(resp['body'])
        raise TimeoutError(f'api request {method} {path} timed out')

    def shutdown(self):
        self.shim.shutdown()
