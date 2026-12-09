from types import SimpleNamespace

import pytest

import shared.llm.client as client_module
from shared.llm.client import OpenRouterClient
from shared.llm.env import normalize_openrouter_base_url
from shared.llm.errors import OpenRouterClientError


@pytest.fixture
def clean_llm_env(monkeypatch):
    """Hermetic provider env: the local deployment .env must not leak into resolution."""
    from shared.llm import env as env_mod

    monkeypatch.setattr(env_mod, "ROOT_ENV", {})
    for name in (
        "ROUTERAI_BASE_URL",
        "OPENROUTER_BASE_URL",
        "ROUTERAI_API_KEY",
        "OPENROUTER_API_KEY",
        "OPENAI_API_KEY",
        "OPENCODE_GO_API_KEY",
    ):
        monkeypatch.delenv(name, raising=False)
    return monkeypatch


@pytest.mark.parametrize('suffix', ['', '/', '/chat/completions'])
def test_go_base_url_keeps_provider_prefix(suffix):
    assert normalize_openrouter_base_url('https://opencode.ai/zen/go/v1' + suffix) == 'https://opencode.ai/zen/go/v1'
    assert normalize_openrouter_base_url('https://routerai.ru/v1') == 'https://routerai.ru/api/v1'


@pytest.mark.parametrize('base', [
    'https://opencode.ai/zen/go/v1',
    'https://opencode.ai/zen/v1',
    'https://opencode.ai/inference/go/openai/v1',
])
def test_opencode_base_urls_are_never_rewritten_to_api_v1(base):
    # Every opencode.ai endpoint is a fully-qualified OpenAI-compatible base;
    # applying RouterAI's /api/v1 rewriting breaks the provider path.
    assert normalize_openrouter_base_url(base) == base
    assert normalize_openrouter_base_url(base + '/chat/completions') == base


def test_go_stream_identifies_gateway_and_authenticated_session(monkeypatch):
    client = OpenRouterClient()
    calls = []
    def create(**kwargs):
        calls.append(kwargs)
        return iter([{'choices': []}])
    monkeypatch.setattr(client, '_resolve_base_url', lambda: 'https://opencode.ai/zen/go/v1')
    monkeypatch.setattr(client, '_build_client', lambda **kw: SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create))))
    list(client.stream_chat_completion(messages=[{'role': 'user', 'content': 'check'}], session_id='session-1'))
    assert calls[0]['extra_headers'] == {'User-Agent': 'hub-opencode-gateway/1.0', 'x-opencode-session': 'session-1'}
    with pytest.raises(OpenRouterClientError, match='stable session'):
        client.stream_chat_completion(messages=[{'role': 'user', 'content': 'check'}], session_id='bad\r\nheader')
    assert len(calls) == 1


def _capturing_openai(monkeypatch):
    seen = {}

    class _CapturingOpenAI:
        def __init__(self, **kwargs):
            seen.update(kwargs)

    monkeypatch.setattr(client_module, 'OpenAI', _CapturingOpenAI)
    return seen


def test_build_client_uses_opencode_key_only_for_opencode_base(clean_llm_env):
    clean_llm_env.setenv('ROUTERAI_API_KEY', 'routerai-key')
    clean_llm_env.setenv('ROUTERAI_BASE_URL', 'https://routerai.ru/api/v1')
    clean_llm_env.setenv('OPENCODE_GO_API_KEY', 'opencode-key')
    seen = _capturing_openai(clean_llm_env)

    client = OpenRouterClient()
    client._build_client(timeout=5.0, base_url='https://opencode.ai/zen/go/v1')
    assert seen['api_key'] == 'opencode-key'
    assert seen['base_url'] == 'https://opencode.ai/zen/go/v1'

    # Default call (no override) keeps the global RouterAI resolution and key chain.
    client2 = OpenRouterClient()
    client2._build_client(timeout=5.0)
    assert seen['api_key'] == 'routerai-key'
    assert seen['base_url'] == 'https://routerai.ru/api/v1'


def test_build_client_normalizes_per_call_base_url_override(clean_llm_env):
    clean_llm_env.setenv('OPENCODE_GO_API_KEY', 'opencode-key')
    seen = _capturing_openai(clean_llm_env)

    client = OpenRouterClient()
    client._build_client(timeout=5.0, base_url='https://opencode.ai/zen/go/v1/chat/completions')
    assert seen['base_url'] == 'https://opencode.ai/zen/go/v1'


def test_per_call_base_url_override_controls_session_contract(clean_llm_env):
    """The override, not the global env, decides whether the OpenCode session contract applies."""
    clean_llm_env.setenv('ROUTERAI_API_KEY', 'routerai-key')
    clean_llm_env.setenv('ROUTERAI_BASE_URL', 'https://routerai.ru/api/v1')
    clean_llm_env.setenv('OPENCODE_GO_API_KEY', 'opencode-key')
    client = OpenRouterClient()
    calls = []

    def create(**kwargs):
        calls.append(kwargs)
        return iter([{'choices': []}])

    fake = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
    clean_llm_env.setattr(client, '_build_client', lambda **kw: fake)

    # Global upstream is RouterAI: without an override no OpenCode headers appear
    # even when a session id is supplied (legacy consumers stay untouched).
    list(client.stream_chat_completion(
        messages=[{'role': 'user', 'content': 'check'}],
        session_id='session-1',
    ))
    assert 'extra_headers' not in calls[0]

    # Per-call override onto opencode.ai activates the session contract for that call only.
    list(client.stream_chat_completion(
        messages=[{'role': 'user', 'content': 'check'}],
        session_id='session-1',
        base_url='https://opencode.ai/zen/go/v1',
    ))
    assert calls[1]['extra_headers'] == {
        'User-Agent': 'hub-opencode-gateway/1.0',
        'x-opencode-session': 'session-1',
    }
    with pytest.raises(OpenRouterClientError, match='stable session'):
        client.stream_chat_completion(
            messages=[{'role': 'user', 'content': 'check'}],
            session_id='',
            base_url='https://opencode.ai/zen/go/v1',
        )
    assert len(calls) == 2


def test_per_call_routerai_override_wins_over_global_opencode(clean_llm_env):
    """A non-opencode override must fully disable opencode behavior even when the
    global upstream is opencode — per-purpose routing is exact, not additive."""
    clean_llm_env.setenv('ROUTERAI_API_KEY', 'routerai-key')
    clean_llm_env.setenv('ROUTERAI_BASE_URL', 'https://opencode.ai/zen/go/v1')
    client = OpenRouterClient()
    calls = []

    def create(**kwargs):
        calls.append(kwargs)
        return iter([{'choices': []}])

    fake = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
    clean_llm_env.setattr(client, '_build_client', lambda **kw: fake)

    list(client.stream_chat_completion(
        messages=[{'role': 'user', 'content': 'check'}],
        session_id='session-1',
        base_url='https://routerai.ru/api/v1',
    ))
    assert 'extra_headers' not in calls[0]


def test_complete_chat_completion_threads_base_url_into_client_build(clean_llm_env):
    clean_llm_env.setenv('OPENCODE_GO_API_KEY', 'opencode-key')
    client = OpenRouterClient()
    build_kwargs = []

    class _Completions:
        def create(self, **kwargs):
            return SimpleNamespace(choices=[], usage=None)

    def fake_build(**kwargs):
        build_kwargs.append(kwargs)
        return SimpleNamespace(chat=SimpleNamespace(completions=_Completions()))

    clean_llm_env.setattr(client, '_build_client', fake_build)
    client.complete_chat_completion(
        messages=[{'role': 'user', 'content': 'check'}],
        session_id='session-1',
        base_url='https://opencode.ai/zen/go/v1',
    )
    assert build_kwargs[0]['base_url'] == 'https://opencode.ai/zen/go/v1'
