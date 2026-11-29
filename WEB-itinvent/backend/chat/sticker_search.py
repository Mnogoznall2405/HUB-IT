"""Search predicates over the cached Telegram sticker catalog."""
from __future__ import annotations

import json
import re
from functools import lru_cache
from pathlib import Path

import regex
from sqlalchemy import case, func, or_, select

from backend.chat.models import ChatSticker, ChatStickerPack, ChatUserStickerPack


_CHAT_DATA = Path(__file__).resolve().parents[2] / "frontend/src/lib/chat"
_CLDR_MODULE = _CHAT_DATA / "generated/emojiKeywordData.js"
_SYNONYMS = _CHAT_DATA / "stickerEmojiSynonyms.json"
_TAG_TRANSLATION = dict.fromkeys([0xFE0E, 0xFE0F, *range(0x1F3FB, 0x1F400)])
_GRAPHEME = regex.compile(r"\X")
_EMOJI = regex.compile(r"\p{Extended_Pictographic}|\p{Regional_Indicator}{2}|\u20e3")
_WORD = re.compile(r"[^\W_]+", re.UNICODE)
MAX_SEARCH_OFFSET = 5000


def normalize_sticker_search_query(query: str) -> str:
    return query.replace("\ufe0f", "").replace("\ufe0e", "").strip().casefold()


def _query_parts(query: str) -> tuple[list[str], list[str]]:
    emojis = []
    text = []
    for grapheme in _GRAPHEME.findall(query):
        if _EMOJI.search(grapheme):
            emojis.append(grapheme)
            text.append(" ")
        else:
            text.append(grapheme)
    return _WORD.findall("".join(text)), list(dict.fromkeys(emojis))


@lru_cache(maxsize=1)
def _emoji_keywords() -> dict[str, str]:
    # The generated JS export is a single JSON string; share the data without
    # evaluating JavaScript or maintaining a second version of CLDR.
    _, marker, source = _CLDR_MODULE.read_text(encoding="utf-8").partition(
        "export const EMOJI_KEYWORD_ROWS = "
    )
    if not marker:
        raise ValueError("Missing generated emoji keywords")
    packed = json.loads(source.strip().removesuffix(";"))
    return dict(
        (emoji.translate(_TAG_TRANSLATION), keywords.casefold())
        for emoji, _, keywords in (row.split("\t", 2) for row in packed.splitlines())
    )


@lru_cache(maxsize=1)
def _curated_keywords() -> dict[str, str]:
    return {
        emoji.translate(_TAG_TRANSLATION): keywords.casefold()
        for emoji, keywords in json.loads(_SYNONYMS.read_text(encoding="utf-8")).items()
    }


@lru_cache(maxsize=4096)
def _tag_keywords(raw: str) -> str:
    tag = raw.translate(_TAG_TRANSLATION)
    cldr = _emoji_keywords()
    exact = cldr.get(tag)
    keywords = [exact] if exact else [cldr.get(part, "") for part in _GRAPHEME.findall(tag)]
    keywords.extend(words for emoji, words in _curated_keywords().items() if emoji in tag)
    return " ".join(keywords)


def matching_installed_emoji_tags(session, *, user_id: int, query: str) -> list[str]:
    words, _ = _query_parts(query)
    if not words:
        return []
    tags = session.scalars(
        select(ChatSticker.emoji).distinct()
        .select_from(ChatUserStickerPack)
        .join(ChatSticker, ChatSticker.pack_id == ChatUserStickerPack.pack_id)
        .where(ChatUserStickerPack.user_id == user_id, ChatSticker.emoji != "")
    )
    # Match the stored tags (including sequences) before paginating the results.
    return [tag for tag in tags if all(word in _tag_keywords(tag) for word in words)]


def matching_installed_pack_ids(session, *, user_id: int, query: str) -> list[str]:
    words, _ = _query_parts(query)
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
    *, user_id: int, query: str, matching_pack_ids: list[str], matching_tags: list[str],
    limit: int, offset: int,
):
    query = normalize_sticker_search_query(query)
    emoji = func.replace(func.replace(ChatSticker.emoji, "\ufe0f", ""), "\ufe0e", "")
    words, emojis = _query_parts(query)
    emoji_matches = [emoji.contains(token, autoescape=True) for token in emojis]
    if words:
        sticker_match = or_(ChatSticker.emoji.in_(matching_tags), *emoji_matches)
        match = or_(sticker_match, ChatSticker.pack_id.in_(matching_pack_ids))
        rank = case((sticker_match, 0), else_=1)
    else:
        match = or_(*emoji_matches) if emoji_matches else emoji.contains(query, autoescape=True)
        rank = case((emoji.in_(emojis or [query]), 0), else_=1)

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
