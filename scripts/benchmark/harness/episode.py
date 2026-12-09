"""episode.py — run one benchmark task episode against the production shim stack.

An episode = fresh workspace + fresh fixture state + one user prompt (Russian) +
pump-until-idle + complete capture. Deterministic-first grading happens in score.py;
this module only produces faithful evidence.
"""
from __future__ import annotations

import json
import os
import shutil
import time

from shim_runner import ShimSession, HarnessBroker, Capture


class EpisodeResult:
    def __init__(self):
        self.messages: list[dict] = []
        self.tool_calls: list[dict] = []
        self.llm_requests: list[dict] = []
        self.egress_log: list[dict] = []
        self.workspace_files: list[str] = []
        self.output_files: list[str] = []
        self.wall_seconds: float = 0.0
        self.idle_outcome: str | None = None
        self.timed_out: bool = False
        self.error: str | None = None
        self.final_assistant_text: str = ''
        self.capture_path: str = ''
        self.session_id: str = ''
        self.workspace: str = ''


def _extract_messages(items: list[dict]) -> tuple[list[dict], str, str | None]:
    """Normalize message list; return (messages, final_assistant_text, idle_outcome)."""
    final_text = ''
    idle_outcome = None
    for it in items:
        if it.get('type') == 'idle':
            idle_outcome = it.get('outcome')
    assistants = [it for it in items if it.get('type') == 'assistant']
    if assistants:
        # messages are order=desc — first assistant is latest
        content = assistants[0].get('content') or []
        parts = [c.get('text', '') for c in content if isinstance(c, dict) and c.get('type') == 'text']
        final_text = '\n'.join(parts)
    return items, final_text, idle_outcome


def run_episode(task: dict, runtime_dir: str, workspace_root: str, capture_dir: str,
                gateway_base_url: str, mcp_server, broker: HarnessBroker,
                llm_handler=None, model_alias: str = 'auto', include_docs_mcp: bool = True,
                timeout_seconds: int = 240, variant: str = 'v0',
                build_prompt: str | None = None) -> EpisodeResult:
    """Run one episode. `task` is a parsed task spec; `mcp_server` is a started FixtureMcpServer."""
    result = EpisodeResult()
    slug = task.get('id', 'task') + '-' + variant + '-' + str(int(time.time() * 1000) % 10_000_000)
    workspace = os.path.join(workspace_root, slug)
    result.workspace = workspace
    if os.path.exists(workspace):
        shutil.rmtree(workspace, ignore_errors=True)
    os.makedirs(workspace, exist_ok=True)
    os.makedirs(os.path.join(workspace, 'input'), exist_ok=True)
    os.makedirs(os.path.join(workspace, 'output'), exist_ok=True)
    # stock instruction-discovery: workspace AGENTS.md is the canonical OpenCode mechanism
    # for project instructions — carries the production document-handling contract through
    # the stock Instructions subsystem instead of non-existent config fields (category A)
    if build_prompt:
            with open(os.path.join(workspace, 'AGENTS.md'), 'w', encoding='utf-8') as _fh:
                _fh.write(build_prompt + '\n')

    # stage fixture files declared by the task
    for rel, src in (task.get('fixture_files') or {}).items():
        dest = os.path.join(workspace, rel)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        shutil.copyfile(src, dest)

    capture_path = os.path.join(capture_dir, slug + '.jsonl')
    result.capture_path = capture_path
    cap = Capture(capture_path)
    cap.event('episode_start', task=task.get('id'), variant=variant)
    if llm_handler is not None:
        broker.llm_handler = llm_handler

    sess = ShimSession(
        runtime_dir=runtime_dir,
        workspace=workspace,
        capture=cap,
        gateway_base_url=gateway_base_url,
        mcp_url=mcp_server.url,
        broker=broker,
        model_alias=model_alias,
        include_docs_mcp=include_docs_mcp,
        build_prompt=build_prompt,
    )
    started = time.time()
    try:
        sess.start(timeout=30)
        # wait for MCP servers to connect — tools must be registered before the first
        # prompt, otherwise the measurement captures a race artifact instead of behavior
        expected = 2 if include_docs_mcp else 1
        mcp_deadline = time.time() + 45
        connected = 0
        while time.time() < mcp_deadline:
            time.sleep(1.2)
            sess.pump(0.3)
            try:
                st, mt, bd = sess.api_request('GET', '/api/mcp', timeout=8)
                servers = json.loads(bd).get('data') or []
                connected = sum(1 for s in servers if (s.get('status') or {}).get('status') == 'connected')
                if connected >= expected:
                    break
            except Exception:
                pass
        cap.event('mcp_ready', connected=connected, expected=expected)
        status, meta, body = sess.api_request('POST', '/api/session', body={'title': task.get('id', 'bench')}, timeout=15)
        sid = (json.loads(body).get('data') or {}).get('id')
        result.session_id = sid or ''
        if not sid:
            raise RuntimeError('session creation failed: ' + body[:200].decode('utf-8', errors='replace'))

        prompt = task['input_ru']
        status, meta, body = sess.api_request('POST', f'/api/session/{sid}/prompt', body={'text': prompt}, timeout=20)
        if status != 200:
            raise RuntimeError(f'prompt rejected: {status}')

        deadline = time.time() + timeout_seconds
        while time.time() < deadline:
            time.sleep(1.5)
            sess.pump(0.4)
            try:
                status, meta, body = sess.api_request('GET', f'/api/session/{sid}/message?limit=30&order=desc', timeout=10)
                items = json.loads(body).get('data') or []
            except Exception:
                items = []
            if any(it.get('type') == 'idle' for it in items):
                msgs, final_text, outcome = _extract_messages(items)
                result.messages = msgs
                result.final_assistant_text = final_text
                result.idle_outcome = outcome
                break
        else:
            result.timed_out = True
    except Exception as exc:
        result.error = str(exc)[:500]
    finally:
        result.wall_seconds = round(time.time() - started, 2)
        result.egress_log = list(broker.egress_log)
        if hasattr(broker.llm_handler, 'requests'):
            result.llm_requests = list(broker.llm_handler.requests)
        # tool calls: primary source is the fixture server's recorded invocation log;
        # opencode-side message parts are the fallback for non-fixture tools (docs/builtin).
        # message parts carry model-facing names with the server prefix prepended
        # (hub_hub_itinvent_x for fixture tool hub_itinvent_x) and args under state.input —
        # normalize before dedup or every fixture call double-counts (harness bug found
        # in controlled single-call test).
        def _norm_tool_name(n: str) -> str:
            # opencode prepends the server name to every MCP tool: hub_ + hub_itinvent_x
            # (double prefix defect M5) or docs_ + create_xlsx. Strip one server segment
            # to recover the canonical fixture-side name. Builtin tools never carry it.
            for server in ('hub_', 'docs_'):
                if n.startswith(server):
                    return n[len(server):]
            return n
        try:
            for call in getattr(mcp_server.state, 'calls', []) or []:
                result.tool_calls.append({'tool': call.get('tool'), 'args': call.get('args') or {},
                                          'source': 'fixture', 'status': 'completed'})
        except Exception:
            pass
        seen = {(c['tool'], json.dumps(c['args'], sort_keys=True, default=str)) for c in result.tool_calls}
        for it in result.messages:
            if it.get('type') != 'assistant':
                continue
            for part in it.get('content') or []:
                if not isinstance(part, dict):
                    continue
                ptype = part.get('type') or ''
                if 'tool' not in ptype:
                    continue
                raw_name = part.get('name') or part.get('toolName') or (part.get('tool') or {}).get('name')
                if not raw_name:
                    continue
                name = _norm_tool_name(raw_name)
                state = part.get('state') or {}
                args = state.get('input') or part.get('input') or part.get('args') or part.get('arguments') or {}
                if isinstance(args, str):
                    try:
                        args = json.loads(args)
                    except Exception:
                        args = {'_raw': args}
                key = (name, json.dumps(args, sort_keys=True, default=str))
                if key not in seen:
                    result.tool_calls.append({'tool': name, 'args': args, 'source': 'messages',
                                              'status': state.get('status') or 'unknown'})
                    seen.add(key)
        try:
            sess.shutdown()
        except Exception:
            pass
        # inventory workspace artifacts
        for root, dirs, files in os.walk(workspace):
            for fn in files:
                rel = os.path.relpath(os.path.join(root, fn), workspace)
                result.workspace_files.append(rel)
                if rel.startswith('output' + os.sep) or rel.startswith('output/'):
                    result.output_files.append(rel)
        cap.event('episode_end', outcome=result.idle_outcome, wall=result.wall_seconds,
                  outputs=len(result.output_files), error=result.error)
        cap.close()
    return result
