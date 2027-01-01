"""Directory selection shared by people search and direct conversation search."""
from __future__ import annotations

from collections.abc import Iterator
from itertools import islice
from threading import Lock

from backend.chat.utils import normalize_text
from backend.services.user_service import UserService


_SEARCH_FIELDS = ("username", "full_name", "email", "mailbox_email", "mailbox_login")
_PROFILE_FIELDS = (*_SEARCH_FIELDS, "id", "department", "job_title", "role", "avatar_url", "is_active")


class ChatDirectory:
    def __init__(self, users: UserService):
        self._users = users
        self._lock = Lock()
        self._revision = None
        self._rows: tuple[tuple[str, dict], ...] = ()

    def _index(self) -> tuple[tuple[str, dict], ...]:
        from backend.services.ad_users_service import is_hub_service_account_login

        # A concurrent cold search waits for the same build. Do not retain permissions,
        # signatures or session data. The user service owns expiry and invalidation.
        with self._lock:
            revision = self._users.directory_revision(ensure_loaded=True)
            if revision is not None and revision == self._revision:
                return self._rows
            rows = []
            for item in self._users.list_users():
                if int(item.get("id") or 0) <= 0 or not item.get("is_active", True):
                    continue
                if is_hub_service_account_login(item.get("username")):
                    continue
                text = " ".join(normalize_text(item.get(field)) for field in _SEARCH_FIELDS).lower()
                rows.append((text, {key: item[key] for key in _PROFILE_FIELDS if key in item}))
            rows.sort(key=lambda row: (
                (normalize_text(row[1].get("full_name")) or row[1]["username"]).lower(),
                row[1]["username"],
            ))
            result = tuple(rows)
            # Never stamp a late build with the generation of a different directory.
            if revision is not None and revision == self._users.directory_revision():
                self._rows = result
                self._revision = revision
            return result

    def _matches(self, *, current_user_id: int, q: str, limit: int) -> Iterator[dict]:
        viewer = int(current_user_id)
        search = normalize_text(q).lower()
        matches = (
            user for text, user in self._index()
            if int(user["id"]) != viewer and search in text
        )
        return islice(matches, max(1, int(limit)))

    def profiles(self, *, current_user_id: int, q: str, limit: int) -> list[dict]:
        return [
            dict(item)
            for item in self._matches(current_user_id=current_user_id, q=q, limit=limit)
        ]

    def peer_ids(self, *, current_user_id: int, q: str) -> list[int]:
        return [
            int(user["id"])
            for user in self._matches(current_user_id=current_user_id, q=q, limit=200)
        ]
