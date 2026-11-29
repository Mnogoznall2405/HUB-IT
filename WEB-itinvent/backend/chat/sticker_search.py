"""Search predicates over the cached Telegram sticker catalog."""
from __future__ import annotations

import json
import re
from functools import lru_cache
from pathlib import Path

from sqlalchemy import case, func, or_, select

from backend.chat.models import ChatSticker, ChatStickerPack, ChatUserStickerPack


_CLDR_MODULE = (
    Path(__file__).resolve().parents[2]
    / "frontend/src/lib/chat/generated/emojiKeywordData.js"
)
_SKIN_TONES = range(0x1F3FB, 0x1F400)
_WORD = re.compile(r"[^\W_]+", re.UNICODE)
MAX_SEARCH_OFFSET = 5000


def normalize_sticker_search_query(query: str) -> str:
    return query.replace("\ufe0f", "").replace("\ufe0e", "").strip().casefold()


@lru_cache(maxsize=1)
def _emoji_keywords() -> tuple[tuple[str, str], ...]:
    # The generated JS export is a single JSON string; share the data without
    # evaluating JavaScript or maintaining a second version of CLDR.
    _, marker, source = _CLDR_MODULE.read_text(encoding="utf-8").partition(
        "export const EMOJI_KEYWORD_ROWS = "
    )
    if not marker:
        raise ValueError("Missing generated emoji keywords")
    packed = json.loads(source.strip().removesuffix(";"))
    return tuple(
        (emoji.replace("\ufe0f", ""), keywords.casefold())
        for emoji, _, keywords in (row.split("\t", 2) for row in packed.splitlines())
    )


def matching_installed_pack_ids(session, *, user_id: int, query: str) -> list[str]:
    words = _WORD.findall(query)
    if not words:
        return []
    rows = session.execute(
        select(ChatStickerPack.id, ChatStickerPack.title, ChatStickerPack.short_name)
        .join(ChatUserStickerPack, ChatUserStickerPack.pack_id == ChatStickerPack.id)
        .where(ChatUserStickerPack.user_id == user_id)
    )
    return [
        pack_id for pack_id, title, short_name in rows
        if all(word in f"{title} {short_name}".casefold() for word in words)
    ]


def installed_sticker_search_statement(
    *, user_id: int, query: str, matching_pack_ids: list[str], limit: int, offset: int,
):
    query = normalize_sticker_search_query(query)
    emoji = func.replace(func.replace(ChatSticker.emoji, "\ufe0f", ""), "\ufe0e", "")
    words = _WORD.findall(query)
    symbols = "".join(char for char in query if not char.isalnum() and not char.isspace())
    if words:
        base_emoji = emoji
        for codepoint in _SKIN_TONES:
            base_emoji = func.replace(base_emoji, chr(codepoint), "")
        matching_emoji = [
            symbol for symbol, keywords in _emoji_keywords()
            if all(word in keywords for word in words)
        ]
        sticker_match = base_emoji.in_(matching_emoji)
        if any(ord(char) > 127 for char in symbols):
            sticker_match = or_(sticker_match, emoji.contains(symbols, autoescape=True))
        match = or_(sticker_match, ChatSticker.pack_id.in_(matching_pack_ids))
        rank = case((sticker_match, 0), else_=1)
    else:
        match = emoji.contains(query, autoescape=True)
        rank = case((emoji == query, 0), else_=1)

    return (
        select(ChatSticker, ChatStickerPack)
        .select_from(ChatUserStickerPack)
        .join(ChatStickerPack, ChatStickerPack.id == ChatUserStickerPack.pack_id)
        .join(ChatSticker, ChatSticker.pack_id == ChatUserStickerPack.pack_id)
        .where(ChatUserStickerPack.user_id == user_id, match)
        .order_by(
            rank, ChatUserStickerPack.position, ChatUserStickerPack.added_at,
            ChatSticker.pack_id, ChatSticker.sort_order, ChatSticker.id,
        )
        .limit(limit + 1)
        .offset(offset)
    )
