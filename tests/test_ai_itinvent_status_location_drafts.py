"""Regression tests for the ITINVENT status/location action-card chain.

These units cover validation logic whose failure cannot be observed through the
tool boundary alone: exact-name resolution of status/branch/location, rejection
of unresolved or ambiguous targets, consumable inventory-number normalization,
and the payload contract handed to the execution services.
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"
if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

from backend.ai_chat import action_cards


@pytest.fixture()
def captured_cards(monkeypatch):
    captured = []

    def fake_create_pending_action(**kwargs):
        captured.append(kwargs)
        return {"id": "card-1", "action_type": kwargs["action_type"], "payload": kwargs["payload"]}

    monkeypatch.setattr(action_cards, "create_pending_action", fake_create_pending_action)
    return captured


@pytest.fixture()
def equipment_rows(monkeypatch):
    rows = {
        "157613": {"INV_NO": 157613.0, "MODEL_NAME": "Panasonic KX-TRA60RU", "FIO": "Тенин Сергей"},
    }
    monkeypatch.setattr(action_cards.queries, "get_equipment_by_inv", lambda inv, db: rows.get(str(inv)))
    return rows


def _draft_kwargs(payload):
    return {
        "conversation_id": "conv-1",
        "run_id": "run-1",
        "requester_user_id": 1,
        "database_id": "ITINVENT",
        "payload": payload,
    }


def test_status_draft_resolves_exact_status_name(monkeypatch, captured_cards, equipment_rows):
    monkeypatch.setattr(
        action_cards.queries,
        "get_all_statuses",
        lambda db: [{"STATUS_NO": 3, "STATUS_NAME": "Сломан"}, {"STATUS_NO": 1, "STATUS_NAME": "Работает"}],
    )
    monkeypatch.setattr(action_cards.queries, "get_status_by_no", lambda no, db: {"STATUS_NO": no, "STATUS_NAME": "Сломан"})

    card = action_cards.build_status_change_draft(**_draft_kwargs({"inv_nos": ["157613"], "new_status": "сломан"}))

    assert card["action_type"] == action_cards.ACTION_STATUS_CHANGE
    payload = captured_cards[0]["payload"]
    assert payload["new_status_no"] == 3
    assert payload["new_status"] == "Сломан"
    preview = captured_cards[0]["preview"]
    assert preview["target"]["status_no"] == 3
    assert preview["items"][0]["inv_no"] == "157613"


def test_status_draft_rejects_unknown_status(monkeypatch, captured_cards, equipment_rows):
    monkeypatch.setattr(action_cards.queries, "get_all_statuses", lambda db: [{"STATUS_NO": 1, "STATUS_NAME": "Работает"}])
    monkeypatch.setattr(action_cards.queries, "get_status_by_no", lambda no, db: None)

    with pytest.raises(ValueError, match="not resolved exactly"):
        action_cards.build_status_change_draft(**_draft_kwargs({"inv_nos": ["157613"], "new_status": "zzz-nope"}))
    assert not captured_cards


def test_status_draft_rejects_unknown_equipment(monkeypatch, captured_cards, equipment_rows):
    with pytest.raises(ValueError, match="Equipment not found"):
        action_cards.build_status_change_draft(**_draft_kwargs({"inv_nos": ["99999999"], "new_status_no": 3}))
    assert not captured_cards


def test_location_draft_resolves_branch_and_location(monkeypatch, captured_cards, equipment_rows):
    monkeypatch.setattr(
        action_cards.queries,
        "get_all_branches",
        lambda db: [{"BRANCH_NO": 6, "BRANCH_NAME": "г.Тюмень, Герцена 55"}],
    )
    monkeypatch.setattr(
        action_cards.queries,
        "get_all_locations",
        lambda db: [{"loc_no": 1, "loc_name": "Склад"}],
    )
    monkeypatch.setattr(action_cards.queries, "get_branch_by_no", lambda no, db: {"BRANCH_NO": no})
    monkeypatch.setattr(action_cards.queries, "get_location_by_no", lambda no, db: {"loc_no": no})
    monkeypatch.setattr(action_cards.queries, "is_location_in_branch", lambda loc, br, db: True)

    card = action_cards.build_location_change_draft(
        **_draft_kwargs({"inv_nos": ["157613"], "new_branch": "г.Тюмень, Герцена 55", "new_location": "Склад"})
    )

    assert card["action_type"] == action_cards.ACTION_LOCATION_CHANGE
    payload = captured_cards[0]["payload"]
    assert payload["new_branch_no"] == 6
    assert payload["new_location_no"] == 1


def test_location_draft_rejects_location_outside_branch(monkeypatch, captured_cards, equipment_rows):
    monkeypatch.setattr(action_cards.queries, "get_all_branches", lambda db: [{"BRANCH_NO": 6, "BRANCH_NAME": "B"}])
    monkeypatch.setattr(action_cards.queries, "get_all_locations", lambda db: [{"loc_no": 1, "loc_name": "L"}])
    monkeypatch.setattr(action_cards.queries, "get_branch_by_no", lambda no, db: {"BRANCH_NO": no})
    monkeypatch.setattr(action_cards.queries, "get_location_by_no", lambda no, db: {"loc_no": no})
    monkeypatch.setattr(action_cards.queries, "is_location_in_branch", lambda loc, br, db: False)

    with pytest.raises(ValueError, match="does not belong"):
        action_cards.build_location_change_draft(
            **_draft_kwargs({"inv_nos": ["157613"], "new_branch_no": 6, "new_location_no": 1})
        )
    assert not captured_cards


def test_location_draft_rejects_ambiguous_branch_name(monkeypatch, captured_cards, equipment_rows):
    monkeypatch.setattr(
        action_cards.queries,
        "get_all_branches",
        lambda db: [{"BRANCH_NO": 6, "BRANCH_NAME": "Склад"}, {"BRANCH_NO": 7, "BRANCH_NAME": "Склад"}],
    )
    with pytest.raises(ValueError, match="not resolved exactly"):
        action_cards.build_location_change_draft(
            **_draft_kwargs({"inv_nos": ["157613"], "new_branch": "склад", "new_location_no": 1})
        )
    assert not captured_cards


def test_consumable_resolver_matches_float_inventory_numbers(monkeypatch):
    monkeypatch.setattr(
        action_cards.queries,
        "get_consumables_lookup",
        lambda db_id, limit: [{"ID": 4247, "INV_NO": 157526.0, "QTY": 8}],
    )
    row = action_cards._resolve_consumable_item(database_id="ITINVENT", payload={"inv_no": "157526"})
    assert row["ID"] == 4247


def test_consumable_resolver_raises_for_unknown_item(monkeypatch):
    monkeypatch.setattr(action_cards.queries, "get_consumables_lookup", lambda db_id, limit: [])
    with pytest.raises(ValueError, match="not found"):
        action_cards._resolve_consumable_item(database_id="ITINVENT", payload={"inv_no": "157526"})


def test_location_executor_maps_draft_payload_keys(monkeypatch):
    captured = {}

    def fake_service(*, payload, db_id, current_user, operation_id=None):
        captured.update(payload)
        return {"success_count": 1, "failed_count": 0, "transferred": [], "failed": []}

    monkeypatch.setattr(action_cards, "execute_equipment_location_transfer", fake_service)
    result = action_cards._execute_location_change(
        payload={"inv_nos": ["157613"], "new_branch_no": 6, "new_location_no": 1},
        database_id="ITINVENT",
        current_user=None,
    )
    assert captured["branch_no"] == 6
    assert captured["loc_no"] == 1
    assert result["success"] is True


def test_status_executor_marks_partial_failure_unsuccessful(monkeypatch):
    def fake_service(*, payload, db_id, current_user):
        return {
            "success_count": 1,
            "failed_count": 1,
            "transferred": [{"inv_no": "1"}],
            "failed": [{"inv_no": "2", "message": "not found"}],
        }

    monkeypatch.setattr(action_cards, "execute_equipment_status_change", fake_service)
    result = action_cards._execute_status_change(
        payload={"inv_nos": ["1", "2"], "new_status_no": 3},
        database_id="ITINVENT",
        current_user=None,
    )
    assert result["success"] is False
    assert "not found" in result["message"]


def test_dispatcher_covers_new_and_legacy_action_types():
    # Legacy rows persisted the draft tool id as action_type before dispatcher
    # support existed; both spellings must stay routed.
    assert action_cards.LEGACY_ACTION_STATUS_CHANGE in action_cards.ACTION_STATUS_CHANGE_TYPES
    assert action_cards.LEGACY_ACTION_LOCATION_CHANGE in action_cards.ACTION_LOCATION_CHANGE_TYPES
    assert action_cards.ACTION_STATUS_CHANGE in action_cards.ACTION_STATUS_CHANGE_TYPES
    assert action_cards.ACTION_LOCATION_CHANGE in action_cards.ACTION_LOCATION_CHANGE_TYPES
