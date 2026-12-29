"""Critical visibility boundaries shared by inventory tools, downloads and mail."""
from contextlib import contextmanager
from types import SimpleNamespace

import pytest

from backend.ai_chat import inventory_scope, report_scope
from backend.ai_chat.tools import it_reports, self_service
from backend.database import equipment_pg_context
from test_assistant_mcp_act_draft import act_runtime, mail_intent_runtime, saved_doc_runtime  # noqa: F401


def test_report_bindings_are_scoped_read_only_and_removed_after_failure(monkeypatch):
    seen = []
    user = SimpleNamespace(id=8)
    monkeypatch.setenv("HUBIT_EQUIPMENT_BACKEND", "postgresql")
    monkeypatch.setattr(report_scope, "report_databases", lambda *_: ("A", "B"))

    def catalog(db, *, report):
        seen.append((db, report))
        return SimpleNamespace(db_id=db, writable=False)

    monkeypatch.setattr(inventory_scope, "catalog", catalog)

    @equipment_pg_context.routed
    def get_equipment_by_inv(inv_no, db_id):
        return "outside"

    with pytest.raises(RuntimeError, match="abort"):
        with report_scope.computer_catalogs(user, "A", "all"):
            with pytest.raises(PermissionError):
                get_equipment_by_inv(1, "C")
            raise RuntimeError("abort")
    assert seen == [("A", True), ("B", True)]
    assert get_equipment_by_inv(1, "C") == "outside"


def test_reminders_hidden_if_original_or_current_branch_unavailable(monkeypatch):
    monkeypatch.setenv("HUBIT_EQUIPMENT_BACKEND", "postgresql")
    context = SimpleNamespace(user_id=8)
    calls = []

    def row(branch, *numbers):
        return {"details": {"branches": [branch], "pending_groups": [{"inv_nos": numbers}],
                            "completed_groups": [], "assignee_user_id": 8}}

    rows = [row(1, "100"), row(2, "200"), row(1, "100", "300")]

    def cards(numbers):
        calls.append(numbers)
        return [{"inv_no": "100"}, {"inv_no": "200"}]

    pg = SimpleNamespace(scope={1}, cards=cards, _rows=lambda query, **params: rows)
    monkeypatch.setattr(inventory_scope, "catalog", lambda _: pg)
    assert it_reports._pending_reminders(context, "A", 8) == [rows[0]["details"]]
    assert calls == [{"100", "300"}]
    with pytest.raises(PermissionError):
        it_reports._pending_reminders(context, None, None)


def test_hidden_reminders_cannot_exhaust_first_page(monkeypatch):
    monkeypatch.setenv("HUBIT_EQUIPMENT_BACKEND", "postgresql-readonly")
    context = SimpleNamespace(user_id=8, raise_if_cancelled=lambda: None)
    item = {"assignee_user_id": 8, "branches": [1], "completed_groups": [],
            "pending_groups": [{"inv_nos": ["123"]}]}
    hidden = [{"id": str(n), "details": {**item, "branches": [2]}} for n in range(200)]

    def page(query, *, actor, after, **params):
        assert actor == 8
        if after is None:
            return hidden
        assert after == "199"
        return [{"id": "200", "details": item}]

    pg = SimpleNamespace(scope={1}, cards=lambda numbers: [{"inv_no": "123"}], _rows=page)
    monkeypatch.setattr(inventory_scope, "catalog", lambda _: pg)
    assert it_reports._pending_reminders(context, "A", 8) == [item]


def test_digest_reboot_uses_the_recipient_scope(monkeypatch):
    from backend.ai_chat import it_digest

    context = SimpleNamespace(user_payload={"id": 8, "username": "alice"}, user_id=8)

    def scoped_records(ctx):
        assert inventory_scope._actor().id == ctx.user_id
        return [{"hostname": "visible", "ops_health": {"pending_reboot": True}}]

    monkeypatch.setattr(it_reports, "_visible_computer_records", scoped_records)
    assert it_digest._pending_reboot_data(context)["items"][0]["hostname"] == "visible"
    with pytest.raises(PermissionError):
        inventory_scope._actor()


def test_direct_tool_errors_hide_query_details(monkeypatch):
    from backend.ai_chat.tools import computers

    def unavailable(**kwargs):
        raise RuntimeError("internal detail: inventory-query")

    monkeypatch.setattr(computers, "search_computers", unavailable)
    tool = computers.ComputersGetTool()
    result = tool.execute(context=SimpleNamespace(), args=computers.ComputersGetArgs(hostname="test-pc"))
    assert not result.ok and "inventory-query" not in result.error


def test_hidden_email_of_dismissed_employee_cannot_match_another_by_name(monkeypatch):
    from datetime import date
    from backend.ai_chat import inventory_queries
    from backend.services.address_book_service import address_book_service

    def lookup(*, email, db_id):
        return {"restricted_email": True} if email == "hidden@example.test" else {"email": [42]}

    monkeypatch.setattr(address_book_service, "load_cache", lambda: {
        "dismissed_items": [
            {"full_name": "A", "dismissal_date": date.today().isoformat(), "work_emails": ["hidden@example.test"]},
            {"full_name": "B", "dismissal_date": date.today().isoformat(), "work_emails": ["shown@example.test"]},
        ],
    })
    monkeypatch.setattr(inventory_queries, "find_owner_nos_by_identity", lookup)
    monkeypatch.setattr(inventory_queries, "get_equipment_by_owner", lambda *_: [{"inv_no": "100"}])
    result = it_reports.DismissedWithEquipmentTool().execute(
        context=SimpleNamespace(effective_database_id="A"), args=it_reports.DismissedWithEquipmentArgs(),
    )
    assert result.ok and [row["full_name"] for row in result.data["items"]] == ["B"]


def test_report_preview_rechecks_current_actor_without_tool_or_confirmation(mail_intent_runtime, monkeypatch):
    import test_assistant_mcp_act_draft as act

    runtime = mail_intent_runtime
    act._report_setup(runtime, monkeypatch)
    monkeypatch.setenv("HUBIT_EQUIPMENT_BACKEND", "postgresql-readonly")
    branches = {1}

    def catalog(db, *, report):
        assert inventory_scope._actor().id == 99 and db == "fleet" and not report
        return SimpleNamespace(db_id=db, scope=frozenset(branches), writable=False)

    monkeypatch.setattr(inventory_scope, "catalog", catalog)
    created = act._mi_call(act._mi_client(), runtime, act._report_args(), meta=act._mi_meta())
    act._mi_assert_success(created)
    row = act._report_row(runtime)
    portal = act._obs_client(act._portal_user(perms=act.REPORT_PERMS))
    url = f"/api/v1/assistant/reports/mail/{row.id}/cleaning.xlsx"
    assert portal.get(url).status_code == 200
    branches.clear()
    assert portal.get(url).status_code == 404
    assert not runtime.saved.sends


def test_self_login_does_not_override_branch_or_database(monkeypatch):
    from backend.api.v1 import inventory
    from backend.services import inventory_read

    monkeypatch.setenv("HUBIT_EQUIPMENT_BACKEND", "postgresql-readonly")
    context = SimpleNamespace(user_id=8, user_payload={"id": 8, "username": "alice", "role": "viewer"})
    identity = SimpleNamespace(user_id=8, ad_login="alice", database_id="A")
    allowed, other, hidden = "AABBCCDD0001", "AABBCCDD0002", "AABBCCDD0003"

    @contextmanager
    def bound(db):
        assert db == "A"
        yield

    def load(mac):
        assert mac == allowed
        return {"mac_address": mac, "user_login": "alice"}

    monkeypatch.setattr(inventory_scope, "bound", bound)
    monkeypatch.setattr(inventory, "_software_visibility_records", lambda **kwargs: {
        allowed: {"mac_address": allowed, "database_id": "A"},
        other: {"mac_address": other, "database_id": "B"},
    })
    monkeypatch.setattr(self_service, "_ad_last_logon_hostnames", lambda _: ["shared"])
    store = SimpleNamespace(search_host_keys=lambda *args: {allowed, other, hidden})
    monkeypatch.setattr(inventory_read, "get_inventory_app_store", lambda: store)
    monkeypatch.setattr(inventory_read, "get_inventory_host", load)
    visible = self_service._self_visible_macs(identity, context)
    assert [host["mac_address"] for host in self_service._my_hosts(
        identity, [{"mac_address": hidden}], visible_macs=visible,
    )] == [allowed]


def test_cleaning_requires_current_catalog_even_with_sql_connection_available(monkeypatch):
    from backend.json_db.works import WorksManager

    monkeypatch.setenv("HUBIT_EQUIPMENT_BACKEND", "postgresql")
    manager = WorksManager(data_manager=SimpleNamespace(), strict_inventory=True)
    with pytest.raises(RuntimeError, match="каталог"):
        manager._load_inventory_with_context("A")
    with equipment_pg_context.bind(SimpleNamespace(db_id="B")):
        with pytest.raises(RuntimeError, match="каталог"):
            manager._load_inventory_with_context("A")


def test_cleaning_bundle_rechecks_scope_in_the_right_catalog(monkeypatch):
    from backend.ai_chat import report_bundle
    from backend.services import it_object_branch_scope

    user = SimpleNamespace(id=8, is_active=True, role="viewer")
    scopes = {"A": {1}, "B": {2}}
    monkeypatch.setenv("HUBIT_EQUIPMENT_BACKEND", "postgresql-readonly")
    monkeypatch.setattr(report_bundle, "_has_permission", lambda *args: True)
    monkeypatch.setattr(report_scope, "report_databases", lambda *_: ("A", "B"))
    monkeypatch.setattr(it_object_branch_scope, "branch_scope", lambda u, db: scopes[db])

    def catalog(db, *, report):
        assert report
        return SimpleNamespace(
            db_id=db, scope=scopes[db], writable=False,
            _rows=lambda _: [{"id": 1, "name": "North"}, {"id": 2, "name": "South"}],
        )

    monkeypatch.setattr(inventory_scope, "catalog", catalog)
    with inventory_scope.action_scope(user):
        first = report_bundle._scope_fingerprint(user, "A", ["cleaning.xlsx"], "all")
        scopes["B"] = set()
        second = report_bundle._scope_fingerprint(user, "A", ["cleaning.xlsx"], "all")
    assert first != second
    assert equipment_pg_context.current() is None
