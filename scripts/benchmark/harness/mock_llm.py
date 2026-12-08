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


class MockLlm:
    """Scripted mock: returns queued responses in order, or a default echo-ish answer.
    Records every request for harness assertions."""

    def __init__(self, default_text: str = 'Mock answer: task noted.'):
        self.default_text = default_text
        self.requests: list[dict] = []
        self.script: list[str] = []

    def handler(self, method: str, url: str, headers: dict, body: bytes):
        try:
            payload = json.loads(body.decode('utf-8')) if body else {}
        except Exception:
            payload = {}
        self.requests.append({'url': url, 'payload_keys': list(payload.keys()),
                              'messages': len(payload.get('messages', [])), 'stream': bool(payload.get('stream')),
                              'model': payload.get('model'), 'tools': len(payload.get('tools') or [])})
        text = self.script.pop(0) if self.script else self.default_text
        model = payload.get('model') or 'auto'
        hdrs = {'content-type': 'text/event-stream' if payload.get('stream') else 'application/json'}
        if payload.get('stream'):
            return 200, hdrs, make_streaming_response(text, model)
        return 200, hdrs, make_nonstreaming_response(text, model)
