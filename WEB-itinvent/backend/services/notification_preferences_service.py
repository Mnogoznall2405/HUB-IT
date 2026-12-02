from __future__ import annotations

import threading
from datetime import datetime, time as clock_time, timedelta, timezone
from pathlib import Path
from typing import Optional
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from local_store import get_local_store


CHAT_NOTIFICATION_CHANNELS = {
    "direct": "chat_direct",
    "ai": "chat_ai",
    "group": "chat_group",
    "task": "chat_task",
}

ENTITY_TYPE_NOTIFICATION_CHANNELS = {
    "task": "tasks",
    "announcement": "announcements",
    "my_file_expiry": "my_files",
}


def chat_notification_channel(conversation_kind: object) -> str:
    normalized_kind = str(conversation_kind or "").strip().lower()
    return CHAT_NOTIFICATION_CHANNELS.get(normalized_kind, "chat")


def notification_channel_for_entity_type(entity_type: object) -> str:
    normalized_entity_type = str(entity_type or "").strip().lower()
    return ENTITY_TYPE_NOTIFICATION_CHANNELS.get(normalized_entity_type, "system")


class NotificationPreferencesService:
    FILE_NAME = "notification_preferences.json"
    DEFAULTS = {
        "mail": True,
        "tasks": True,
        "docflow": True,
        "task_email": True,
        "announcements": True,
        "my_files": True,
        "chat": True,
        "chat_direct": True,
        "chat_group": True,
        "chat_task": True,
        "chat_ai": True,
        # N1: in-app sound for incoming chat messages (client-side toggle).
        "chat_sound": True,
    }
    CHAT_CATEGORY_CHANNELS = frozenset(CHAT_NOTIFICATION_CHANNELS.values())
    QUIET_HOURS_CHANNELS = frozenset({"chat", "chat_ai", "mail", "tasks", "docflow", "hub", "announcements", "my_files"})
    QUIET_HOURS_DEFAULTS = {
        "enabled": False,
        "start": "22:00",
        "end": "07:00",
        "timezone": "Asia/Yekaterinburg",
    }
    QUIET_HOURS_STORAGE_KEYS = {
        "enabled": "quiet_hours_enabled",
        "start": "quiet_hours_start",
        "end": "quiet_hours_end",
        "timezone": "quiet_hours_timezone",
    }

    def __init__(self, file_path: Optional[Path] = None) -> None:
        if file_path is None:
            project_root = Path(__file__).resolve().parents[3]
            file_path = project_root / "data" / self.FILE_NAME
        self.file_path = Path(file_path)
        self.file_path.parent.mkdir(parents=True, exist_ok=True)
        self.store = get_local_store(data_dir=self.file_path.parent)
        self._update_lock = threading.RLock()
        self._ensure_file()

    def _ensure_file(self) -> None:
        data = self.store.load_json(self.FILE_NAME, default_content={})
        if not isinstance(data, dict):
            self.store.save_json(self.FILE_NAME, {})

    def _load_all(self) -> dict[str, dict]:
        data = self.store.load_json(self.FILE_NAME, default_content={})
        return data if isinstance(data, dict) else {}

    def _save_all(self, data: dict[str, dict]) -> None:
        self.store.save_json(self.FILE_NAME, data)

    def _channel_value(self, raw: object, channel: str) -> bool:
        payload = raw if isinstance(raw, dict) else {}
        if channel in payload:
            return bool(payload.get(channel))
        if channel in self.CHAT_CATEGORY_CHANNELS and "chat" in payload:
            return bool(payload.get("chat"))
        return bool(self.DEFAULTS[channel])

    @staticmethod
    def _normalize_clock(value: object, fallback: str) -> str:
        text = str(value or "").strip()
        parts = text.split(":")
        if len(parts) != 2 or not all(part.isdigit() for part in parts):
            return fallback
        hour, minute = (int(part) for part in parts)
        if not 0 <= hour <= 23 or not 0 <= minute <= 59:
            return fallback
        return f"{hour:02d}:{minute:02d}"

    @staticmethod
    def _normalize_timezone(value: object, fallback: str) -> str:
        text = str(value or "").strip() or fallback
        try:
            ZoneInfo(text)
        except (ZoneInfoNotFoundError, ValueError):
            return fallback
        return text

    def _quiet_hours_value(self, raw: object) -> dict[str, object]:
        payload = raw if isinstance(raw, dict) else {}
        defaults = self.QUIET_HOURS_DEFAULTS
        return {
            "enabled": bool(payload.get(self.QUIET_HOURS_STORAGE_KEYS["enabled"], defaults["enabled"])),
            "start": self._normalize_clock(
                payload.get(self.QUIET_HOURS_STORAGE_KEYS["start"]),
                str(defaults["start"]),
            ),
            "end": self._normalize_clock(
                payload.get(self.QUIET_HOURS_STORAGE_KEYS["end"]),
                str(defaults["end"]),
            ),
            "timezone": self._normalize_timezone(
                payload.get(self.QUIET_HOURS_STORAGE_KEYS["timezone"]),
                str(defaults["timezone"]),
            ),
        }

    def get_preferences(self, *, user_id: int) -> dict:
        data = self._load_all()
        raw = data.get(str(int(user_id))) or {}
        result = {
            key: self._channel_value(raw, key)
            for key in self.DEFAULTS
        }
        return {
            "user_id": int(user_id),
            "channels": result,
            "quiet_hours": self._quiet_hours_value(raw),
        }

    def update_preferences(self, *, user_id: int, patch: dict | None = None) -> dict:
        # The store keeps one document for all users and save_json rewrites it
        # entirely, so the whole load-modify-save cycle must be serialized or a
        # concurrent update of another user is lost.
        with self._update_lock:
            return self._update_preferences_locked(user_id=user_id, patch=patch)

    def _update_preferences_locked(self, *, user_id: int, patch: dict | None = None) -> dict:
        current_preferences = self.get_preferences(user_id=int(user_id))
        current = current_preferences["channels"]
        quiet_hours = dict(current_preferences["quiet_hours"])
        next_value = dict(current)
        payload = patch if isinstance(patch, dict) else {}
        for key in self.DEFAULTS.keys():
            if key in payload:
                next_value[key] = bool(payload.get(key))
        if "chat" in payload:
            for channel in self.CHAT_CATEGORY_CHANNELS:
                if channel not in payload:
                    next_value[channel] = bool(payload.get("chat"))
        elif any(channel in payload for channel in self.CHAT_CATEGORY_CHANNELS):
            next_value["chat"] = any(
                bool(next_value[channel])
                for channel in self.CHAT_CATEGORY_CHANNELS
            )
        for key, storage_key in self.QUIET_HOURS_STORAGE_KEYS.items():
            if storage_key not in payload:
                continue
            if key == "enabled":
                quiet_hours[key] = bool(payload.get(storage_key))
            elif key in {"start", "end"}:
                normalized = self._normalize_clock(payload.get(storage_key), "")
                if not normalized:
                    raise ValueError(f"Invalid quiet hours {key}")
                quiet_hours[key] = normalized
            else:
                raw_timezone = str(payload.get(storage_key) or "").strip()
                normalized = self._normalize_timezone(raw_timezone, "")
                if not normalized:
                    raise ValueError("Invalid quiet hours timezone")
                quiet_hours[key] = normalized
        if bool(quiet_hours["enabled"]) and quiet_hours["start"] == quiet_hours["end"]:
            raise ValueError("Quiet hours start and end must be different")
        data = self._load_all()
        data[str(int(user_id))] = {
            **next_value,
            **{
                self.QUIET_HOURS_STORAGE_KEYS[key]: value
                for key, value in quiet_hours.items()
            },
        }
        self._save_all(data)
        return {
            "user_id": int(user_id),
            "channels": next_value,
            "quiet_hours": quiet_hours,
        }

    def is_quiet_hours_active(
        self,
        *,
        user_id: int,
        channel: str,
        now_utc: datetime | None = None,
    ) -> bool:
        normalized_channel = str(channel or "").strip().lower()
        if normalized_channel not in self.QUIET_HOURS_CHANNELS:
            return False
        quiet_hours = self.get_preferences(user_id=int(user_id))["quiet_hours"]
        if not bool(quiet_hours.get("enabled")):
            return False
        start = self._normalize_clock(quiet_hours.get("start"), "")
        end = self._normalize_clock(quiet_hours.get("end"), "")
        if not start or not end or start == end:
            return False
        timezone_name = self._normalize_timezone(quiet_hours.get("timezone"), "UTC")
        current_utc = now_utc or datetime.now(timezone.utc)
        if current_utc.tzinfo is None:
            current_utc = current_utc.replace(tzinfo=timezone.utc)
        local_time = current_utc.astimezone(ZoneInfo(timezone_name))
        current_minutes = local_time.hour * 60 + local_time.minute
        start_hour, start_minute = (int(part) for part in start.split(":"))
        end_hour, end_minute = (int(part) for part in end.split(":"))
        start_minutes = start_hour * 60 + start_minute
        end_minutes = end_hour * 60 + end_minute
        if start_minutes < end_minutes:
            return start_minutes <= current_minutes < end_minutes
        return current_minutes >= start_minutes or current_minutes < end_minutes

    def quiet_hours_end(
        self,
        *,
        user_id: int,
        channel: str,
        now: datetime | None = None,
    ) -> datetime | None:
        """UTC end of the quiet-hours interval active at ``now``.

        The date arithmetic intentionally mirrors ``is_quiet_hours_active``:
        same-day windows end on the local date, while overnight windows end on
        the next local date when the interval started yesterday evening.  The
        wall-clock end is then converted through the user's configured timezone
        so DST transitions are handled by ``ZoneInfo``.
        """
        normalized_channel = str(channel or "").strip().lower()
        if normalized_channel not in self.QUIET_HOURS_CHANNELS:
            return None
        quiet_hours = self.get_preferences(user_id=int(user_id))["quiet_hours"]
        if not bool(quiet_hours.get("enabled")):
            return None
        start = self._normalize_clock(quiet_hours.get("start"), "")
        end = self._normalize_clock(quiet_hours.get("end"), "")
        if not start or not end or start == end:
            return None
        timezone_name = self._normalize_timezone(quiet_hours.get("timezone"), "UTC")
        current_utc = now or datetime.now(timezone.utc)
        if current_utc.tzinfo is None:
            current_utc = current_utc.replace(tzinfo=timezone.utc)
        else:
            current_utc = current_utc.astimezone(timezone.utc)
        tz = ZoneInfo(timezone_name)
        local_now = current_utc.astimezone(tz)
        current_minutes = local_now.hour * 60 + local_now.minute
        start_hour, start_minute = (int(part) for part in start.split(":"))
        end_hour, end_minute = (int(part) for part in end.split(":"))
        start_minutes = start_hour * 60 + start_minute
        end_minutes = end_hour * 60 + end_minute
        if start_minutes < end_minutes:
            active = start_minutes <= current_minutes < end_minutes
            end_date = local_now.date()
        else:
            active = current_minutes >= start_minutes or current_minutes < end_minutes
            end_date = local_now.date()
            if current_minutes >= start_minutes:
                end_date = end_date + timedelta(days=1)
        if not active:
            return None
        local_end = datetime.combine(
            end_date,
            clock_time(hour=end_hour, minute=end_minute),
            tzinfo=tz,
        )
        return local_end.astimezone(timezone.utc)

    def is_enabled(self, *, user_id: int, channel: str) -> bool:
        normalized = str(channel or "").strip().lower()
        if normalized not in self.DEFAULTS:
            return True
        return bool(self.get_preferences(user_id=int(user_id))["channels"].get(normalized, True))

    def enabled_user_ids(
        self,
        *,
        user_ids: list[int] | set[int] | tuple[int, ...],
        channel: str,
    ) -> set[int]:
        """Resolve one notification channel for many users with one store read."""
        normalized_channel = str(channel or "").strip().lower()
        normalized_user_ids = {int(user_id) for user_id in user_ids if int(user_id) > 0}
        if normalized_channel not in self.DEFAULTS:
            return normalized_user_ids
        data = self._load_all()
        enabled: set[int] = set()
        for user_id in normalized_user_ids:
            raw = data.get(str(user_id)) or {}
            value = self._channel_value(raw, normalized_channel)
            if bool(value):
                enabled.add(user_id)
        return enabled


notification_preferences_service = NotificationPreferencesService()
