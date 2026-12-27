from __future__ import annotations

import importlib
import io
import json
import sys
from pathlib import Path
from types import SimpleNamespace

from sqlalchemy import select


PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"
if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

appdb = importlib.import_module("backend.appdb.db")
models = importlib.import_module("backend.appdb.models")
native_push = importlib.import_module("backend.services.native_push_service")


def _isolated_service(tmp_path, monkeypatch):
    database_url = f"sqlite:///{(tmp_path / 'native_push.sqlite3').as_posix()}"
    appdb.ensure_app_schema_initialized(database_url)
    monkeypatch.setattr(native_push, "ensure_app_schema_initialized", lambda: database_url)
    monkeypatch.setattr(native_push, "is_app_database_configured", lambda: True)
    monkeypatch.setattr(native_push, "app_session", lambda: appdb.app_session(database_url))
    return native_push.NativePushService(), database_url


def _tokens(database_url):
    with appdb.app_session(database_url) as session:
        return list(
            session.execute(
                select(models.AppNativePushToken).order_by(models.AppNativePushToken.device_id)
            ).scalars()
        )


def test_native_push_missing_service_account_file_is_quiet_and_recovers(tmp_path, monkeypatch, caplog):
    account_file = tmp_path / "fcm-service-account.json"
    fake_config = SimpleNamespace(
        fcm_push=SimpleNamespace(
            service_account_json=None,
            service_account_file=str(account_file),
            project_id="",
        )
    )
    monkeypatch.setattr(native_push, "config", fake_config)
    monkeypatch.setattr(native_push, "is_app_database_configured", lambda: True)

    reads = []
    real_read_text = Path.read_text

    def _counting_read_text(self, *args, **kwargs):
        if self == account_file:
            reads.append(str(self))
        return real_read_text(self, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", _counting_read_text)

    service = native_push.NativePushService()
    with caplog.at_level("WARNING", logger=native_push.logger.name):
        first = service.get_runtime_status()
        second = service.get_runtime_status()

    assert len(reads) == 2, "each status check attempts exactly one file read"
    assert not first["configured"] and not first["enabled"]
    assert not second["configured"] and not second["enabled"]
    warnings = [r for r in caplog.records if "service account" in r.getMessage()]
    assert len(warnings) == 1, "repeated checks inside the window log once"
    assert str(account_file) not in warnings[0].getMessage(), "log must not leak the path"
    assert warnings[0].exc_info is None, "log must not carry a traceback"

    account_file.write_text(json.dumps({"project_id": "hubit-test"}), encoding="utf-8")
    recovered = service.get_runtime_status()
    assert recovered["configured"] is True
    assert recovered["enabled"] is True
    assert recovered["project_id_present"] is True

    caplog.clear()
    account_file.unlink()
    missing_again = service.get_runtime_status()
    warnings = [r for r in caplog.records if "service account" in r.getMessage()]
    assert len(warnings) == 1, "a fresh missing episode after a successful read logs again"
    assert missing_again["configured"] is False
    assert missing_again["enabled"] is False
    assert missing_again["service_account_present"] is False


def test_native_push_keeps_two_devices_for_the_same_user(tmp_path, monkeypatch):
    service, database_url = _isolated_service(tmp_path, monkeypatch)

    service.upsert_token(user_id=38, token="fcm-phone-a", device_id="phone-a")
    service.upsert_token(user_id=38, token="fcm-phone-b", device_id="phone-b")

    rows = _tokens(database_url)
    assert [(row.device_id, row.is_active) for row in rows] == [
        ("phone-a", True),
        ("phone-b", True),
    ]


def test_native_push_rotation_revokes_only_the_previous_token_on_that_device(tmp_path, monkeypatch):
    service, database_url = _isolated_service(tmp_path, monkeypatch)

    service.upsert_token(user_id=38, token="fcm-phone-a-old", device_id="phone-a")
    service.upsert_token(user_id=38, token="fcm-phone-b", device_id="phone-b")
    service.upsert_token(user_id=38, token="fcm-phone-a-new", device_id="phone-a")

    rows = _tokens(database_url)
    by_token = {row.token_text: row for row in rows}
    assert by_token["fcm-phone-a-old"].is_active is False
    assert by_token["fcm-phone-a-new"].is_active is True
    assert by_token["fcm-phone-b"].is_active is True


def test_ios_push_preserves_expo_action_context_and_android_delivery(tmp_path, monkeypatch):
    service, _ = _isolated_service(tmp_path, monkeypatch)
    service.upsert_token(user_id=38, token="apple-fcm", platform="ios", device_id="iphone")
    service.upsert_token(user_id=38, token="android-fcm", device_id="android")
    messages = {}

    def capture(request, timeout):
        message = json.loads(request.data)["message"]
        messages[message["token"]] = message
        return io.BytesIO(b"{}")

    monkeypatch.setattr(type(service), "configured", property(lambda _: True))
    monkeypatch.setattr(service, "_service_account", lambda: {"project_id": "test"})
    monkeypatch.setattr(service, "_project_id", lambda _: "test")
    monkeypatch.setattr(service, "_get_access_token", lambda _: "test")
    monkeypatch.setattr(native_push.urllib.request, "urlopen", capture)
    service.send_notification(
        recipient_user_id=38, title="Письмо", body="Текст", channel="mail",
        route="/mail", app_badge_count=3, data={"mailbox_id": "box", "message_id": "msg"},
    )
    ios = messages["apple-fcm"]
    assert "android" not in ios
    payload = ios["apns"]["payload"]
    assert payload["aps"]["alert"]["body"] == "Текст"
    assert payload["aps"]["badge"] == 3
    assert payload["aps"]["category"] == native_push.FCM_MAIL_CATEGORY_ID
    assert payload["body"]["recipient_user_id"] == "38"
    assert payload["body"]["mailbox_id"] == "box"
    assert payload["body"]["message_id"] == "msg"
    assert "apns" not in messages["android-fcm"]
    assert messages["android-fcm"]["data"]["categoryId"] == native_push.FCM_MAIL_CATEGORY_ID


def test_native_chat_push_uses_private_chat_channel_and_reply_category(monkeypatch):
    service = native_push.NativePushService()
    captured = {}

    class _Response:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

        def read(self):
            return b"{}"

    def _urlopen(request, timeout):
        captured["timeout"] = timeout
        captured["payload"] = json.loads(request.data.decode("utf-8"))
        return _Response()

    monkeypatch.setattr(service, "_get_access_token", lambda _: "access-token")
    monkeypatch.setattr(native_push.urllib.request, "urlopen", _urlopen)

    service._send_fcm_message(
        service_account={},
        project_id="hubit-test",
        token="fcm-token",
        title="Новый ответ",
        body="Текст сообщения",
        data={
            "channel": "chat",
            "route": "/chat?conversation=conv-1&message=msg-1",
            "conversation_id": "conv-1",
            "message_id": "msg-1",
        },
        tag="chat:msg:msg-1",
    )

    message = captured["payload"]["message"]
    assert captured["timeout"] == 10
    assert "notification" not in message
    assert "notification" not in message["android"]
    assert message["data"]["channelId"] == "hubit_chat"
    assert message["data"]["categoryId"] == "hubit_chat_message"
    assert message["data"]["title"] == "Новый ответ"
    assert message["data"]["message"] == "Текст сообщения"
    assert message["data"]["tag"] == "chat:msg:msg-1"
    assert message["data"]["ttlSeconds"] == "86400"
    assert message["data"]["collapseKey"] == "hubit-chat"
    assert message["android"]["ttl"] == "86400s"
    assert message["android"]["collapse_key"] == "hubit-chat"
    assert message["android"]["restricted_package_name"] == "ru.zsgp.hubit.mobile"


def test_native_ai_chat_push_uses_dedicated_android_channel(monkeypatch):
    service = native_push.NativePushService()
    captured = {}

    class _Response:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

        def read(self):
            return b"{}"

    def _urlopen(request, timeout):
        captured["payload"] = json.loads(request.data.decode("utf-8"))
        return _Response()

    monkeypatch.setattr(service, "_get_access_token", lambda _: "access-token")
    monkeypatch.setattr(native_push.urllib.request, "urlopen", _urlopen)

    service._send_fcm_message(
        service_account={},
        project_id="hubit-test",
        token="fcm-token",
        title="ИИ-агент",
        body="Ответ агента",
        data={
            "channel": "chat",
            "route": "/chat?conversation=conv-ai-1&message=msg-ai-1&workspace=ai",
            "conversation_id": "conv-ai-1",
            "conversation_kind": "ai",
            "message_id": "msg-ai-1",
        },
        tag="chat:msg:msg-ai-1",
        native_channel="hubit_chat_ai",
    )

    message = captured["payload"]["message"]
    # AI pushes keep the data-only chat delivery shape and chat actions…
    assert "notification" not in message
    assert "notification" not in message["android"]
    assert message["data"]["categoryId"] == "hubit_chat_message"
    # …but land on the dedicated Android channel.
    assert message["data"]["channelId"] == "hubit_chat_ai"
    assert message["data"]["conversation_kind"] == "ai"
    # TTL/collapse semantics stay identical to regular chat.
    assert message["data"]["ttlSeconds"] == "86400"
    assert message["android"]["collapse_key"] == "hubit-chat"


def test_native_chat_push_without_native_channel_keeps_default_channel(monkeypatch):
    service = native_push.NativePushService()
    captured = {}

    class _Response:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

        def read(self):
            return b"{}"

    monkeypatch.setattr(service, "_get_access_token", lambda _: "access-token")
    monkeypatch.setattr(
        native_push.urllib.request,
        "urlopen",
        lambda request, timeout: captured.update(
            payload=json.loads(request.data.decode("utf-8"))
        ) or _Response(),
    )

    service._send_fcm_message(
        service_account={},
        project_id="hubit-test",
        token="fcm-token",
        title="Chat",
        body="Message",
        data={"channel": "chat", "conversation_id": "conv-1", "message_id": "msg-1"},
        tag="chat:msg:msg-1",
    )

    assert captured["payload"]["message"]["data"]["channelId"] == "hubit_chat"


def test_native_task_push_uses_tasks_channel_without_chat_actions(monkeypatch):
    service = native_push.NativePushService()
    captured = {}

    class _Response:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

        def read(self):
            return b"{}"

    def _urlopen(request, timeout):
        captured["payload"] = json.loads(request.data.decode("utf-8"))
        return _Response()

    monkeypatch.setattr(service, "_get_access_token", lambda _: "access-token")
    monkeypatch.setattr(native_push.urllib.request, "urlopen", _urlopen)

    service._send_fcm_message(
        service_account={},
        project_id="hubit-test",
        token="fcm-token",
        title="Задача",
        body="Изменён статус",
        data={
            "channel": "tasks",
            "route": "/tasks?task=42",
            "entity_type": "task",
            "entity_id": "42",
        },
        tag="hub:notification-7",
    )

    message = captured["payload"]["message"]
    assert message["android"]["notification"]["channel_id"] == "hubit_tasks"
    assert message["data"]["channelId"] == "hubit_tasks"
    assert "categoryId" not in message["data"]
    assert message["android"]["ttl"] == "604800s"
    assert message["android"]["collapse_key"] == "hubit-tasks"
    assert message["android"]["notification"]["tag"] == "tasks:42"
    assert message["data"]["tag"] == "tasks:42"


def test_native_docflow_push_reuses_the_work_tasks_android_channel(monkeypatch):
    service = native_push.NativePushService()
    captured = {}

    class _Response:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

        def read(self):
            return b"{}"

    monkeypatch.setattr(service, "_get_access_token", lambda _: "access-token")
    monkeypatch.setattr(
        native_push.urllib.request,
        "urlopen",
        lambda request, timeout: captured.update(
            payload=json.loads(request.data.decode("utf-8"))
        ) or _Response(),
    )

    service._send_fcm_message(
        service_account={},
        project_id="hubit-test",
        token="fcm-token",
        title="Новое задание в 1С ДО",
        body="Согласовать договор",
        data={"channel": "docflow", "task_ref": "task-1"},
        tag="docflow:task-1",
    )

    message = captured["payload"]["message"]
    assert message["android"]["notification"]["channel_id"] == "hubit_tasks"
    assert message["data"]["channelId"] == "hubit_tasks"
    assert message["android"]["ttl"] == "604800s"


def test_mail_reply_uses_expo_delivery_in_background(monkeypatch):
    service = native_push.NativePushService()
    captured = {}

    def capture(request, timeout):
        captured.update(json.loads(request.data.decode("utf-8"))["message"])
        return io.BytesIO(b"{}")

    monkeypatch.setattr(service, "_get_access_token", lambda _: "access-token")
    monkeypatch.setattr(native_push.urllib.request, "urlopen", capture)
    service._send_fcm_message(
        service_account={}, project_id="hubit-test", token="test", title="Письмо", body="Текст",
        data={"channel": "mail", "message_id": "m", "mailbox_id": "b", "recipient_user_id": 7},
        tag="mail:m", notification_count=12,
    )
    # Android would render a notification payload itself, without Expo's RemoteInput.
    assert "notification" not in captured
    assert "notification" not in captured["android"]
    assert captured["data"]["badge"] == "12"
    assert captured["data"]["categoryId"] == "hubit_mail_message"
    assert captured["data"]["message"] == "Текст"
    assert captured["data"]["mailbox_id"] == "b"


def test_native_mail_push_forwards_launcher_notification_count(monkeypatch):
    service = native_push.NativePushService()
    captured = {}

    class _Response:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

        def read(self):
            return b"{}"

    def _urlopen(request, timeout):
        captured["payload"] = json.loads(request.data.decode("utf-8"))
        return _Response()

    monkeypatch.setattr(service, "_get_access_token", lambda _: "access-token")
    monkeypatch.setattr(native_push.urllib.request, "urlopen", _urlopen)

    service._send_fcm_message(
        service_account={},
        project_id="hubit-test",
        token="fcm-token",
        title="Новое письмо",
        body="Письмо",
        data={"channel": "mail", "message_id": "mail-9"},
        tag="mail:mail-9",
        notification_count=12,
    )

    notification = captured["payload"]["message"]["android"]["notification"]
    assert notification["tag"] == "mail:mail-9"
    assert notification["notification_count"] == 12
    assert "categoryId" not in captured["payload"]["message"]["data"]


def test_native_push_oauth_failure_keeps_tokens_and_only_unregistered_token_is_disabled(tmp_path, monkeypatch):
    # E2E through send_notification with real sqlite rows; unit-level mocks would miss the
    # DB side effect (is_active/revoked_at) that this regression is about.
    service, database_url = _isolated_service(tmp_path, monkeypatch)
    monkeypatch.setattr(native_push.NativePushService, "configured", property(lambda _self: True))
    monkeypatch.setattr(service, "_service_account", lambda: {"project_id": "hubit-test"})
    monkeypatch.setattr(service, "_project_id", lambda _account: "hubit-test")
    service.upsert_token(user_id=38, token="fcm-good", device_id="phone-a")
    service.upsert_token(user_id=38, token="fcm-stale", device_id="phone-b")

    def _http_error(code, payload):
        return native_push.urllib.error.HTTPError(
            "https://example.invalid", code, "err", {}, io.BytesIO(json.dumps(payload).encode("utf-8"))
        )

    def _states():
        return {row.token_text: (row.is_active, row.revoked_at) for row in _tokens(database_url)}

    # 1) Service-level failure: the OAuth token endpoint answers 400 invalid_grant.
    def _token_fetch_fails(_account):
        raise _http_error(400, {"error": "invalid_grant", "error_description": "Invalid JWT"})

    monkeypatch.setattr(service, "_get_access_token", _token_fetch_fails)
    result = service.send_notification(recipient_user_id=38, title="HUB-IT", body="Message")
    assert (result.sent, result.disabled, result.failed) == (0, 0, 2)
    assert _states() == {"fcm-good": (True, None), "fcm-stale": (True, None)}

    # 2) FCM says one specific device token is unregistered: only that token is disabled.
    def _urlopen(request, timeout):
        if json.loads(request.data.decode("utf-8"))["message"]["token"] == "fcm-stale":
            raise _http_error(
                404,
                {
                    "error": {
                        "code": 404,
                        "status": "NOT_FOUND",
                        "details": [{"errorCode": "UNREGISTERED"}],
                    }
                },
            )

        class _Response:
            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

            def read(self):
                return b"{}"

        return _Response()

    monkeypatch.setattr(service, "_get_access_token", lambda _account: "access-token")
    monkeypatch.setattr(native_push.urllib.request, "urlopen", _urlopen)
    result = service.send_notification(recipient_user_id=38, title="HUB-IT", body="Message")
    assert (result.sent, result.disabled, result.failed) == (1, 1, 0)
    states = _states()
    assert states["fcm-good"] == (True, None)
    assert states["fcm-stale"][0] is False and states["fcm-stale"][1] is not None


def test_native_push_binds_payload_to_recipient_user(monkeypatch):
    service = native_push.NativePushService()
    captured = {}
    monkeypatch.setattr(
        native_push.NativePushService,
        "configured",
        property(lambda _self: True),
    )
    monkeypatch.setattr(
        service,
        "_active_tokens",
        lambda *, user_id: [SimpleNamespace(id=1, token_text="fcm-token")],
    )
    monkeypatch.setattr(service, "_service_account", lambda: {"project_id": "hubit-test"})
    monkeypatch.setattr(service, "_project_id", lambda _account: "hubit-test")
    monkeypatch.setattr(service, "_mark_sent", lambda _token_id: None)
    monkeypatch.setattr(
        service,
        "_send_fcm_message",
        lambda **kwargs: captured.update(kwargs),
    )

    result = service.send_notification(
        recipient_user_id=38,
        title="HUB-IT",
        body="Message",
        channel="chat",
        route="/chat",
    )

    assert result.sent == 1
    assert captured["data"]["recipient_user_id"] == "38"
