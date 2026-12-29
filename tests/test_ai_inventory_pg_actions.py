"""Hidden state: row-lock races and lost acknowledgments require the actual PG operation ledger."""
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from threading import Barrier
from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.orm import sessionmaker

from test_equipment_pg_reads import engine
from test_equipment_pg_writes import write_cluster
from backend.ai_chat import action_cards as cards, inventory_actions as actions
from backend.database import queries
from backend.database.equipment_pg_reads import PostgresEquipmentReads
from backend.models.auth import User
from backend.services import equipment_pg_service as service


USER = User(id=3, username="operator", role="admin", assigned_database="A")


@pytest.fixture
def pg(engine, write_cluster, monkeypatch):
    monkeypatch.setenv("HUBIT_EQUIPMENT_BACKEND", "postgresql")
    monkeypatch.setattr(cards, "transfer_controller", lambda: {"id": 0, "name": ""})
    with engine.begin() as conn:
        conn.execute(text("UPDATE pilot_import.items SET qty=3 WHERE db_id='A' AND id=3"))
        conn.execute(text("UPDATE pilot_import.items SET qty=1,status_no=1,loc_no=1,empl_no=1 WHERE db_id='A' AND id=1"))
    return PostgresEquipmentReads(engine, "A", frozenset({1}), writable=True, request_id=str(uuid4()))


def item(pg, number=1):
    return pg._rows("SELECT * FROM pilot_import.items WHERE db_id=:db AND id=:n", n=number)[0]


def stock(pg):
    return dict(item_id=3, inv_no="123", qty=1, expected_item=queries.consumable_snapshot(item(pg, 3)))


def test_same_action_replays_after_commit_but_two_distinct_cards_cannot_spend_one_snapshot(pg):
    data = stock(pg)
    barrier = Barrier(2)

    def spend(db):
        barrier.wait(5)
        return actions.execute(db, USER, cards.ACTION_CONSUMABLE_CONSUME, data)

    with ThreadPoolExecutor(max_workers=2) as pool:
        first, replay = pool.map(spend, (pg, pg))
    assert first == replay
    assert first["qty_new"] == item(pg, 3)["qty"] == 2
    with pytest.raises(ValueError):
        actions.execute(replace(pg, request_id="other"), USER, cards.ACTION_CONSUMABLE_CONSUME, data)
    with pytest.raises(ValueError):
        actions.execute(pg, USER, cards.ACTION_CONSUMABLE_QTY, data)
    fixed = actions.execute(replace(pg, request_id="adjust"), USER, cards.ACTION_CONSUMABLE_QTY,
                            {**stock(pg), "qty": 0})
    assert fixed["qty_new"] == item(pg, 3)["qty"] == 0


def test_revalidated_transfer_pdf_status_location_and_disallowed_branch(pg, monkeypatch):
    monkeypatch.setattr(service, "render_pdf", lambda details, created_at: b"%PDF-stand")
    with pg.engine.begin() as conn:
        conn.execute(text("""INSERT INTO pilot_import.owners(db_id,owner_no,owner_display_name,owner_dept)
                             VALUES ('A',2,'Петров','ИТ')"""))
    owner = pg._rows("SELECT * FROM pilot_import.owners WHERE db_id=:db AND owner_no=2")[0]
    initial = dict(inv_nos=["123"], expected_items={"123": queries.equipment_change_snapshot(item(pg))})
    transfer = dict(initial, expected_controller={"id": 0, "name": ""}, expected_location={},
                    expected_owner=queries.transfer_owner_snapshot(owner),
                    new_employee_no=2, new_employee="Петров")
    with pytest.raises(ValueError, match="филиалах"):
        actions.execute(pg, USER, cards.ACTION_TRANSFER, transfer)
    with pg.engine.begin() as conn:
        conn.execute(text("UPDATE pilot_import.items SET empl_no=2 WHERE db_id='A' AND id=4"))
        conn.execute(text("UPDATE pilot_import.items SET qty=2 WHERE db_id='A' AND id=1"))
    with pytest.raises(ValueError):
        actions.execute(pg, USER, cards.ACTION_TRANSFER, transfer)
    assert item(pg)["empl_no"] == 1
    with pg.engine.begin() as conn:
        conn.execute(text("UPDATE pilot_import.items SET qty=1 WHERE db_id='A' AND id=1"))
    moved = actions.execute(pg, USER, cards.ACTION_TRANSFER, transfer)
    assert moved["success"] and item(pg)["empl_no"] == 2
    assert service.download(pg, USER, moved["acts"][0]["act_id"]) == b"%PDF-stand"
    assert actions.execute(pg, USER, cards.ACTION_TRANSFER, transfer)["acts"] == moved["acts"]
    with pytest.raises(ValueError):
        actions.execute(replace(pg, request_id="stale"), USER, cards.ACTION_STATUS_CHANGE,
                        dict(initial, new_status_no=8, new_status="Списано"))
    initial["expected_items"]["123"] = queries.equipment_change_snapshot(item(pg))
    move = dict(initial, new_branch_no=1, new_location_no=2, new_branch="Центр", new_location="Зал")
    with pytest.raises(PermissionError):
        actions.execute(replace(pg, request_id="blocked"), USER, cards.ACTION_LOCATION_CHANGE,
                        dict(move, new_branch_no=2))
    actions.execute(replace(pg, request_id="location"), USER, cards.ACTION_LOCATION_CHANGE, move)
    assert item(pg)["loc_no"] == 2
    initial["expected_items"]["123"] = queries.equipment_change_snapshot(item(pg))
    actions.execute(replace(pg, request_id="status"), USER, cards.ACTION_STATUS_CHANGE,
                    dict(initial, new_status_no=8, new_status="Списано"))
    assert item(pg)["status_no"] == 8


@pytest.mark.parametrize("kind", sorted(cards.ACTION_WORKS_TYPES))
def test_work_uses_only_scoped_pg_journal_and_updates_note_once(pg, kind):
    snapshot = queries.work_equipment_snapshot(item(pg))
    payload = dict(expected_item=snapshot, equipment_id=1, db_name="A", inv_no="123", serial_number="AB-17",
                   employee="Иванова", model_name="LaserJet", manufacturer="HP", cartridge_color="black",
                   component_type="ram", component_model="DDR4")
    with pytest.raises(ValueError):
        actions.execute(replace(pg, scope=frozenset({2})), USER, kind, payload)
    result = actions.execute(pg, USER, kind, payload)
    assert result["work_recorded"] and result["note_status"] == "updated"
    assert actions.execute(pg, USER, kind, payload) == result
    assert len(pg._rows("SELECT * FROM pilot_ops.works WHERE db_id=:db AND operation_id=:id",
                        id=result["operation_id"])) == 1
    assert "IT-" in item(pg)["descr"]


def test_card_is_pinned_to_backend_and_readonly_mode_cannot_prepare_writes(monkeypatch):
    monkeypatch.setenv("HUBIT_EQUIPMENT_BACKEND", "postgresql")
    data = actions.pin_backend({"_inventory_backend": "sqlserver"})
    with pytest.raises(ValueError):
        actions.write_catalog("A", {}, "ticket")
    monkeypatch.setenv("HUBIT_EQUIPMENT_BACKEND", "sqlserver")
    with pytest.raises(ValueError):
        actions.write_catalog("A", data, "ticket")
    monkeypatch.setenv("HUBIT_EQUIPMENT_BACKEND", "postgresql-readonly")
    with pytest.raises(PermissionError):
        actions.pin_backend({})
    with pytest.raises(PermissionError):
        actions.write_catalog("A", data, "ticket")


@pytest.fixture
def card_user(pg, monkeypatch):
    from backend.ai_chat import access, inventory_scope
    from backend.ai_chat.tools import context
    from backend.appdb.models import APP_SCHEMA, AppAiPendingAction

    app_engine = pg.engine.execution_options(schema_translate_map={APP_SCHEMA: None})
    AppAiPendingAction.__table__.create(app_engine, checkfirst=True)
    maker = sessionmaker(bind=app_engine, expire_on_commit=False)
    monkeypatch.setattr(cards, "app_session", maker.begin)
    monkeypatch.setattr(access, "require_conversation_access", lambda *args, **kwargs: None)
    monkeypatch.setattr(context, "resolve_effective_database_id", lambda **kwargs: "A")
    monkeypatch.setattr(inventory_scope, "_engine", lambda *, writable: pg.engine)
    monkeypatch.setattr(inventory_scope.database_catalog, "get_all_db_configs", lambda: [{"id": "A"}])
    monkeypatch.setattr(inventory_scope.it_object_branch_scope, "branch_scope", lambda user, db: pg.scope)
    monkeypatch.setattr(queries, "get_db", lambda *a, **k: pytest.fail("Legacy database"))
    monkeypatch.setattr(cards, "_execute_consumable", lambda **kwargs: pytest.fail("Legacy execution"))
    return USER.model_copy(update={"role": "viewer", "use_custom_permissions": True,
                                   "custom_permissions": [cards.PERM_DATABASE_WRITE]})


def test_approval_owner_and_write_permission_rechecked_before_scoped_pg_dispatch(pg, card_user):
    actor = card_user
    draft = cards.create_pending_action(
        action_type=cards.ACTION_CONSUMABLE_CONSUME, database_id="A", run_id="approval",
        conversation_id=str(uuid4()), requester_user_id=actor.id,
        payload={**stock(pg), "_inventory_backend": "sqlserver"}, preview={"title": "Списание"})
    with pytest.raises(PermissionError):
        cards.confirm_action(action_id=draft["id"], current_user=actor.model_copy(update={"id": 8}))
    with pytest.raises(PermissionError):
        cards.confirm_action(action_id=draft["id"], current_user=actor.model_copy(update={"custom_permissions": []}))
    assert item(pg, 3)["qty"] == 3
    confirmed = cards.confirm_action(action_id=draft["id"], current_user=actor)
    assert confirmed["status"] == "confirmed", confirmed.get("error_text")
    assert cards.confirm_action(action_id=draft["id"], current_user=actor)["result"] == confirmed["result"]
    assert item(pg, 3)["qty"] == 2


def test_transfer_draft_uses_pinned_owner_location_and_pg_act_without_legacy_or_chat(pg, card_user, monkeypatch):
    from backend.ai_chat.inventory_scope import action_scope

    monkeypatch.setattr(service, "render_pdf", lambda details, created_at: b"%PDF-stand")
    monkeypatch.setattr(cards, "get_act_record", lambda *args: pytest.fail("Legacy act storage"))
    delivered = []

    def capture(*, row, result, current_user, pg):
        delivered.append(service.download(pg, current_user, result["acts"][0]["act_id"]))
        return {"sent_count": 1}

    monkeypatch.setattr(cards, "_send_transfer_acts_to_chat", capture)
    with pg.engine.begin() as conn:
        conn.execute(text("""INSERT INTO pilot_import.owners(db_id,owner_no,owner_display_name,owner_dept)
                             VALUES ('A',3,'Сидоров','ИТ')"""))
        conn.execute(text("UPDATE pilot_import.items SET empl_no=3 WHERE db_id='A' AND id=4"))
    with action_scope(card_user):
        draft = cards.build_transfer_draft(
            conversation_id=str(uuid4()), requester_user_id=card_user.id, run_id="transfer", database_id="A",
            payload=dict(inv_nos=["123"], new_employee_no=3, new_employee="Сидоров", branch_no=1, loc_no=2))
    assert draft["preview"]["target"]["location_name"] == "Зал"
    assert item(pg)["empl_no"] == 1
    result = cards.confirm_action(action_id=draft["id"], current_user=card_user)
    assert result["status"] == "confirmed", result.get("error_text")
    cards.confirm_action(action_id=draft["id"], current_user=card_user)
    assert item(pg)["empl_no"] == 3 and item(pg)["loc_no"] == 2
    assert delivered == [b"%PDF-stand"]


def test_inconsistent_room_is_refused_before_approval(pg, card_user):
    from backend.ai_chat.inventory_scope import action_scope

    # Room 1 was referenced historically but is missing in the authoritative loc_branch relation.
    with action_scope(card_user), pytest.raises(ValueError):
        cards.build_location_change_draft(
            database_id="A", run_id="check", conversation_id=str(uuid4()), requester_user_id=card_user.id,
            payload=dict(inv_nos=["123"], new_branch_no=1, new_location_no=1))


def test_scoped_edits_apply_only_after_approval(pg, card_user):
    from backend.ai_chat.inventory_scope import action_scope

    def prepare(builder, **params):
        with action_scope(card_user):
            return builder(database_id="A", run_id="check", conversation_id=str(uuid4()),
                           requester_user_id=card_user.id, **params)

    def confirm(draft):
        result = cards.confirm_action(action_id=draft["id"], current_user=card_user)
        assert result["status"] == "confirmed", result.get("error_text")
        return result["result"]

    confirm(prepare(cards.build_location_change_draft,
                    payload=dict(inv_nos=["123"], new_branch_no=1, new_location_no=2)))
    assert item(pg)["loc_no"] == 2
    confirm(prepare(cards.build_status_change_draft, payload=dict(inv_nos=["123"], new_status="Списано")))
    assert item(pg)["status_no"] == 8
    recorded = confirm(prepare(cards.build_works_draft, action_type=cards.ACTION_WORKS_BATTERY,
                               payload=dict(serial_number="AB-17")))
    assert recorded["work_recorded"]
    draft = prepare(cards.build_consumable_draft, action_type=cards.ACTION_CONSUMABLE_QTY,
                    payload=dict(item_id=3, qty=4))
    with pytest.raises(ValueError):
        cards.confirm_action(action_id=draft["id"], current_user=card_user, payload_overrides={"qty": 9})
    assert item(pg, 3)["qty"] == 3
    assert confirm(draft)["qty_new"] == 4


def test_lost_post_commit_act_read_never_duplicates_a_transfer(pg, monkeypatch):
    owner = pg._rows("SELECT * FROM pilot_import.owners WHERE db_id=:db AND owner_no=1")[0]
    data = dict(inv_nos=["123"], expected_items={"123": queries.equipment_change_snapshot(item(pg))},
                expected_controller={"id": 0, "name": ""}, expected_location={},
                expected_owner=queries.transfer_owner_snapshot(owner),
                new_employee_no=1, new_employee="Иванова")
    attempts = []

    def interrupted_read(pg, user, act_id):
        attempts.append(act_id)
        if len(attempts) == 1:
            raise RuntimeError("simulated private connection details")
        return b"%PDF-stand"

    monkeypatch.setattr(service, "download", interrupted_read)
    first = actions.execute(pg, USER, cards.ACTION_TRANSFER, data)
    assert first["outcome"] == "unknown" and "private" not in first["message"]
    replay = actions.execute(pg, USER, cards.ACTION_TRANSFER, data)
    assert replay["success"] and attempts == [replay["acts"][0]["act_id"]] * 2
