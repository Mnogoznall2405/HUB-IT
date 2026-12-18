from __future__ import annotations

import asyncio
import importlib
import pytest
import sys
from pathlib import Path
from types import SimpleNamespace


PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"

if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

attachments_module = importlib.import_module("backend.api.v1.chat.attachments")


class _FakeChatApi:
    def __init__(self, payload: dict):
        self.payload = payload
        self.calls = []
        self.chat_service = SimpleNamespace(get_attachment_for_download=lambda: None)

    async def _run_chat_call(self, *_args, **kwargs):
        self.calls.append(kwargs)
        return dict(self.payload)

    @staticmethod
    def _raise_chat_http_error(exc):
        raise exc


def _download_response(monkeypatch, temp_dir: str, *, media_kind: str | None, variant: str | None = None):
    file_path = Path(temp_dir) / "attachment.webm"
    file_path.write_bytes(b"sticker")
    fake_api = _FakeChatApi({
        "path": str(file_path),
        "file_name": file_path.name,
        "mime_type": "video/webm",
        "media_kind": media_kind,
    })
    monkeypatch.setattr(attachments_module, "chat_api", lambda: fake_api)
    return asyncio.run(attachments_module.download_chat_attachment(
        message_id="message-1",
        attachment_id="attachment-1",
        inline=True,
        variant=variant,
        current_user=SimpleNamespace(id=7),
    ))


def test_sticker_attachment_response_is_private_and_immutable(monkeypatch, temp_dir):
    response = _download_response(monkeypatch, temp_dir, media_kind="sticker")

    assert response.headers["cache-control"] == "private, max-age=31536000, immutable"


def test_regular_attachment_response_does_not_receive_sticker_cache_policy(monkeypatch, temp_dir):
    response = _download_response(monkeypatch, temp_dir, media_kind="video")

    assert response.headers.get("cache-control") is None


def test_legacy_active_mime_is_download_only_and_sandboxed(monkeypatch, temp_dir):
    file_path = Path(temp_dir) / "notes.txt"
    file_path.write_bytes(b"ordinary test text")
    fake_api = _FakeChatApi({"path": str(file_path), "file_name": "notes.txt", "mime_type": "text/html"})
    monkeypatch.setattr(attachments_module, "chat_api", lambda: fake_api)
    response = asyncio.run(attachments_module.download_chat_attachment(
        message_id="message-1", attachment_id="attachment-1", inline=True,
        variant=None, current_user=SimpleNamespace(id=7)))
    assert response.headers["content-disposition"].startswith("attachment;")
    assert response.headers["content-security-policy"] == "sandbox"
    assert response.headers["x-content-type-options"] == "nosniff"


def test_regular_media_keeps_inline_disposition(monkeypatch, temp_dir):
    response = _download_response(monkeypatch, temp_dir, media_kind="video")
    assert isinstance(response, attachments_module.FileResponse)
    assert response.headers["content-disposition"].startswith("inline;")


def test_missing_video_poster_returns_small_pending_png_not_video_bytes(monkeypatch, temp_dir):
    response = _download_response(monkeypatch, temp_dir, media_kind="video", variant="poster")

    assert not isinstance(response, attachments_module.FileResponse)
    assert response.headers["cache-control"] == "private, no-store"
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.body.startswith(b"\x89PNG\r\n\x1a\n")
    assert response.body != b"sticker"
    assert len(response.body) < 1024


def _request_with_headers(headers: list[tuple[bytes, bytes]] | None = None):
    from starlette.requests import Request

    return Request({
        "type": "http",
        "method": "GET",
        "path": "/attachment",
        "query_string": b"",
        "headers": list(headers or []),
    })


def test_cached_inline_variant_returns_bytes_with_safe_headers(monkeypatch, temp_dir):
    file_path = Path(temp_dir) / "variant.png"
    file_path.write_bytes(b"unused path bytes")
    fake_api = _FakeChatApi({
        "path": str(file_path),
        "file_name": "preview image.png",
        "mime_type": "image/png",
        "media_kind": "image",
        "content": b"cached png bytes",
    })
    monkeypatch.setattr(attachments_module, "chat_api", lambda: fake_api)

    response = asyncio.run(attachments_module.download_chat_attachment(
        message_id="message-1",
        attachment_id="attachment-1",
        inline=True,
        variant="preview",
        request=_request_with_headers(),
        current_user=SimpleNamespace(id=7),
    ))

    assert fake_api.calls[0]["inline_variant"] is True
    assert not isinstance(response, attachments_module.FileResponse)
    assert response.body == b"cached png bytes"
    assert response.headers["content-type"].startswith("image/png")
    assert response.headers["content-disposition"].startswith("inline; filename*=utf-8''")
    assert response.headers["content-security-policy"] == "sandbox"
    assert response.headers["x-content-type-options"] == "nosniff"


@pytest.mark.parametrize(
    ("variant", "file_name", "mime_type"),
    [
        ("poster", "poster.jpg", "image/jpeg"),
        (None, "clip.mp4", "video/mp4"),
    ],
)
def test_range_request_bypasses_variant_cache_and_file_response_returns_206(
    monkeypatch, temp_dir, variant, file_name, mime_type
):
    file_path = Path(temp_dir) / file_name
    file_path.write_bytes(b"0123456789")
    fake_api = _FakeChatApi({
        "path": str(file_path),
        "file_name": file_name,
        "mime_type": mime_type,
        "media_kind": "video",
    })
    monkeypatch.setattr(attachments_module, "chat_api", lambda: fake_api)
    range_header = (b"range", b"bytes=1-3")
    request = _request_with_headers([range_header])

    response = asyncio.run(attachments_module.download_chat_attachment(
        message_id="message-1",
        attachment_id="attachment-1",
        inline=True,
        variant=variant,
        request=request,
        current_user=SimpleNamespace(id=7),
    ))

    assert isinstance(response, attachments_module.FileResponse)
    assert fake_api.calls[0]["inline_variant"] is False
    messages = []

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        messages.append(message)

    scope = {
        "type": "http",
        "method": "GET",
        "path": "/attachment",
        "query_string": b"",
        "headers": [range_header],
    }
    asyncio.run(response(scope, receive, send))
    start = next(item for item in messages if item["type"] == "http.response.start")
    body = b"".join(item.get("body", b"") for item in messages if item["type"] == "http.response.body")
    headers = {key.lower(): value for key, value in start["headers"]}
    assert start["status"] == 206
    assert body == b"123"
    assert headers[b"content-range"] == b"bytes 1-3/10"
    assert headers[b"content-disposition"].startswith(b"inline;")
