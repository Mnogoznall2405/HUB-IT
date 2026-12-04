from __future__ import annotations

import base64
import io

import pytest
from PIL import Image
from pydantic import BaseModel

from shared.llm.openai_gateway import (
    GatewayVisionPolicy,
    OpenAiGatewayValidationError,
    iter_openai_sse,
    normalize_gateway_request,
)


def test_gateway_forces_hub_model_and_caps_output_tokens():
    normalized = normalize_gateway_request(
        {
            "model": "attacker/override",
            "messages": [{"role": "user", "content": "Проверь файл"}],
            "temperature": 0.1,
            "max_completion_tokens": 8_000,
            "stream": True,
            "tools": [
                {
                    "type": "function",
                    "function": {
                        "name": "read",
                        "description": "Read a workspace file",
                        "parameters": {"type": "object", "properties": {"path": {"type": "string"}}},
                    },
                }
            ],
            "tool_choice": {"type": "function", "function": {"name": "read"}},
        },
        forced_model="openai/gpt-approved",
        maximum_output_tokens=2_000,
    )

    assert normalized["model"] == "openai/gpt-approved"
    assert normalized["max_tokens"] == 2_000
    assert normalized["messages"] == [{"role": "user", "content": "Проверь файл"}]
    assert normalized["tools"][0]["function"]["name"] == "read"
    assert normalized["tool_choice"] == {"type": "function", "function": {"name": "read"}}


def test_gateway_drops_empty_tool_calls_for_strict_providers():
    assistant = {"role": "assistant", "content": "done", "tool_calls": []}
    normalized = normalize_gateway_request(
        {"messages": [assistant], "stream": True},
        forced_model="deepseek-v4.1-flash",
    )
    assert normalized["messages"] == [{"role": "assistant", "content": "done"}]


@pytest.mark.parametrize(
    "payload",
    [
        {"messages": [{"role": "user", "content": "ok"}], "stream": False},
        {"messages": [{"role": "user", "content": "ok", "unexpected": True}], "stream": True},
        {
            "messages": [
                {
                    "role": "user",
                    "content": [{"type": "image_url", "image_url": {"url": "https://example.test/a.png"}}],
                }
            ],
            "stream": True,
        },
    ],
)
def test_gateway_rejects_non_streaming_extra_fields_and_remote_content(payload):
    with pytest.raises(OpenAiGatewayValidationError):
        normalize_gateway_request(payload, forced_model="openai/gpt-approved")


def test_gateway_rejects_oversized_input():
    with pytest.raises(OpenAiGatewayValidationError, match="input budget"):
        normalize_gateway_request(
            {"messages": [{"role": "user", "content": "x" * 159_900}], "stream": True},
            forced_model="openai/gpt-approved",
        )


class _Chunk(BaseModel):
    id: str
    choices: list[dict]


def test_gateway_serializes_openai_sse_without_buffering():
    chunks = [_Chunk(id="one", choices=[{"delta": {"content": "a"}}]), {"id": "two", "choices": []}]

    events = list(iter_openai_sse(iter(chunks)))

    assert events[0].startswith(b'data: {"id":"one"')
    assert events[1] == b'data: {"id":"two","choices":[]}\n\n'
    assert events[2] == b"data: [DONE]\n\n"


def test_gateway_accepts_sdk_usage_options_without_forwarding_extra_fields():
    payload = {'messages': [{'role': 'user', 'content': 'check'}],
               'stream': True, 'stream_options': {'include_usage': True}}
    result = normalize_gateway_request(payload, forced_model='approved/model')
    assert result['model'] == 'approved/model'
    assert 'stream_options' not in result
    payload['stream_options']['unexpected'] = 'private-input'
    with pytest.raises(OpenAiGatewayValidationError):
        normalize_gateway_request(payload, forced_model='approved/model')


def test_gateway_validation_logs_no_input_or_unknown_field_names(caplog):
    with pytest.raises(OpenAiGatewayValidationError):
        normalize_gateway_request({'messages': [{'role': 'user', 'content': 'secret-prompt'}],
                                   'secret-key-name': 'secret-value'}, forced_model='approved/model')
    assert 'extra_forbidden' in caplog.text
    assert 'secret' not in caplog.text


def test_gateway_preserves_reasoning_for_deepseek_tool_roundtrip():
    assistant = {'role': 'assistant', 'content': None, 'reasoning_content': 'Inspect the test file',
                 'tool_calls': [{'id': 'call-1', 'type': 'function', 'function': {'name': 'read', 'arguments': '{}'}}]}
    normalized = normalize_gateway_request({'messages': [assistant, {'role': 'tool', 'tool_call_id': 'call-1', 'content': '42'}]},
                                           forced_model='deepseek-v4.1-flash')
    assert normalized['messages'][0]['reasoning_content'] == assistant['reasoning_content']
    assert normalized['messages'][1]['tool_call_id'] == 'call-1'
    with pytest.raises(OpenAiGatewayValidationError):
        normalize_gateway_request({'messages': [{'role': 'user', 'reasoning_content': 'invalid'}]}, forced_model='model')


@pytest.mark.parametrize(
    ('field', 'value'),
    [
        ('reasoning', '144/12 = 12.'),
        ('reasoning_content', 'Inspect the test file'),
        ('reasoning_text', 'provider-specific reasoning text'),
        ('reasoning_opaque', 'opaque-provider-state'),
        ('reasoning_details', [{'type': 'reasoning.text', 'text': '144/12 = 12.', 'format': 'deepseek-v1', 'index': 0}]),
    ],
)
def test_gateway_passes_stock_opencode_reasoning_replay_fields_only_on_assistant(field, value):
    assistant = {'role': 'assistant', 'content': '12', field: value}

    normalized = normalize_gateway_request({'messages': [assistant]}, forced_model='deepseek/deepseek-v4.1-flash')

    assert normalized['messages'][0][field] == value
    with pytest.raises(OpenAiGatewayValidationError):
        normalize_gateway_request({'messages': [{'role': 'user', 'content': '12', field: value}]}, forced_model='model')


def _image_data_url(fmt="PNG", size=(32, 24), exif=None):
    image = Image.new("RGB", size, (180, 20, 30))
    output = io.BytesIO()
    kwargs = {"format": fmt}
    if exif is not None:
        kwargs["exif"] = exif
    image.save(output, **kwargs)
    mime = {"PNG": "image/png", "JPEG": "image/jpeg", "WEBP": "image/webp", "GIF": "image/gif"}[fmt]
    return f"data:{mime};base64," + base64.b64encode(output.getvalue()).decode("ascii")


def _vision_payload(url):
    return {
        "messages": [{"role": "user", "content": [
            {"type": "text", "text": "Что на изображении?"},
            {"type": "image_url", "image_url": {"url": url}},
        ]}],
        "stream": True,
    }


def test_gateway_accepts_valid_inline_image_only_when_policy_enabled():
    payload = _vision_payload(_image_data_url())
    with pytest.raises(OpenAiGatewayValidationError, match="disabled"):
        normalize_gateway_request(payload, forced_model="deepseek-v4.1-flash")

    normalized = normalize_gateway_request(
        payload,
        forced_model="deepseek-v4.1-flash",
        vision_policy=GatewayVisionPolicy(enabled=True),
    )

    part = normalized["messages"][0]["content"][1]
    assert part["type"] == "image_url"
    assert part["image_url"]["url"].startswith("data:image/png;base64,")


def test_gateway_rejects_remote_image_url_when_policy_enabled():
    payload = _vision_payload("https://example.test/a.png")
    with pytest.raises(OpenAiGatewayValidationError, match="Invalid image attachment"):
        normalize_gateway_request(
            payload,
            forced_model="deepseek-v4.1-flash",
            vision_policy=GatewayVisionPolicy(enabled=True),
        )


@pytest.mark.parametrize("mutate", ["mime", "corrupt", "role"])
def test_gateway_rejects_invalid_image_parts(mutate):
    url = _image_data_url()
    if mutate == "mime":
        url = url.replace("data:image/png;", "data:image/jpeg;", 1)
    elif mutate == "corrupt":
        url = url[:-12] + "AAAA" + url[-8:]
    payload = _vision_payload(url)
    if mutate == "role":
        payload["messages"][0]["role"] = "assistant"
    with pytest.raises(OpenAiGatewayValidationError):
        normalize_gateway_request(
            payload,
            forced_model="deepseek-v4.1-flash",
            vision_policy=GatewayVisionPolicy(enabled=True),
        )


def test_gateway_strips_exif_before_forwarding():
    exif = Image.Exif()
    exif[0x0110] = "synthetic-camera-model"
    payload = _vision_payload(_image_data_url(fmt="JPEG", exif=exif))

    normalized = normalize_gateway_request(
        payload,
        forced_model="deepseek-v4.1-flash",
        vision_policy=GatewayVisionPolicy(enabled=True),
    )

    raw = base64.b64decode(normalized["messages"][0]["content"][1]["image_url"]["url"].split(",", 1)[1])
    with Image.open(io.BytesIO(raw)) as image:
        assert "synthetic-camera-model" not in str(image.info)
        assert not image.getexif()


def test_gateway_enforces_image_count_and_dimension_policy():
    policy = GatewayVisionPolicy(enabled=True, max_images=1)
    payload = _vision_payload(_image_data_url())
    payload["messages"][0]["content"].append({"type": "image_url", "image_url": {"url": _image_data_url()}})
    with pytest.raises(OpenAiGatewayValidationError, match="Too many"):
        normalize_gateway_request(payload, forced_model="deepseek-v4.1-flash", vision_policy=policy)

    oversized = _vision_payload(_image_data_url(size=(1601, 10)))
    with pytest.raises(OpenAiGatewayValidationError, match="Invalid image attachment"):
        normalize_gateway_request(oversized, forced_model="deepseek-v4.1-flash", vision_policy=GatewayVisionPolicy(enabled=True))


def test_gateway_removes_trailing_bytes_by_canonical_reencode():
    url = _image_data_url()
    payload = base64.b64decode(url.split(",", 1)[1])
    poisoned = payload + b"PK\x03\x04hidden-payload"
    url = "data:image/png;base64," + base64.b64encode(poisoned).decode("ascii")

    normalized = normalize_gateway_request(
        _vision_payload(url),
        forced_model="deepseek-v4.1-flash",
        vision_policy=GatewayVisionPolicy(enabled=True),
    )

    forwarded = base64.b64decode(normalized["messages"][0]["content"][1]["image_url"]["url"].split(",", 1)[1])
    assert b"hidden-payload" not in forwarded
    assert forwarded != poisoned
    with Image.open(io.BytesIO(forwarded)) as image:
        image.verify()


def test_gateway_applies_exif_orientation_before_stripping_metadata():
    image = Image.new("RGB", (2, 1))
    image.putpixel((0, 0), (255, 0, 0))
    image.putpixel((1, 0), (0, 255, 0))
    exif = Image.Exif()
    exif[0x0112] = 6
    output = io.BytesIO()
    image.save(output, format="PNG", exif=exif)
    url = "data:image/png;base64," + base64.b64encode(output.getvalue()).decode("ascii")

    normalized = normalize_gateway_request(
        _vision_payload(url),
        forced_model="deepseek-v4.1-flash",
        vision_policy=GatewayVisionPolicy(enabled=True),
    )

    forwarded = base64.b64decode(normalized["messages"][0]["content"][1]["image_url"]["url"].split(",", 1)[1])
    with Image.open(io.BytesIO(forwarded)) as result:
        assert result.size == (1, 2)
        assert not result.getexif()
        result_rgb = result.convert("RGB")
        top = result_rgb.getpixel((0, 0))
        bottom = result_rgb.getpixel((0, 1))
        assert top[0] > top[1]
        assert bottom[1] > bottom[0]


def test_gateway_converts_single_frame_gif_to_clean_png():
    payload = _vision_payload(_image_data_url(fmt="GIF"))

    normalized = normalize_gateway_request(
        payload,
        forced_model="deepseek-v4.1-flash",
        vision_policy=GatewayVisionPolicy(enabled=True),
    )

    url = normalized["messages"][0]["content"][1]["image_url"]["url"]
    assert url.startswith("data:image/png;base64,")
