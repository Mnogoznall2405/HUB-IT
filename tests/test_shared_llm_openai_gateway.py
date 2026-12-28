from __future__ import annotations

import base64
import io

import pytest
from PIL import Image, ImageCms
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


def test_gateway_legacy_session_limits_cannot_be_enabled_by_payload():
    for messages in (
        [{"role": "user", "content": "ok"}] * 257,
        [{"role": "user", "content": [{"type": "text", "text": "a" * 131072}]}],
    ):
        with pytest.raises(OpenAiGatewayValidationError):
            normalize_gateway_request({"messages": messages, "opencode_session": True}, forced_model="hub")


def test_gateway_rejects_oversized_input():
    with pytest.raises(OpenAiGatewayValidationError, match="input budget"):
        normalize_gateway_request(
            {"messages": [{"role": "user", "content": "x" * (33 * 1024 * 1024)}], "stream": True},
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


def test_gateway_sse_close_closes_upstream_iterable():
    class ClosableChunks:
        def __init__(self):
            self.closed = False

        def __iter__(self):
            yield {"id": "one", "choices": []}
            yield {"id": "two", "choices": []}

        def close(self):
            self.closed = True

    chunks = ClosableChunks()
    events = iter_openai_sse(chunks)
    next(events)
    events.close()

    assert chunks.closed


def test_gateway_accepts_sdk_usage_options_without_forwarding_extra_fields():
    payload = {'messages': [{'role': 'user', 'content': 'check'}],
               'stream': True, 'stream_options': {'include_usage': True}}
    result = normalize_gateway_request(payload, forced_model='approved/model')
    assert result['model'] == 'approved/model'
    assert 'stream_options' not in result
    payload['stream_options']['unexpected'] = 'private-input'
    result = normalize_gateway_request(payload, forced_model='approved/model')
    assert 'stream_options' not in result


def test_gateway_validation_logs_no_input_or_unknown_field_names(caplog):
    with pytest.raises(OpenAiGatewayValidationError):
        normalize_gateway_request({'messages': [{'role': 'user', 'content': 'secret-prompt'}],
                                   'secret-key-name': 'secret-value',
                                   'temperature': 'secret-value'}, forced_model='approved/model')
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


def _png_chunk_types(raw):
    assert raw.startswith(b"\x89PNG\r\n\x1a\n")
    result = []
    offset = 8
    while offset + 12 <= len(raw):
        length = int.from_bytes(raw[offset:offset + 4], "big")
        chunk_type = raw[offset + 4:offset + 8]
        result.append(chunk_type)
        offset += 12 + length
        if chunk_type == b"IEND":
            break
    return result, offset


def test_gateway_canonical_png_has_no_icc_chunk_or_metadata():
    icc = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
    exif = Image.Exif()
    exif[0x0110] = "synthetic-camera-model"
    image = Image.new("RGB", (8, 6), (20, 120, 220))
    output = io.BytesIO()
    image.save(output, format="PNG", icc_profile=icc, exif=exif, xmp=b"<x:xmpmeta>tracking</x:xmpmeta>")
    input_bytes = output.getvalue()
    input_chunks, _ = _png_chunk_types(input_bytes)
    assert b"iCCP" in input_chunks
    url = "data:image/png;base64," + base64.b64encode(input_bytes).decode("ascii")

    normalized = normalize_gateway_request(
        _vision_payload(url),
        forced_model="deepseek-v4.1-flash",
        vision_policy=GatewayVisionPolicy(enabled=True),
    )

    forwarded = base64.b64decode(normalized["messages"][0]["content"][1]["image_url"]["url"].split(",", 1)[1])
    chunks, end_offset = _png_chunk_types(forwarded)
    assert end_offset == len(forwarded)
    assert b"iCCP" not in chunks
    assert b"eXIf" not in chunks
    assert not any(chunk in {b"iTXt", b"tEXt", b"zTXt"} for chunk in chunks)
    with Image.open(io.BytesIO(forwarded)) as result:
        assert "icc_profile" not in result.info
        assert "exif" not in result.info
        assert "xmp" not in result.info
        assert result.convert("RGB").getpixel((0, 0)) == (20, 120, 220)


def _webp_chunks(raw):
    assert raw.startswith(b"RIFF") and raw[8:12] == b"WEBP"
    chunks = []
    offset = 12
    while offset + 8 <= len(raw):
        chunk_type = raw[offset:offset + 4]
        length = int.from_bytes(raw[offset + 4:offset + 8], "little")
        chunks.append(chunk_type)
        offset += 8 + length + (length % 2)
    return chunks, offset


def test_gateway_canonical_webp_has_no_metadata_chunks():
    icc = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
    image = Image.new("RGBA", (7, 5), (10, 80, 160, 173))
    output = io.BytesIO()
    image.save(output, format="WEBP", icc_profile=icc, lossless=True)
    input_bytes = output.getvalue()
    assert b"ICCP" in _webp_chunks(input_bytes)[0]
    url = "data:image/webp;base64," + base64.b64encode(input_bytes).decode("ascii")

    normalized = normalize_gateway_request(
        _vision_payload(url),
        forced_model="deepseek-v4.1-flash",
        vision_policy=GatewayVisionPolicy(enabled=True),
    )

    forwarded = base64.b64decode(normalized["messages"][0]["content"][1]["image_url"]["url"].split(",", 1)[1])
    chunks, end_offset = _webp_chunks(forwarded)
    assert end_offset == len(forwarded)
    assert not {"ICCP", "EXIF", "XMP ", "ANIM", "ANMF"}.intersection(chunks)
    with Image.open(io.BytesIO(forwarded)) as result:
        assert result.mode == "RGBA"
        assert result.getpixel((0, 0))[3] == 173
        assert "icc_profile" not in result.info


def _jpeg_markers_until_scan(raw):
    assert raw.startswith(b"\xff\xd8")
    markers = []
    offset = 2
    while offset + 4 <= len(raw):
        assert raw[offset] == 0xFF
        marker = raw[offset + 1]
        markers.append(marker)
        if marker == 0xDA:
            return markers
        length = int.from_bytes(raw[offset + 2:offset + 4], "big")
        assert length >= 2
        offset += 2 + length
    raise AssertionError("JPEG scan did not start")


def test_gateway_canonical_jpeg_has_no_exif_xmp_icc_or_comment_markers():
    icc = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
    exif = Image.Exif()
    exif[0x0110] = "synthetic-camera-model"
    image = Image.new("RGB", (9, 4), (200, 30, 40))
    output = io.BytesIO()
    image.save(output, format="JPEG", quality=90, icc_profile=icc, exif=exif, comment=b"sender-secret")
    input_bytes = output.getvalue()
    assert input_bytes.find(b"synthetic-camera-model") >= 0 or input_bytes.find(b"ICC_PROFILE") >= 0
    url = "data:image/jpeg;base64," + base64.b64encode(input_bytes).decode("ascii")

    normalized = normalize_gateway_request(
        _vision_payload(url),
        forced_model="deepseek-v4.1-flash",
        vision_policy=GatewayVisionPolicy(enabled=True),
    )

    forwarded = base64.b64decode(normalized["messages"][0]["content"][1]["image_url"]["url"].split(",", 1)[1])
    markers = _jpeg_markers_until_scan(forwarded)
    assert forwarded.endswith(b"\xff\xd9")
    assert b"synthetic-camera-model" not in forwarded
    assert b"sender-secret" not in forwarded
    assert b"ICC_PROFILE" not in forwarded
    assert 0xE1 not in markers  # APP1: EXIF/XMP
    assert 0xE2 not in markers  # APP2: ICC
    assert 0xFE not in markers  # COM
    with Image.open(io.BytesIO(forwarded)) as result:
        assert "icc_profile" not in result.info
        assert not result.getexif()


def test_gateway_removes_unknown_png_chunks_by_canonical_reencode():
    url = _image_data_url()
    raw = base64.b64decode(url.split(",", 1)[1])
    iend_offset = raw.rfind(b"IEND") - 4
    unknown_type = b"zzZZ"
    unknown_payload = b"hidden ancillary payload"
    import zlib
    unknown = len(unknown_payload).to_bytes(4, "big") + unknown_type + unknown_payload + zlib.crc32(unknown_type + unknown_payload).to_bytes(4, "big")
    poisoned = raw[:iend_offset] + unknown + raw[iend_offset:] + b"trailing-polyglot"
    url = "data:image/png;base64," + base64.b64encode(poisoned).decode("ascii")

    normalized = normalize_gateway_request(
        _vision_payload(url),
        forced_model="deepseek-v4.1-flash",
        vision_policy=GatewayVisionPolicy(enabled=True),
    )

    forwarded = base64.b64decode(normalized["messages"][0]["content"][1]["image_url"]["url"].split(",", 1)[1])
    chunks, end_offset = _png_chunk_types(forwarded)
    assert end_offset == len(forwarded)
    assert unknown_type not in chunks
    assert b"hidden ancillary payload" not in forwarded
    assert b"trailing-polyglot" not in forwarded


@pytest.mark.parametrize("fmt", ["GIF", "WEBP"])
def test_gateway_rejects_animated_images(fmt):
    first = Image.new("RGB", (4, 4), (255, 0, 0))
    second = Image.new("RGB", (4, 4), (0, 0, 255))
    output = io.BytesIO()
    first.save(output, format=fmt, save_all=True, append_images=[second], duration=50, loop=0)
    mime = "image/gif" if fmt == "GIF" else "image/webp"
    url = f"data:{mime};base64," + base64.b64encode(output.getvalue()).decode("ascii")

    with pytest.raises(OpenAiGatewayValidationError, match="Invalid image attachment"):
        normalize_gateway_request(
            _vision_payload(url),
            forced_model="deepseek-v4.1-flash",
            vision_policy=GatewayVisionPolicy(enabled=True),
        )

def test_project_openai_payload_strips_provider_extension_fields():
    from shared.llm.openai_gateway import project_openai_payload

    payload = {
        "id": "chatcmpl-1",
        "object": "chat.completion",
        "created": 1,
        "model": "deepseek-v4.1-flash",
        "provider": "openrouter-internal-routing",
        "x_request_id": "req-internal-123",
        "usage": {"prompt_tokens": 3, "completion_tokens": 4, "total_tokens": 7, "cost": 0.0042, "upstream": "x"},
        "choices": [
            {
                "index": 0,
                "message": {"role": "assistant", "content": "ok", "vendor_debug": {"trace": 1}},
                "finish_reason": "stop",
                "native_finish_reason": "stop-internal",
            }
        ],
    }

    projected = project_openai_payload(payload)

    assert projected["id"] == "chatcmpl-1"
    assert "provider" not in projected
    assert "x_request_id" not in projected
    assert projected["usage"] == {"prompt_tokens": 3, "completion_tokens": 4, "total_tokens": 7}
    choice = projected["choices"][0]
    assert "native_finish_reason" not in choice
    assert choice["finish_reason"] == "stop"
    assert "vendor_debug" not in choice["message"]
    assert choice["message"]["content"] == "ok"


def test_project_openai_payload_preserves_reasoning_and_tool_calls():
    from shared.llm.openai_gateway import project_openai_payload

    payload = {
        "id": "c2",
        "object": "chat.completion.chunk",
        "created": 1,
        "model": "m",
        "choices": [
            {
                "index": 0,
                "delta": {
                    "role": "assistant",
                    "content": None,
                    "reasoning_content": "thinking",
                    "tool_calls": [
                        {"index": 0, "id": "call1", "type": "function", "function": {"name": "f", "arguments": "{}", "extra": 1}, "unexpected": True}
                    ],
                },
                "finish_reason": "tool_calls",
            }
        ],
    }

    projected = project_openai_payload(payload)

    delta = projected["choices"][0]["delta"]
    assert delta["reasoning_content"] == "thinking"
    call = delta["tool_calls"][0]
    assert "unexpected" not in call
    assert "extra" not in call["function"]
    assert call["function"] == {"name": "f", "arguments": "{}"}


def test_iter_openai_sse_projects_chunks_when_enabled():
    import json as _json
    from shared.llm.openai_gateway import iter_openai_sse

    chunks = [
        {
            "id": "c3",
            "object": "chat.completion.chunk",
            "created": 1,
            "model": "upstream-name",
            "provider": "internal",
            "vendor_field": 42,
            "choices": [{"index": 0, "delta": {"content": "hi"}, "finish_reason": None}],
        }
    ]

    events = list(iter_openai_sse(iter(chunks), model_override="alias", project=True))
    first = _json.loads(events[0][len(b"data: "):].decode("utf-8"))

    assert "vendor_field" not in first
    assert "provider" not in first
    assert first["model"] == "alias"
    assert first["choices"][0]["delta"]["content"] == "hi"
    assert events[-1] == b"data: [DONE]\n\n"


def test_iter_openai_sse_default_preserves_legacy_passthrough():
    import json as _json
    from shared.llm.openai_gateway import iter_openai_sse

    chunks = [{"id": "c4", "vendor_field": 7, "choices": []}]
    events = list(iter_openai_sse(iter(chunks)))
    first = _json.loads(events[0][len(b"data: "):].decode("utf-8"))
    assert first["vendor_field"] == 7

