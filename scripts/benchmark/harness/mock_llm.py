"""mock_llm.py — deterministic OpenAI-compatible LLM fixture for harness self-tests.

Not a benchmark actor: exists to validate harness plumbing without provider cost.
Live measurement uses the real provider through the passthrough handler.
"""
from __future__ import annotations

import json
import time


def _sse_chunk(obj: dict) -> bytes:
    return b'data: ' + json.dumps(obj).encode() + b'\n\n'


def make_streaming_response(text: str, model: str = 'auto', prompt_tokens: int = 100, cache_hit: int = 60):
    """Produce SSE chunks in OpenAI chat-completion streaming format."""
    created = int(time.time())
    base = {'id': 'chatcmpl-mock', 'object': 'chat.completion.chunk', 'created': created, 'model': model}
    chunks = []
    first = dict(base)
    first['choices'] = [{'index': 0, 'delta': {'role': 'assistant', 'content': ''}, 'finish_reason': None}]
    chunks.append(_sse_chunk(first))
    # split content into a few deltas
    step = max(1, len(text) // 4)
    for i in range(0, len(text), step):
        part = dict(base)
        part['choices'] = [{'index': 0, 'delta': {'content': text[i:i + step]}, 'finish_reason': None}]
        chunks.append(_sse_chunk(part))
    final = dict(base)
    final['choices'] = [{'index': 0, 'delta': {}, 'finish_reason': 'stop'}]
    final['usage'] = {
        'prompt_tokens': prompt_tokens,
        'completion_tokens': len(text) // 4,
        'total_tokens': prompt_tokens + len(text) // 4,
        'prompt_cache_hit_tokens': cache_hit,
        'prompt_cache_miss_tokens': prompt_tokens - cache_hit,
    }
    chunks.append(_sse_chunk(final))
    chunks.append(b'data: [DONE]\n\n')
    return chunks


def make_nonstreaming_response(text: str, model: str = 'auto', prompt_tokens: int = 100, cache_hit: int = 60):
    body = {
        'id': 'chatcmpl-mock', 'object': 'chat.completion', 'created': int(time.time()), 'model': model,
        'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': text}, 'finish_reason': 'stop'}],
        'usage': {
            'prompt_tokens': prompt_tokens,
            'completion_tokens': len(text) // 4,
            'total_tokens': prompt_tokens + len(text) // 4,
            'prompt_cache_hit_tokens': cache_hit,
            'prompt_cache_miss_tokens': prompt_tokens - cache_hit,
        },
    }
    return [json.dumps(body).encode()]


def make_streaming_tool_call(tool_name: str, arguments: dict, call_id: str = 'call_mock1', model: str = 'auto'):
    """SSE sequence carrying a complete tool_call then finish."""
    created = int(time.time())
    base = {'id': 'chatcmpl-mock', 'object': 'chat.completion.chunk', 'created': created, 'model': model}
    chunks = []
    first = dict(base)
    first['choices'] = [{'index': 0, 'delta': {'role': 'assistant', 'tool_calls': [
        {'index': 0, 'id': call_id, 'type': 'function', 'function': {'name': tool_name, 'arguments': json.dumps(arguments, ensure_ascii=False)}},
    ]}, 'finish_reason': None}]
    chunks.append(_sse_chunk(first))
    final = dict(base)
    final['choices'] = [{'index': 0, 'delta': {}, 'finish_reason': 'tool_calls'}]
    final['usage'] = {'prompt_tokens': 100, 'completion_tokens': 20, 'total_tokens': 120,
                      'prompt_cache_hit_tokens': 60, 'prompt_cache_miss_tokens': 40}
    chunks.append(_sse_chunk(final))
    chunks.append(b'data: [DONE]\n\n')
    return chunks


class MockLlm:
    """Scripted mock: returns queued responses in order, or a default echo-ish answer.
    Records every request for harness assertions. Supports a simple tool-call script:
    tool_script = [{'trigger_substring': str|None, 'tool': name, 'arguments': dict, 'then_text': str}]
    — fires the tool call when no tool result is present yet, answers then_text after."""

    def __init__(self, default_text: str = 'Mock answer: task noted.'):
        self.default_text = default_text
        self.requests: list[dict] = []
        self.script: list[str] = []
        self.tool_script: list[dict] = []

    def __call__(self, method: str, url: str, headers: dict, body: bytes):
        return self.handler(method, url, headers, body)

    def handler(self, method: str, url: str, headers: dict, body: bytes):
        try:
            payload = json.loads(body.decode('utf-8')) if body else {}
        except Exception:
            payload = {}
        messages = payload.get('messages', [])
        self.requests.append({'url': url, 'payload_keys': list(payload.keys()),
                              'messages': len(messages), 'stream': bool(payload.get('stream')),
                              'model': payload.get('model'), 'tools': len(payload.get('tools') or [])})
        model = payload.get('model') or 'auto'
        streaming = bool(payload.get('stream'))
        hdrs = {'content-type': 'text/event-stream' if streaming else 'application/json'}

        has_tool_result = any(m.get('role') == 'tool' for m in messages)
        user_text = ' '.join(str((m.get('content') or '')) for m in messages if m.get('role') == 'user')
        step = self.tool_script[0] if self.tool_script else None
        if step is not None:
            trigger = step.get('trigger_substring')
            if not has_tool_result and (trigger is None or trigger in user_text):
                if streaming:
                    return 200, hdrs, make_streaming_tool_call(step['tool'], step.get('arguments') or {}, model=model)
                body_out = {
                    'id': 'chatcmpl-mock', 'object': 'chat.completion', 'created': int(time.time()), 'model': model,
                    'choices': [{'index': 0, 'message': {'role': 'assistant', 'tool_calls': [
                        {'id': 'call_mock1', 'type': 'function',
                         'function': {'name': step['tool'], 'arguments': json.dumps(step.get('arguments') or {}, ensure_ascii=False)}},
                    ]}, 'finish_reason': 'tool_calls'}],
                    'usage': {'prompt_tokens': 100, 'completion_tokens': 20, 'total_tokens': 120},
                }
                return 200, hdrs, [json.dumps(body_out).encode()]
            if has_tool_result:
                self.tool_script.pop(0)
                text = step.get('then_text') or self.default_text
                if streaming:
                    return 200, hdrs, make_streaming_response(text, model)
                return 200, hdrs, make_nonstreaming_response(text, model)

        text = self.script.pop(0) if self.script else self.default_text
        if streaming:
            return 200, hdrs, make_streaming_response(text, model)
        return 200, hdrs, make_nonstreaming_response(text, model)
