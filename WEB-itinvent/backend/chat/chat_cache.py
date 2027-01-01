"""In-memory chat runtime cache helpers."""
from __future__ import annotations

from collections.abc import MutableMapping
from contextvars import ContextVar
from datetime import datetime, timedelta, timezone
from typing import TYPE_CHECKING, Any

from backend.chat.chat_read_cache_redis import chat_read_cache_redis
from backend.chat.realtime import resolve_chat_realtime_transport
from backend.chat.utils import normalize_text as _normalize_text
from backend.config import config

if TYPE_CHECKING:
    from backend.chat.service import ChatService


_SHARED_LIST_SIZE = "50"


def _use_shared_cache(bucket: str, extra: str) -> bool:
    # Writers can invalidate only the known list key across nodes. Other page
    # sizes stay local, where a relayed change can drop every size in use.
    if bucket == "conversations" and extra != _SHARED_LIST_SIZE:
        return False
    return chat_read_cache_redis.supports_bucket(bucket)


class ChatRuntimeCache(MutableMapping):
    """Keep entries together by viewer. Access under the existing service lock."""

    def __init__(self):
        self._viewers: dict[str, dict[str, tuple[datetime, Any]]] = {}

    def __getitem__(self, key):
        return self._viewers[key.partition("::")[0]][key]

    def __setitem__(self, key, value):
        self._viewers.setdefault(key.partition("::")[0], {})[key] = value

    def __delitem__(self, key):
        viewer = key.partition("::")[0]
        entries = self._viewers[viewer]
        del entries[key]
        if not entries:
            del self._viewers[viewer]

    def __iter__(self):
        for entries in self._viewers.values():
            yield from entries

    def __len__(self):
        return sum(map(len, self._viewers.values()))

    def clear(self):
        self._viewers.clear()

    def keys_for(self, user_ids):
        return [key for uid in user_ids for key in self._viewers.get(str(uid), ())]


class ChatCache:
    def __init__(self, service: "ChatService") -> None:
        self._service = service
        # Monotonic per-conversation epoch. Every conversation-scoped
        # invalidation bumps it; readers capture it BEFORE their DB fill and
        # only store when it is unchanged — a fill that raced an invalidation
        # cannot re-seed a stale page.
        self._conv_view_epoch: dict[str, int] = {}
        self.shared_thread_writers = (
            resolve_chat_realtime_transport() != "local" or bool(config.redis.url)
        )
        self.thread_revision = 0
        # List cache keys vary only by page size (1..200). Remember the sizes
        # used here, not a second index of every cached user and conversation.
        self._sidebar_sizes: set[str] = set()

    def _viewer_keys(self, user_ids):
        cache = self._service._runtime_cache
        if isinstance(cache, ChatRuntimeCache):
            return cache.keys_for(user_ids)
        return list(cache)

    def invalidate_relayed_sidebar(self, conversation_id: str, user_ids: set[int]) -> None:
        # The writer already invalidated shared keys. Never scan the whole cache
        # or contact Redis for each personal frame on the receiving node.
        with self._service._cache_lock:
            cache = self._service._runtime_cache
            for uid in user_ids:
                cache.pop(self._cache_key(user_id=uid, bucket="unread_summary"), None)
                cache.pop(self._cache_key(user_id=uid, bucket="conversation_detail", extra=conversation_id), None)
                for size in self._sidebar_sizes:
                    cache.pop(self._cache_key(user_id=uid, bucket="conversations", extra=size), None)

    def invalidate_thread_activity(self, conversation_id: str) -> None:
        if self.shared_thread_writers:
            return  # Other workers can write too; reads refresh mutable fields from DB.
        prefix = f"{conversation_id}|"
        with self._service._cache_lock:
            self.thread_revision += 1
            for key in list(self._service._runtime_cache):
                parts = key.split("::", 2)
                if len(parts) == 3 and parts[1] in {"thread_latest", "thread_bootstrap"} and parts[2].startswith(prefix):
                    self._service._runtime_cache.pop(key, None)

    def _conversation_cache_epoch(self, conversation_id: str) -> int:
        normalized = _normalize_text(conversation_id)
        if not normalized:
            return 0
        with self._service._cache_lock:
            return int(self._conv_view_epoch.get(normalized, 0))

    def _bump_conversation_cache_epoch(self, conversation_id: str) -> None:
        normalized = _normalize_text(conversation_id)
        if normalized:
            self._conv_view_epoch[normalized] = int(self._conv_view_epoch.get(normalized, 0)) + 1

    def _cache_key(self, *, user_id: int, bucket: str, extra: str = "") -> str:
        return f"{int(user_id)}::{_normalize_text(bucket)}::{_normalize_text(extra)}"

    def _cache_get(self, *, user_id: int, bucket: str, extra: str = "") -> Any:
        key = self._service._cache_key(user_id=int(user_id), bucket=bucket, extra=extra)
        if _use_shared_cache(bucket, extra):
            redis_value = chat_read_cache_redis.get(key)
            if redis_value is not None:
                return redis_value
        with self._service._cache_lock:
            payload = self._service._runtime_cache.get(key)
            if not payload:
                return None
            expires_at, value = payload
            if expires_at <= datetime.now(timezone.utc):
                self._service._runtime_cache.pop(key, None)
                return None
            return value

    def _cache_set(
        self,
        *,
        user_id: int,
        bucket: str,
        value: Any,
        extra: str = "",
        ttl_sec: int | None = None,
        thread_revision: int | None = None,
        epoch_check: tuple[str, int] | None = None,
        redis_epoch_check: tuple[str, int] | None = None,
    ) -> Any:
        ttl = max(1, int(ttl_sec or self._service.chat_cache_ttl_sec))
        expires_at = datetime.now(timezone.utc) + timedelta(seconds=ttl)
        key = self._service._cache_key(user_id=int(user_id), bucket=bucket, extra=extra)
        with self._service._cache_lock:
            if epoch_check is not None:
                epoch_conv, captured = epoch_check
                if int(self._conv_view_epoch.get(_normalize_text(epoch_conv), 0)) != int(captured):
                    # The conversation was invalidated while this value was
                    # being read — storing it would re-seed the stale page.
                    return value
            # A read started before a toggle must not put stale state back.
            if thread_revision is not None and thread_revision != self.thread_revision:
                return value
            if bucket == "conversations":
                self._sidebar_sizes.add(extra)
            self._service._runtime_cache[key] = (expires_at, value)
        if _use_shared_cache(bucket, extra):
            if redis_epoch_check is not None:
                # Cross-process guard: a local epoch says nothing about
                # invalidations performed by other nodes. The shared
                # generation must still equal what the reader captured
                # before the DB read — enforced atomically in Redis.
                rconv, repoch = redis_epoch_check
                chat_read_cache_redis.set_if_epoch(
                    key, value, ttl,
                    conversation_id=rconv, epoch=repoch,
                )
            else:
                chat_read_cache_redis.set(key, value, ttl)
        return value

    def _invalidate_user_cache(self, *, user_id: int, bucket: str | None = None, extra_prefix: str = "", hard: bool = False) -> None:
        user_prefix = f"{int(user_id)}::"
        bucket_prefix = f"{user_prefix}{_normalize_text(bucket)}::" if bucket else user_prefix
        normalized_extra_prefix = _normalize_text(extra_prefix)
        chat_read_cache_redis.invalidate_prefix(bucket_prefix + normalized_extra_prefix)
        # Soft-invalidate list/summary once: demote a fresh entry to a short serve window.
        # Do NOT extend that window on every message — otherwise under chat storms the
        # sidebar stays permanently stale until the user opens a thread.
        soft_buckets = {"conversations", "unread_summary"}
        soft_ttl = timedelta(seconds=2.5)
        now = datetime.now(timezone.utc)
        with self._service._cache_lock:
            for key in self._viewer_keys([user_id]):
                if not key.startswith(bucket_prefix):
                    continue
                if normalized_extra_prefix:
                    extra = key[len(bucket_prefix):]
                    if not extra.startswith(normalized_extra_prefix):
                        continue
                key_bucket = key.split("::", 2)[1] if "::" in key else ""
                if key_bucket in soft_buckets and not hard:
                    payload = self._service._runtime_cache.get(key)
                    if payload is not None:
                        old_expires, value = payload
                        if old_expires <= now:
                            self._service._runtime_cache.pop(key, None)
                        elif (old_expires - now) > soft_ttl:
                            self._service._runtime_cache[key] = (now + soft_ttl, value)
                        # else already in soft window — leave deadline unchanged
                        continue
                self._service._runtime_cache.pop(key, None)

    def _invalidate_reader_views_after_mark_read(
        self,
        *,
        conversation_id: str,
        user_id: int,
    ) -> None:
        """O(1)-ish invalidate for mark_read: no full runtime-cache scan under lock."""
        normalized_conversation_id = _normalize_text(conversation_id)
        reader_id = int(user_id or 0)
        if not normalized_conversation_id or reader_id <= 0:
            return

        conversations_key = self._service._cache_key(
            user_id=reader_id,
            bucket="conversations",
            extra=_SHARED_LIST_SIZE,
        )
        unread_key = self._service._cache_key(user_id=reader_id, bucket="unread_summary")
        detail_key = self._service._cache_key(
            user_id=reader_id,
            bucket="conversation_detail",
            extra=normalized_conversation_id,
        )
        chat_read_cache_redis.delete_keys([conversations_key, unread_key, detail_key])
        chat_read_cache_redis.bump_conversation_epoch(normalized_conversation_id)
        soft_ttl = timedelta(seconds=2.5)
        now = datetime.now(timezone.utc)
        with self._service._cache_lock:
            self._bump_conversation_cache_epoch(normalized_conversation_id)
            self._service._runtime_cache.pop(unread_key, None)
            self._service._runtime_cache.pop(detail_key, None)
            payload = self._service._runtime_cache.get(conversations_key)
            if payload is not None:
                old_expires, value = payload
                if old_expires <= now:
                    self._service._runtime_cache.pop(conversations_key, None)
                elif (old_expires - now) > soft_ttl:
                    self._service._runtime_cache[conversations_key] = (now + soft_ttl, value)
            # Drop thread caches for this conversation only (prefix match, single user).
            prefix_latest = f"{reader_id}::thread_latest::{normalized_conversation_id}|"
            prefix_bootstrap = f"{reader_id}::thread_bootstrap::{normalized_conversation_id}|"
            for key in self._viewer_keys([reader_id]):
                if key.startswith(prefix_latest) or key.startswith(prefix_bootstrap):
                    self._service._runtime_cache.pop(key, None)

    def _invalidate_conversation_views_for_users(
        self,
        *,
        conversation_id: str,
        user_ids: list[int] | set[int] | tuple[int, ...],
        hard_drop_unread: bool = False,
        hard: bool = False,
    ) -> None:
        normalized_conversation_id = _normalize_text(conversation_id)
        target_user_ids = {int(item) for item in list(user_ids or []) if int(item) > 0}
        if not normalized_conversation_id or not target_user_ids:
            return

        # mark_read fast path: single reader, no full-cache scan.
        if hard_drop_unread and len(target_user_ids) == 1:
            self._invalidate_reader_views_after_mark_read(
                conversation_id=normalized_conversation_id,
                user_id=next(iter(target_user_ids)),
            )
            return

        # Exact Redis deletes for shared list buckets — avoid SCAN-per-user on every send.
        chat_read_cache_redis.delete_keys(
            [
                self._service._cache_key(user_id=user_id, bucket="conversations", extra=_SHARED_LIST_SIZE)
                for user_id in target_user_ids
            ]
            + [
                self._service._cache_key(user_id=user_id, bucket="unread_summary")
                for user_id in target_user_ids
            ]
        )
        # thread_bootstrap is a shared bucket too: without these per-user
        # prefix deletes the Redis copy of a thread page outlived its local
        # invalidation and resurfaced until TTL.
        for target_user_id in target_user_ids:
            chat_read_cache_redis.invalidate_prefix(
                f"{int(target_user_id)}::thread_bootstrap::{normalized_conversation_id}|"
            )
        # Distributed generation bump: fills in flight on ANY node that
        # captured the previous epoch are rejected at write time. Done
        # outside the local lock — this is one redis INCR per coalesced
        # invalidation, not a hot-loop call.
        chat_read_cache_redis.bump_conversation_epoch(normalized_conversation_id)

        soft_buckets = {"conversations", "unread_summary"}
        if hard_drop_unread:
            soft_buckets = {"conversations"}
        soft_ttl = timedelta(seconds=2.5)
        now = datetime.now(timezone.utc)
        with self._service._cache_lock:
            self._bump_conversation_cache_epoch(normalized_conversation_id)
            for key in self._viewer_keys(target_user_ids):
                parts = key.split("::", 2)
                if len(parts) < 2:
                    continue
                try:
                    key_user_id = int(parts[0])
                except (TypeError, ValueError):
                    continue
                if key_user_id not in target_user_ids:
                    continue
                key_bucket = parts[1]
                key_extra = parts[2] if len(parts) > 2 else ""
                if hard_drop_unread and key_bucket == "unread_summary":
                    self._service._runtime_cache.pop(key, None)
                    continue
                if key_bucket in soft_buckets:
                    if hard:
                        self._service._runtime_cache.pop(key, None)
                        continue
                    payload = self._service._runtime_cache.get(key)
                    if payload is None:
                        continue
                    old_expires, value = payload
                    if old_expires <= now:
                        self._service._runtime_cache.pop(key, None)
                    elif (old_expires - now) > soft_ttl:
                        self._service._runtime_cache[key] = (now + soft_ttl, value)
                    continue
                if key_bucket == "conversation_detail" and (
                    key_extra == normalized_conversation_id
                    or key_extra.startswith(normalized_conversation_id)
                ):
                    self._service._runtime_cache.pop(key, None)
                    continue
                if key_bucket in {"thread_latest", "thread_bootstrap"} and key_extra.startswith(
                    f"{normalized_conversation_id}|"
                ):
                    self._service._runtime_cache.pop(key, None)
                    continue
                # Keep unrelated buckets; presence is updated only for the sender on send.

    def _invalidate_conversation_views(self, *, conversation_id: str) -> None:
        """Conversation-scoped invalidation for every locally cached user.

        Used when a cross-node event references a conversation but does not
        enumerate affected members (conversation_room / global broadcasts).
        Conv-scoped buckets are dropped outright; the user list buckets are
        soft-demoted because the member set is unknown.
        """
        normalized_conversation_id = _normalize_text(conversation_id)
        if not normalized_conversation_id:
            return
        chat_read_cache_redis.invalidate_conversation(
            conversation_id=normalized_conversation_id
        )
        soft_buckets = {"conversations", "unread_summary"}
        soft_ttl = timedelta(seconds=2.5)
        now = datetime.now(timezone.utc)
        with self._service._cache_lock:
            self._bump_conversation_cache_epoch(normalized_conversation_id)
            for key in list(self._service._runtime_cache.keys()):
                parts = key.split("::", 2)
                if len(parts) < 2:
                    continue
                key_bucket = parts[1]
                key_extra = parts[2] if len(parts) > 2 else ""
                if key_bucket in soft_buckets:
                    payload = self._service._runtime_cache.get(key)
                    if payload is None:
                        continue
                    old_expires, value = payload
                    if old_expires <= now:
                        self._service._runtime_cache.pop(key, None)
                    elif (old_expires - now) > soft_ttl:
                        self._service._runtime_cache[key] = (now + soft_ttl, value)
                    continue
                if key_bucket == "conversation_detail" and (
                    key_extra == normalized_conversation_id
                    or key_extra.startswith(normalized_conversation_id)
                ):
                    self._service._runtime_cache.pop(key, None)
                    continue
                if key_bucket in {"thread_latest", "thread_bootstrap"} and key_extra.startswith(
                    f"{normalized_conversation_id}|"
                ):
                    self._service._runtime_cache.pop(key, None)
                    continue

    def invalidate_presence_cache(self, *, user_id: int) -> None:
        self._service.invalidate_presence_cache(user_id=user_id)
