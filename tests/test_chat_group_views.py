"""A live batch must not leak viewer state or mutable preview data between recipients."""
from datetime import datetime, timedelta, timezone

from sqlalchemy import select

from test_chat_presence_and_receipts_service import _raw_user, chat_env  # noqa: F401

from backend.chat import chat_group_limits, chat_group_permissions, chat_group_restrictions, chat_group_settings
from backend.chat.db import chat_write_session
from backend.chat.models import ChatConversationUserState, ChatMember
from backend.services.user_service import user_service


def test_group_preview_counts_every_member_but_enriches_only_visible_profiles(chat_env, monkeypatch):
    service = chat_env["service"]
    group_id = chat_env["group"]["id"]
    with chat_write_session() as session:
        for uid in range(4, 13):
            session.add(ChatMember(conversation_id=group_id, user_id=uid))

    directory = {uid: _raw_user(uid, f"user{uid}", f"User{uid} Example", "operator")
                 for uid in range(1, 13) if uid != 2}
    monkeypatch.setattr(user_service, "get_users_map_by_ids",
                        lambda ids: {uid: directory[uid] for uid in sorted(ids, reverse=True) if uid in directory})
    monkeypatch.setattr(service, "_get_presence_map",
                        lambda *, user_ids: {uid: {"is_online": uid % 2 == 0} for uid in user_ids})
    resolved = []

    def profile(user):
        resolved.append(user["id"])
        return {"city": f"City {user['id']}"}

    monkeypatch.setattr(service._presence_service._work_profile_resolver, "resolve_user", profile)
    reference = service.get_conversation_summary(current_user_id=1, conversation_id=group_id)
    visible = {row["user"]["id"] for row in reference["member_preview"]}
    sender = max(set(directory) - visible)
    service.send_message(current_user_id=sender, conversation_id=group_id, body="hello")
    resolved.clear()
    views = service.get_conversation_summaries_for_users(conversation_id=group_id, user_ids=[1, sender])
    assert views[1]["member_preview"] == reference["member_preview"]
    assert views[1]["member_count"] == 11
    assert views[1]["online_member_count"] == 5
    assert views[1]["last_message_preview"] == f"User{sender}: hello"
    assert views[sender]["last_message_is_own"]
    assert views[sender]["viewer_member_role"] == "member"
    assert len(resolved) <= 6


def test_group_batch_keeps_recipient_state_and_preview_isolated(chat_env):
    service = chat_env["service"]
    group_id = chat_env["group"]["id"]
    service.send_message(current_user_id=1, conversation_id=group_id, body="Встреча")
    with chat_write_session() as session:
        chat_group_settings.save_group_settings(session, group_id, posting_policy="managers")
        chat_group_limits.save_slow_mode(session, group_id, 30)
        chat_group_permissions.save_members_send_files(session, group_id, False)
        chat_group_restrictions.set_restriction(
            session, group_id, 2, duration_seconds=3600, restricted_by_user_id=1,
        )
        state = session.scalar(select(ChatConversationUserState).filter_by(conversation_id=group_id, user_id=2))
        state.last_read_seq = 7
        state.unread_count = 4
        state.unread_mention_count = 2
        state.is_archived = state.is_pinned = state.is_muted = True
        state.muted_until = datetime.now(timezone.utc) + timedelta(hours=1)
        session.add(ChatMember(conversation_id=group_id, user_id=4, left_at=datetime.now(timezone.utc)))

    def views(*ids):
        return service.get_conversation_summaries_for_users(conversation_id=group_id, user_ids=ids)

    batch = views(3, 2, 4, 999, 2, 1)
    assert list(batch) == [1, 2, 3]
    for user_id, view in batch.items():
        assert view == views(user_id)[user_id]
        assert view["posting_policy"] == "managers"
        assert view["slow_mode_seconds"] == 30
        assert view["members_send_files"] is False
        assert view["viewer_restricted"] is (user_id == 2)
        assert bool(view["viewer_restricted_until"]) is (user_id == 2)
        assert view["last_message_is_own"] is (user_id == 1)
    assert batch[1]["last_message_preview"] == "Вы: Встреча"
    assert batch[2]["last_message_preview"] != batch[1]["last_message_preview"]
    assert batch[2]["unread_count"] == 4 and batch[2]["unread_mention_count"] == 2
    assert batch[2]["viewer_last_read_seq"] == 7
    assert batch[2]["is_archived"] and batch[2]["is_pinned"] and batch[2]["is_muted"]
    assert batch[2]["muted_until"]

    # JSON transport would hide aliasing; a server-side consumer edits its own view.
    expected = views(3)[3]
    preview = batch[2]["member_preview"]
    preview[0]["user"]["presence"].clear()
    preview[0]["user"]["full_name"] = "changed"
    preview[0]["member_role"] = "changed"
    preview.pop()
    assert batch[3] == expected
