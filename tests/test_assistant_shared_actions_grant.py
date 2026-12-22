"""Shared-actions (v4) grant surface: relay scope selection, grant capability flags
and the grant profile contract.

- _relay_grant mints the v4 actions derivative only for a non-shared verified user
  with the live operator gate; v2/v3 grants are never upgraded into it and an
  already-shared claim always degrades to read-only.
- The grant endpoint advertises shared_inline/mail/web exactly under the relay,
  gate, feature and RBAC preconditions — never otherwise.
- /grant/profile on a v4 token keeps websearch/webfetch RBAC-filtered, never
  advertises the legacy mail intent hint, and carries the shared-actions
  instructions; the read-only shared profile stays web-free.
"""
from __future__ import annotations

import time
from types import SimpleNamespace

import pytest

from backend.assistant_gateway import grants as grants_mod
from backend.assistant_gateway import shared_runtime
from backend.assistant_gateway.grants import (
    AssistantGrantClaims,
    shared_action_grant,
    verify_assistant_grant,
)
from test_assistant_gateway import assistant_runtime  # noqa: F401  (shared fixture)

TRIPLET = ["chat.read", "chat.ai.use", "chat.ai.sandbox"]


def _claims(shared=False):
    return AssistantGrantClaims(
        user_id=42,
        session_id="sess-grant",
        session_generation=grants_mod.assistant_session_generation("sess-grant"),
        binding_id=grants_mod.assistant_binding_id(42, grants_mod.assistant_session_generation("sess-grant")),
        jti="jti-grant",
        issued_at=int(time.time()),
        expires_at=int(time.time()) + 600,
        shared_read_only=shared,
    )


def _grant_user(permissions):
    return SimpleNamespace(id=42, permissions=list(permissions))


def _scope_of(token: str) -> tuple[bool, bool, bool]:
    claims = verify_assistant_grant(token)
    return claims.shared_read_only, claims.shared_drafts, claims.shared_actions


def test_relay_selects_v4_only_under_live_gate(monkeypatch):
    monkeypatch.setenv("HUB_SHARED_OPENCODE_ACTIONS", "1")
    monkeypatch.setenv("MCP_ACT_DRAFT_ENABLED", "1")
    user = _grant_user(TRIPLET + ["tasks.create", "tasks.read", "database.write"])
    token = shared_runtime._relay_grant(_claims(), user)
    assert _scope_of(token) == (False, False, True), "gate + triplet must mint the v4 actions derivative"


def test_relay_never_upgrades_without_gate_or_triplet(monkeypatch):
    monkeypatch.setenv("MCP_ACT_DRAFT_ENABLED", "1")
    monkeypatch.setenv("HUB_SHARED_OPENCODE_DRAFTS", "1")
    user = _grant_user(TRIPLET + ["tasks.create", "tasks.read", "database.write"])
    # Gate off: falls through to the drafts derivative, never v4.
    monkeypatch.delenv("HUB_SHARED_OPENCODE_ACTIONS", raising=False)
    assert _scope_of(shared_runtime._relay_grant(_claims(), user)) == (False, True, False)
    # Gate on but the triplet incomplete: never v4 — and without chat.read the
    # drafts scope is impossible too, so the derivative stays read-only.
    monkeypatch.setenv("HUB_SHARED_OPENCODE_ACTIONS", "1")
    partial = _grant_user(["chat.ai.use", "chat.ai.sandbox", "tasks.create", "tasks.read", "database.write"])
    assert _scope_of(shared_runtime._relay_grant(_claims(), partial)) == (True, False, False)
    # No draft/act capability at all and the actions gate off: read-only.
    monkeypatch.delenv("MCP_ACT_DRAFT_ENABLED", raising=False)
    monkeypatch.delenv("HUB_SHARED_OPENCODE_ACTIONS", raising=False)
    assert _scope_of(shared_runtime._relay_grant(_claims(), user)) == (True, False, False)


def test_relay_never_rescopes_an_already_shared_claim(monkeypatch):
    monkeypatch.setenv("HUB_SHARED_OPENCODE_ACTIONS", "1")
    monkeypatch.setenv("MCP_ACT_DRAFT_ENABLED", "1")
    user = _grant_user(TRIPLET + ["tasks.create", "tasks.read", "database.write"])
    token = shared_runtime._relay_grant(_claims(shared=True), user)
    assert _scope_of(token) == (True, False, False), "a shared claim must degrade to read-only, never upgrade"


def test_shared_action_grant_roundtrip_and_no_rescope(monkeypatch):
    token = shared_action_grant(_claims())
    claims = verify_assistant_grant(token)
    assert claims.shared_actions is True
    assert claims.is_shared is True
    assert claims.shared_read_only is False and claims.shared_drafts is False
    # The drafts derivative rejects any shared claim — the v4 one included.
    with pytest.raises(grants_mod.AssistantGrantError):
        grants_mod.shared_draft_grant(claims)


# --- grant endpoint flags and profile -----------------------------------------

PERMISSIONS_V4 = TRIPLET + ["tasks.create", "tasks.read", "database.write", "chat.write"]


def _v4_user(runtime):
    # Exact mode: the custom list IS the whole effective set — the viewer baseline
    # (which includes mail.access) must not silently widen the RBAC cases here.
    runtime.raw_user["custom_permissions"] = ["permissions.exact"] + list(PERMISSIONS_V4)
    return runtime


def _grant_body(runtime):
    from backend.services.auth_runtime_store_service import auth_runtime_store_service as store

    store.delete("rate_limit", f"assistant_grant:{int(runtime.raw_user['id'])}")
    response = runtime.client.post("/api/v1/assistant/grant", json={}, headers={"Authorization": f"Bearer {runtime.access_jwt}"})
    assert response.status_code == 200, response.text
    return response.json()


def test_grant_flags_follow_relay_gate_and_rbac(assistant_runtime, monkeypatch):
    monkeypatch.setattr("backend.assistant_gateway.router._SHARED_RELAY_ENABLED", True)
    monkeypatch.setenv("HUB_SHARED_OPENCODE_ACTIONS", "1")
    monkeypatch.setenv("MCP_ACT_DRAFT_ENABLED", "1")
    monkeypatch.setenv("MCP_ACT_MAIL_INTENT_ENABLED", "1")
    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "1")
    runtime = _v4_user(assistant_runtime)
    body = _grant_body(runtime)
    assert body["shared_inline_actions"] is True
    assert body["shared_web_permissions"] is True
    # No mail.access on this user: the structured mail capability stays dark.
    assert "shared_mail_actions" not in body
    runtime.raw_user["custom_permissions"] = ["permissions.exact"] + PERMISSIONS_V4 + ["mail.access"]
    body = _grant_body(runtime)
    assert body["shared_mail_actions"] is True
    # Relay disabled: every shared flag disappears.
    monkeypatch.setattr("backend.assistant_gateway.router._SHARED_RELAY_ENABLED", False)
    body = _grant_body(runtime)
    assert "shared_inline_actions" not in body
    assert "shared_mail_actions" not in body
    assert "shared_web_permissions" not in body


def test_grant_flag_and_profile_thread_mail_guidance(assistant_runtime, monkeypatch):
    """shared_mail_thread_drafts rides exactly the structured-mail capability, and the
    v4 profile instructions teach reply/forward drafting only while mail is live."""
    monkeypatch.setattr("backend.assistant_gateway.router._SHARED_RELAY_ENABLED", True)
    monkeypatch.setenv("HUB_SHARED_OPENCODE_ACTIONS", "1")
    monkeypatch.setenv("MCP_ACT_DRAFT_ENABLED", "1")
    monkeypatch.setenv("MCP_ACT_MAIL_INTENT_ENABLED", "1")
    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "1")
    runtime = _v4_user(assistant_runtime)
    # Negative first: without mail.access neither the flag nor any thread tooling.
    body = _grant_body(runtime)
    assert "shared_mail_thread_drafts" not in body
    # Positive: the exact mail capability user gets both flags together.
    runtime.raw_user["custom_permissions"] = ["permissions.exact"] + PERMISSIONS_V4 + ["mail.access"]
    body = _grant_body(runtime)
    assert body["shared_mail_actions"] is True
    assert body["shared_mail_thread_drafts"] is True
    # Profile instructions for this v4 user teach thread drafting, never free-form resend.
    token = _v4_token(runtime)
    response = runtime.client.get("/api/v1/assistant/grant/profile", headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 200, response.text
    markdown = response.json()["instructions"]["markdown"]
    assert "hub_office_action_mail_reply_draft" in markdown
    assert "hub_office_action_mail_forward_draft" in markdown
    assert "source_ref" in markdown
    # Relay off: the flag dies with the rest of the shared surface.
    monkeypatch.setattr("backend.assistant_gateway.router._SHARED_RELAY_ENABLED", False)
    body = _grant_body(runtime)
    assert "shared_mail_thread_drafts" not in body


def test_grant_flags_stay_dark_without_operator_gate(assistant_runtime, monkeypatch):
    monkeypatch.setattr("backend.assistant_gateway.router._SHARED_RELAY_ENABLED", True)
    monkeypatch.delenv("HUB_SHARED_OPENCODE_ACTIONS", raising=False)
    monkeypatch.setenv("MCP_ACT_DRAFT_ENABLED", "1")
    runtime = _v4_user(assistant_runtime)
    runtime.raw_user["custom_permissions"] = ["permissions.exact"] + PERMISSIONS_V4 + ["mail.access"]
    body = _grant_body(runtime)
    assert "shared_mail_actions" not in body
    assert "shared_web_permissions" not in body


def _v4_token(runtime):
    return shared_action_grant(AssistantGrantClaims(
        user_id=int(runtime.raw_user["id"]),
        session_id=runtime.session_id,
        session_generation=grants_mod.assistant_session_generation(runtime.session_id),
        binding_id=grants_mod.assistant_binding_id(int(runtime.raw_user["id"]), grants_mod.assistant_session_generation(runtime.session_id)),
        jti="jti-profile-v4",
        issued_at=int(time.time()),
        expires_at=int(time.time()) + 600,
    ))


def test_grant_profile_v4_keeps_web_rbac_and_never_mail_intent(assistant_runtime, monkeypatch):
    monkeypatch.setenv("HUB_SHARED_OPENCODE_ACTIONS", "1")
    monkeypatch.setenv("MCP_ACT_DRAFT_ENABLED", "1")
    runtime = _v4_user(assistant_runtime)
    token = _v4_token(runtime)
    response = runtime.client.get("/api/v1/assistant/grant/profile", headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 200, response.text
    body = response.json()
    # The legacy mailbox intent hint must never reach the mailbox-free broker runtime.
    assert "mail_draft_intent" not in body
    assert "shared-actions" in body["instructions"]["markdown"]
    # Without the web permissions the toggles stay off even when operators enable them.
    assert body["web"]["websearch_enabled"] is False
    assert body["web"]["webfetch_enabled"] is False


def test_grant_profile_v4_advertises_card_status_but_v2_never(assistant_runtime, monkeypatch):
    monkeypatch.setenv("HUB_SHARED_OPENCODE_ACTIONS", "1")
    monkeypatch.setenv("MCP_ACT_DRAFT_ENABLED", "1")
    runtime = _v4_user(assistant_runtime)
    token = _v4_token(runtime)
    response = runtime.client.get("/api/v1/assistant/grant/profile", headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 200, response.text
    markdown = response.json()["instructions"]["markdown"]
    assert "hub_assistant_card_status" in markdown
    assert "task_id" in markdown
    # v2 read-only shared profile: no status tool, no continuation guidance at all.
    v2 = grants_mod.shared_read_grant(AssistantGrantClaims(
        user_id=int(runtime.raw_user["id"]),
        session_id=runtime.session_id,
        session_generation=grants_mod.assistant_session_generation(runtime.session_id),
        binding_id=grants_mod.assistant_binding_id(int(runtime.raw_user["id"]), grants_mod.assistant_session_generation(runtime.session_id)),
        jti="jti-profile-v2-cs",
        issued_at=int(time.time()),
        expires_at=int(time.time()) + 600,
    ))
    response = runtime.client.get("/api/v1/assistant/grant/profile", headers={"Authorization": f"Bearer {v2}"})
    assert response.status_code == 200, response.text
    assert "hub_assistant_card_status" not in response.json()["instructions"]["markdown"]


def test_grant_profile_v4_denied_once_gate_revoked(assistant_runtime, monkeypatch):
    monkeypatch.delenv("HUB_SHARED_OPENCODE_ACTIONS", raising=False)
    runtime = _v4_user(assistant_runtime)
    token = _v4_token(runtime)
    response = runtime.client.get("/api/v1/assistant/grant/profile", headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 401, response.status_code


def test_grant_profile_read_only_shared_stays_web_free(assistant_runtime, monkeypatch):
    monkeypatch.setenv("HUB_SHARED_OPENCODE_ACTIONS", "1")
    runtime = _v4_user(assistant_runtime)
    token = grants_mod.shared_read_grant(AssistantGrantClaims(
        user_id=int(runtime.raw_user["id"]),
        session_id=runtime.session_id,
        session_generation=grants_mod.assistant_session_generation(runtime.session_id),
        binding_id=grants_mod.assistant_binding_id(int(runtime.raw_user["id"]), grants_mod.assistant_session_generation(runtime.session_id)),
        jti="jti-profile-v2",
        issued_at=int(time.time()),
        expires_at=int(time.time()) + 600,
    ))
    response = runtime.client.get("/api/v1/assistant/grant/profile", headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["web"]["websearch_enabled"] is False
    assert body["web"]["webfetch_enabled"] is False
    assert "shared-actions" not in body["instructions"]["markdown"]
