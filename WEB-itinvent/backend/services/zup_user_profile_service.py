"""Safe HUB user to ZUP workplace profile resolution."""
from __future__ import annotations

import logging
import threading
import time
from collections import defaultdict
from functools import lru_cache
from typing import Any

from backend.services.address_book_service import (
    address_book_service,
    normalize_email,
    normalize_search_text,
    normalize_text,
)


logger = logging.getLogger(__name__)

_REFRESH_RETRY_SEC = 30.0


class ZupUserProfileService:
    """Resolve only non-personal workplace fields from the ZUP address cache.

    Matching order is intentionally strict: full corporate email, corporate
    email login, then a unique exact full name. Ambiguous identities are not
    resolved so one employee can never inherit another employee's profile.
    """

    def __init__(self, source_service: Any = None, *, cache_ttl_sec: float = 300.0) -> None:
        self._source_service = source_service or address_book_service
        self._cache_ttl_sec = max(float(cache_ttl_sec), 1.0)
        self._cache_lock = threading.Lock()
        self._refresh_lock = threading.Lock()
        self._cached_index: tuple[float, dict[str, Any]] | None = None
        self._indexed_items: Any = None

    @staticmethod
    def _account_login(value: Any) -> str:
        normalized = normalize_email(normalize_text(value))
        if not normalized:
            return ""
        if "\\" in normalized:
            normalized = normalized.rsplit("\\", 1)[-1]
        if "/" in normalized and "@" not in normalized:
            normalized = normalized.rsplit("/", 1)[-1]
        return normalized.split("@", 1)[0].strip()

    @staticmethod
    def _unique_profile(index: dict[str, list[dict[str, Any]]], keys: set[str]) -> dict[str, Any] | None:
        candidates: dict[str, dict[str, Any]] = {}
        for key in keys:
            for candidate in index.get(key, []):
                candidates[str(candidate["identity_key"])] = candidate
        if len(candidates) != 1:
            return None
        return dict(next(iter(candidates.values()))["profile"])

    @staticmethod
    def _first_work_contact(items: Any) -> str | None:
        if not isinstance(items, list):
            return None
        for item in items:
            if not isinstance(item, dict):
                continue
            value = normalize_text(item.get("value") or item.get("normalized"))
            if value:
                return value
        return None

    def _build_index(self, cache: dict[str, Any]) -> dict[str, Any]:
        updated_at = normalize_text(cache.get("updated_at")) or None
        email_index: dict[str, list[dict[str, Any]]] = defaultdict(list)
        login_index: dict[str, list[dict[str, Any]]] = defaultdict(list)
        name_index: dict[str, list[dict[str, Any]]] = defaultdict(list)

        for row_number, item in enumerate(cache.get("items") or []):
            if not isinstance(item, dict):
                continue
            employee_code = normalize_text(item.get("employee_code"))
            full_name = normalize_search_text(item.get("full_name"))
            identity_key = employee_code or f"row:{row_number}"
            candidate = {
                "identity_key": identity_key,
                "profile": {
                    "job_title": normalize_text(item.get("position")) or None,
                    "department": normalize_text(item.get("department")) or None,
                    "city": normalize_text(item.get("department_location")) or None,
                    "corporate_email": self._first_work_contact(item.get("work_emails")),
                    "corporate_phone": self._first_work_contact(item.get("work_phones")),
                    "source": "zup",
                    "updated_at": updated_at,
                },
            }
            if full_name:
                name_index[full_name].append(candidate)
            for email_item in item.get("work_emails") or []:
                if not isinstance(email_item, dict):
                    continue
                email = normalize_email(email_item.get("normalized") or email_item.get("value"))
                if not email or "@" not in email:
                    continue
                email_index[email].append(candidate)
                login = self._account_login(email)
                if login:
                    login_index[login].append(candidate)

        # Entries belong to this exact directory version. Replacing the index
        # also discards negative matches and profiles from the old version.
        @lru_cache(maxsize=8192)
        def resolve(username, email, mailbox_login, mailbox_email, full_name):
            accounts = (username, email, mailbox_login, mailbox_email)
            emails = {normalize_email(value) for value in accounts if "@" in value}
            profile = self._unique_profile(email_index, emails)
            if profile is not None:
                return profile
            logins = {login for value in accounts if (login := self._account_login(value))}
            profile = self._unique_profile(login_index, logins)
            if profile is not None:
                return profile
            name = normalize_search_text(full_name)
            return self._unique_profile(name_index, {name}) if name else None

        return {"resolve": resolve}

    def _load_source(self) -> dict[str, Any]:
        cache = self._source_service.load_cache()
        return cache if isinstance(cache, dict) else {}

    def _store_index(self, index: dict[str, Any], ttl_sec: float) -> None:
        self._cached_index = (time.monotonic() + ttl_sec, index)

    def _refresh_index(self) -> None:
        """Rebuild off the request path; the stale index stays in service until the swap."""
        try:
            stale = self._cached_index[1]
            try:
                cache = self._load_source()
                items = cache.get("items")
                if items is not None and items is self._indexed_items:
                    self._store_index(stale, self._cache_ttl_sec)
                    return
                index = self._build_index(cache)
            except Exception:
                logger.exception("Unable to refresh ZUP address-book cache for chat profiles")
                self._store_index(stale, _REFRESH_RETRY_SEC)
                return
            self._indexed_items = items
            self._store_index(index, self._cache_ttl_sec)
        finally:
            self._refresh_lock.release()

    def _get_index(self) -> dict[str, Any]:
        cached = self._cached_index
        if cached is not None:
            if cached[0] <= time.monotonic() and self._refresh_lock.acquire(blocking=False):
                try:
                    threading.Thread(target=self._refresh_index, name="zup-profile-index", daemon=True).start()
                except Exception:
                    self._refresh_lock.release()
                    raise
            return cached[1]
        with self._cache_lock:
            cached = self._cached_index
            if cached is not None:
                return cached[1]
            ttl_sec = self._cache_ttl_sec
            try:
                cache = self._load_source()
            except Exception:
                logger.exception("Unable to load ZUP address-book cache for chat profiles")
                cache = {}
                ttl_sec = _REFRESH_RETRY_SEC
            index = self._build_index(cache)
            self._indexed_items = cache.get("items")
            self._store_index(index, ttl_sec)
            return index

    def warm(self) -> None:
        """Build the first index ahead of the first chat request."""
        self._get_index()

    def resolve_user(self, user: dict[str, Any] | None) -> dict[str, Any] | None:
        if not isinstance(user, dict):
            return None
        lookup = self._get_index()["resolve"]
        profile = lookup(
            normalize_text(user.get("username")), normalize_text(user.get("email")),
            normalize_text(user.get("mailbox_login")), normalize_text(user.get("mailbox_email")),
            normalize_text(user.get("full_name")),
        )
        return dict(profile) if profile is not None else None


zup_user_profile_service = ZupUserProfileService()
