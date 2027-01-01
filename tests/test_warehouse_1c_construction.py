from __future__ import annotations

from datetime import date
from pathlib import Path
import sys

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient


ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = ROOT / "WEB-itinvent"
if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

from backend.api import deps  # noqa: E402
from backend.api.v1 import construction as construction_api  # noqa: E402
from backend.models.auth import User  # noqa: E402
from backend.models.construction import ConstructionObjectSaveRequest  # noqa: E402
from backend.services import warehouse_1c_process_dispatcher  # noqa: E402
from backend.services.warehouse_1c_construction import (  # noqa: E402
    ConstructionSnapshotStore,
    build_construction_snapshot,
    merge_managed_construction_objects,
    query_construction_objects,
)
from backend.services.warehouse_1c_service import PROCESS_BRIDGE_OPERATIONS  # noqa: E402


GROUP_ONE = "11111111-1111-1111-1111-111111111111"
GROUP_TWO = "22222222-2222-2222-2222-222222222222"


def request_row(**overrides):
    return {
        "request_ref": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        "request_number": "ЕАСИ-С-71",
        "system_number": "000000071",
        "date": "2026-08-25T10:00:00",
        "required_date": "2026-09-01T00:00:00",
        "posted": True,
        "group_ref": GROUP_ONE,
        "group_name": "ЕАСИ",
        "department_name": "УМТО",
        "responsible_name": "Петров П.П.",
        "warehouse_name": "Склад ЕАСИ",
        **overrides,
    }


def test_snapshot_uses_stable_group_ref_and_keeps_general_and_unassigned_requests_visible():
    snapshot = build_construction_snapshot(
        [
            request_row(),
            request_row(
                request_ref="bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
                request_number="ЕАСИ-С-72",
                group_ref=GROUP_TWO,
            ),
            request_row(
                request_ref="cccccccc-cccc-cccc-cccc-cccccccccccc",
                group_ref="33333333-3333-3333-3333-333333333333",
                group_name="Общехозяйственная деятельность",
            ),
            request_row(
                request_ref="dddddddd-dddd-dddd-dddd-dddddddddddd",
                group_ref="",
                group_name="",
            ),
        ],
        as_of="2026-09-01T10:00:00+00:00",
        window_from=date(2025, 9, 1),
        today=date(2026, 9, 1),
    )

    assert snapshot["summary"] == {
        "project_count": 2,
        "request_count": 4,
        "requests_last_30_days": 4,
        "general_request_count": 1,
        "unassigned_request_count": 1,
    }
    assert [item["object_ref"] for item in snapshot["items"][:2]] == [GROUP_ONE, GROUP_TWO]
    assert snapshot["items"][-2]["kind"] == "general"
    assert snapshot["items"][-1]["kind"] == "unassigned"


class StaticStore:
    def __init__(self, snapshot):
        self.snapshot = snapshot

    def get(self, _connection, *, force_refresh=False):
        return self.snapshot, {
            "state": "cached",
            "age_seconds": 5,
            "last_error": "",
            "coalesced": False,
            "refresh_suppressed": force_refresh,
        }


def test_query_filters_searches_and_paginates_snapshot():
    snapshot = build_construction_snapshot(
        [
            request_row(),
            request_row(
                request_ref="bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
                request_number="БГГ-287мех",
                group_ref=GROUP_TWO,
                group_name="БГГ",
                department_name="Механизация",
            ),
        ],
        today=date(2026, 9, 1),
    )
    store = StaticStore(snapshot)
    first = query_construction_objects(object(), limit=1, snapshot_store=store)
    second = query_construction_objects(
        object(), limit=1, cursor=first["next_cursor"], snapshot_store=store
    )
    found = query_construction_objects(
        object(), search="287мех механизация", kind="project", snapshot_store=store
    )

    assert first["has_more"] is True
    assert second["has_more"] is False
    assert first["items"][0]["object_ref"] != second["items"][0]["object_ref"]
    assert [item["name"] for item in found["items"]] == ["БГГ"]


def test_search_keeps_all_request_numbers_not_only_three_card_examples():
    rows = [
        request_row(
            request_ref=f"00000000-0000-0000-0000-00000000000{index}",
            request_number=f"ЕАСИ-СТАРАЯ-{index}",
            date=f"2026-08-{20 + index:02d}T10:00:00",
        )
        for index in range(1, 5)
    ]
    snapshot = build_construction_snapshot(rows, today=date(2026, 9, 1))
    result = query_construction_objects(
        object(), search="ЕАСИ-СТАРАЯ-1", snapshot_store=StaticStore(snapshot)
    )

    assert len(snapshot["items"][0]["recent_requests"]) == 3
    assert [item["name"] for item in result["items"]] == ["ЕАСИ"]


def test_managed_object_merges_multiple_1c_groups_before_pagination():
    snapshot = build_construction_snapshot(
        [
            request_row(),
            request_row(
                request_ref="bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
                request_number="ЕАСИ-ДОП-1",
                group_ref=GROUP_TWO,
                group_name="ЕАСИ — дополнительный контур",
                warehouse_name="Склад объекта 2",
            ),
        ],
        today=date(2026, 9, 1),
    )
    definitions = [
        {
            "id": "bsbf-easi",
            "name": "ЕАСИ — единый объект",
            "is_active": True,
            "groups": [
                {"group_ref": GROUP_ONE, "group_name": "ЕАСИ"},
                {"group_ref": GROUP_TWO, "group_name": "ЕАСИ — дополнительный контур"},
            ],
            "team": [
                {
                    "role_key": "project_lead",
                    "employee_code": "E-1",
                    "full_name": "Иванов Иван Иванович",
                }
            ],
        }
    ]

    merged, signature = merge_managed_construction_objects(snapshot["items"], definitions)
    result = query_construction_objects(
        object(),
        search="Иванов дополнительный",
        managed_objects=definitions,
        snapshot_store=StaticStore(snapshot),
    )

    assert signature
    assert len(merged) == 1
    assert merged[0]["object_ref"] == "managed:bsbf-easi"
    assert merged[0]["request_count"] == 2
    assert set(merged[0]["warehouse_names"]) == {"Склад ЕАСИ", "Склад объекта 2"}
    assert result["summary"]["project_count"] == 1
    assert [item["name"] for item in result["items"]] == ["ЕАСИ — единый объект"]


def test_snapshot_store_serves_previous_data_after_refresh_error():
    now = [0.0]
    calls = [0]
    snapshot = build_construction_snapshot([request_row()], today=date(2026, 9, 1))

    def loader(_connection):
        calls[0] += 1
        if calls[0] > 1:
            raise RuntimeError("1C temporarily unavailable")
        return snapshot

    store = ConstructionSnapshotStore(
        ttl_seconds=1,
        force_refresh_cooldown_seconds=0,
        clock=lambda: now[0],
        loader=loader,
    )
    loaded, first_cache = store.get(object())
    now[0] = 2.0
    stale, stale_cache = store.get(object(), force_refresh=True)

    assert loaded is stale
    assert first_cache["state"] == "fresh"
    assert stale_cache["state"] == "stale"
    assert "temporarily unavailable" in stale_cache["last_error"]


@pytest.mark.parametrize("with_snapshot", [False, True])
def test_concurrent_refresh_failure_is_shared_and_retry_recovers(with_snapshot):
    import threading
    from concurrent.futures import ThreadPoolExecutor

    participants = 8
    ready = threading.Barrier(participants)
    entered = threading.Event()
    callers = set()
    now = 0.0
    attempts = 0
    offline = False

    def clock():
        if offline:
            callers.add(threading.get_ident())
            if len(callers) == participants:
                entered.set()
        return now

    def load(_):
        nonlocal attempts
        if offline:
            attempts += 1
            assert entered.wait(5)
            raise RuntimeError("offline")
        return {"items": [now]}

    store = ConstructionSnapshotStore(clock=clock, ttl_seconds=1, loader=load)
    if with_snapshot:
        store.get(None)
    now = 2.0
    offline = True

    def read(_):
        ready.wait(timeout=5)
        if not with_snapshot:
            with pytest.raises(RuntimeError, match="offline"):
                store.get(None)
            return
        data, cache = store.get(None)
        assert data["items"] == [0.0]
        assert cache["state"] == "stale"
        assert cache["last_error"] == "offline"
        return cache["coalesced"]

    with ThreadPoolExecutor(max_workers=participants) as pool:
        results = list(pool.map(read, range(participants)))
    assert attempts == 1
    if with_snapshot:
        assert sum(results) == participants - 1
    offline = False
    assert store.get(None)[0]["items"] == [2.0]


def test_force_refresh_bypasses_fresh_ttl_once():
    calls = [0]

    def loader(_connection):
        calls[0] += 1
        return build_construction_snapshot([request_row()], today=date(2026, 9, 1))

    store = ConstructionSnapshotStore(
        ttl_seconds=300,
        force_refresh_cooldown_seconds=0,
        clock=lambda: 1.0,
        loader=loader,
    )

    store.get(object())
    store.get(object(), force_refresh=True)

    assert calls[0] == 2


def test_process_bridge_allowlist_and_dispatcher_cover_construction_portfolio(monkeypatch):
    calls = []

    class FakeService:
        async def get_construction_objects(self, **kwargs):
            calls.append(kwargs)
            return {"items": [], "has_more": False}

    monkeypatch.setattr(warehouse_1c_process_dispatcher, "_service", FakeService())
    result = warehouse_1c_process_dispatcher.dispatch(
        "construction_objects",
        {"search": "ЕАСИ", "kind": "project", "limit": 24, "refresh": True},
    )

    assert "construction_objects" in PROCESS_BRIDGE_OPERATIONS
    assert result["items"] == []
    assert calls == [
        {
            "search": "ЕАСИ",
            "kind": "project",
            "limit": 24,
            "cursor": None,
            "refresh": True,
            "managed_objects": [],
        }
    ]


def _api_client(*, role="operator", permissions=None):
    user = User(
        id=43,
        username="construction-user",
        full_name="Construction User",
        role=role,
        permissions=permissions or [],
        use_custom_permissions=False,
        custom_permissions=permissions or [],
        is_active=True,
    )
    app = FastAPI()
    app.include_router(construction_api.router, prefix="/construction")
    app.dependency_overrides[deps.get_current_active_user] = lambda: user
    return TestClient(app)


def test_construction_api_requires_dedicated_permission(monkeypatch):
    async def must_not_run(**_kwargs):
        raise AssertionError("1C must not be queried without construction.read")

    monkeypatch.setattr(
        construction_api.construction_bsbf,
        "get_construction_objects",
        must_not_run,
    )
    client = _api_client(permissions=["warehouse_1c.read"])

    assert client.get("/construction/objects").status_code == 403


def test_construction_management_write_requires_separate_permission():
    client = _api_client(permissions=["construction.read"])

    response = client.post(
        "/construction/management/objects",
        json={
            "name": "ЕАСИ",
            "groups": [{"group_ref": GROUP_ONE, "group_name": "ЕАСИ"}],
            "roles": [],
        },
    )

    assert response.status_code == 403


def test_construction_management_write_accepts_individual_permission(monkeypatch):
    calls = []

    class FakeManagementService:
        def save_object(self, **kwargs):
            calls.append(kwargs)
            return {
                "id": "bsbf-easi",
                "name": kwargs["name"],
                "is_active": True,
                "groups": kwargs["groups"],
                "team": [],
                "role_history": [],
            }

    async def fake_resolve(_payload):
        return {"project_lead": None, "pto_manager": None, "umto_coordinator": None}

    monkeypatch.setattr(construction_api, "_management_service", lambda: FakeManagementService())
    monkeypatch.setattr(construction_api, "current_sites", lambda: {
        "bsbf-easi": {"object_ref": "bsbf-easi", "name": "ЕАСИ",
                      "source_groups": [{"group_ref": GROUP_ONE, "group_name": "ЕАСИ"}]}
    })
    monkeypatch.setattr(construction_api, "_resolve_role_candidates", fake_resolve)
    client = _api_client(permissions=["construction.write"])

    response = client.post(
        "/construction/management/objects",
        json={
            "name": "ЕАСИ",
            "groups": [{"group_ref": GROUP_ONE, "group_name": "ЕАСИ"}],
            "roles": [],
        },
    )

    assert response.status_code == 201
    assert response.json()["id"] == "bsbf-easi"
    assert calls[0]["actor_user_id"] == 43


@pytest.mark.asyncio
async def test_role_assignment_resolves_employee_by_exact_zup_code(monkeypatch):
    looked_up = []

    def fake_get_person_by_code(employee_code):
        looked_up.append(employee_code)
        return {
            "employee_code": "E-100",
            "full_name": "Иванов Иван Иванович",
            "position": "Руководитель проекта",
            "department": "Управление проектами",
        }

    monkeypatch.setattr(
        construction_api.address_book_service,
        "get_person_by_code",
        fake_get_person_by_code,
    )
    payload = ConstructionObjectSaveRequest.model_validate(
        {
            "name": "ЕАСИ",
            "groups": [{"group_ref": GROUP_ONE, "group_name": "ЕАСИ"}],
            "roles": [{"role_key": "project_lead", "employee_code": "E-100"}],
        }
    )

    resolved = await construction_api._resolve_role_candidates(payload)

    assert looked_up == ["E-100"]
    assert resolved["project_lead"]["full_name"] == "Иванов Иван Иванович"


@pytest.mark.parametrize(
    ("role", "permissions"),
    [("operator", ["construction.read"]), ("admin", [])],
)
def test_construction_api_allows_individual_permission_and_admin(monkeypatch, role, permissions):
    async def fake_list(**_kwargs):
        return {
            "items": [],
            "next_cursor": None,
            "has_more": False,
            "snapshot_changed": False,
            "as_of": "2026-09-01T10:00:00+00:00",
            "window_from": "2025-09-01",
            "scanned_requests": 0,
            "scan_truncated": False,
            "summary": {
                "project_count": 0,
                "request_count": 0,
                "requests_last_30_days": 0,
                "general_request_count": 0,
                "unassigned_request_count": 0,
            },
            "cache": {
                "state": "fresh",
                "age_seconds": 0,
                "last_error": "",
                "coalesced": False,
                "refresh_suppressed": False,
            },
        }

    monkeypatch.setattr(
        construction_api.construction_bsbf,
        "get_construction_objects",
        fake_list,
    )
    client = _api_client(role=role, permissions=permissions)

    response = client.get("/construction/objects")

    assert response.status_code == 200
    assert response.json()["items"] == []

def test_bsbf_sites_use_projects_only_and_isolate_old_cards(monkeypatch):
    from backend.services import construction_bsbf as source

    rows = [
        request_row(request_ref=str(i), group_ref=project, group_name=name, parent=parent)
        for i, (project, name, parent) in enumerate([
            (GROUP_ONE, "МФЦ", "child"), (GROUP_ONE, "МФЦ", ""),
            (GROUP_TWO, "База", "С00005337"), ("", "", "child"),
            ("33333333-3333-3333-3333-333333333333", "Новый", "new"),
        ])
    ]
    snapshot = source.build_sites(rows, {"child": ("С00005336", "Вложенный"), "new": ("", "Новая площадка")})
    monkeypatch.setattr(source, "portfolio", ConstructionSnapshotStore(loader=lambda _: snapshot))

    class Management:
        def get_snapshot_definitions(self):
            return [{"id": "construction-old", "name": "Камчатка", "groups": [{"group_ref": GROUP_ONE}]}]

        def get_object(self, *args, **kwargs):
            raise ValueError("Объект не найден")

    monkeypatch.setattr(construction_api, "get_construction_management_service", Management)
    client = _api_client(permissions=["construction.read", "construction.write"])
    root = "/construction/objects"
    page = client.get(root).json()
    assert {i["name"] for i in page["items"] if i["kind"] == "project"} == {"Сеяха", "Новая площадка"}
    assert client.get(root, params={"cursor": "W10"}).status_code == 400
    assert page["summary"]["unassigned_request_count"] == 1
    site, = client.get(root, params={"q": "МФЦ"}).json()["items"]
    assert site["request_count"] == 3
    assert {g["group_ref"] for g in client.get(root + "/bsbf-25").json()["groups"]} == {GROUP_ONE, GROUP_TWO}
    assert client.get(root + "/construction-old").status_code == 404
    assert client.get(root + "/" + GROUP_ONE).status_code == 404
    assert client.get(root + "/construction-old/work-progress").status_code == 404
    assert client.get(root + "/bsbf-25/directions/33333333-3333-3333-3333-333333333333").status_code == 404
    assert client.post("/construction/management/objects", json={
        "name": "Сеяха", "groups": [{"group_ref": GROUP_ONE}],
    }).status_code == 409


def test_bsbf_keeps_history_and_enables_work_only_for_saved_projects(monkeypatch, tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    from backend.services import construction_bsbf as source
    from backend.services.construction_management_service import ConstructionManagementService

    management = ConstructionManagementService(database_url=f"sqlite+pysqlite:///{tmp_path / 'sites.db'}")
    monkeypatch.setattr(construction_api, "get_construction_management_service", lambda: management)
    old = request_row(group_ref=GROUP_ONE, group_name="Автопарк", parent="С00005795")
    new = request_row(group_ref=GROUP_TWO, group_name="База", parent="С00005795")
    snapshot = source.build_sites([], {}, history=[old])
    monkeypatch.setattr(source, "portfolio", ConstructionSnapshotStore(loader=lambda _: snapshot))
    client = _api_client(permissions=["construction.read", "construction.write"])
    root = "/construction/objects/bsbf-10"
    site = client.get(root).json()
    assert site["groups"][0]["request_count"] == 0
    payload = {"name": site["name"], "groups": site["groups"]}
    gate = Barrier(2)

    def configure(_):
        gate.wait(timeout=5)
        return client.post("/construction/management/objects", json=payload).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(configure, range(2))) == [201, 409]
    assert len(management.list_objects()) == 1
    snapshot = source.build_sites([new], {}, history=[old])
    monkeypatch.setattr(source, "portfolio", ConstructionSnapshotStore(loader=lambda _: snapshot))
    assert client.get(root + "/directions/" + GROUP_ONE).json()["managed"]
    assert not client.get(root + "/directions/" + GROUP_TWO).json()["managed"]
    updated = client.get(root).json()
    async def employee(code):
        return {"employee_code": code, "full_name": "Сотрудник " + code}

    monkeypatch.setattr(construction_api, "_resolve_person", employee)
    roles = ["project_lead", "pto_manager", "umto_coordinator", "site_manager"]
    payload.update(groups=updated["groups"], expected_updated_at=updated["updated_at"],
                   roles=[{"role_key": key, "employee_code": f"E{i}"} for i, key in enumerate(roles)])
    endpoint = "/construction/management/objects/bsbf-10"
    for item in payload["groups"]:
        item["chief_engineer_code"] = "E-GIP" if item["group_ref"] == GROUP_ONE else None
        item["handed_over"] = item["group_ref"] == GROUP_TWO
    saved = client.put(endpoint, json=payload)
    assert saved.status_code == 200
    assert client.put(endpoint, json=payload).status_code == 409
    assert client.put(endpoint, json={**payload, "roles": [{"role_key": "chief_project_engineer", "employee_code": "X"}]}).status_code == 422
    for group in (GROUP_ONE, GROUP_TWO):
        direction = client.get(root + "/directions/" + group).json()
        assert direction["managed"]
        assert [m["employee_code"] for m in direction["object_team"] if m["role_key"] == "site_manager"] == ["E3"]
        assert direction["handed_over"] == (group == GROUP_TWO)
        if group == GROUP_ONE:
            assert direction["chief_engineer"]["employee_code"] == "E-GIP"
            assert direction["chief_engineer"]["group_ref"] == GROUP_ONE
        else:
            assert direction["chief_engineer"] is None
            assert not any(h["group_ref"] for h in direction["role_history"])
    payload["groups"] = [{"group_ref": ref} for ref in (GROUP_ONE, GROUP_TWO)]
    # A previous site-wide engineer remains in the site archive, never in project history.
    detail = construction_api._resolve_object_detail("bsbf-10")
    from backend.models.construction import ConstructionTeamMember
    detail.role_history.append(ConstructionTeamMember(
        role_key="chief_project_engineer", employee_code="OLD", full_name="Предыдущий ГИП",
    ))
    assert all(t.employee_code != "OLD" for t in construction_api._direction_detail(detail, GROUP_ONE).role_history)
    # Partial edits from older clients must not clear the new site-wide role.
    payload.update(expected_updated_at=saved.json()["updated_at"], roles=payload["roles"][:-1])
    saved = client.put(endpoint, json=payload)
    assert len(saved.json()["team"]) == 4
    actual = {t["group_ref"]: t for t in client.get(root).json()["groups"]}
    assert actual[GROUP_ONE]["chief_engineer"]["employee_code"] == "E-GIP"
    assert actual[GROUP_TWO]["handed_over"]
    payload.update(expected_updated_at=saved.json()["updated_at"],
                   roles=[{"role_key": "site_manager", "employee_code": "E5"}])
    saved = client.put(endpoint, json=payload)
    assert [m["employee_code"] for m in saved.json()["team"] if m["role_key"] == "site_manager"] == ["E5"]
    assert any(m["employee_code"] == "E3" and m["valid_to"] for m in client.get(root).json()["role_history"])


@pytest.fixture
def approval_case(monkeypatch):
    import threading
    from types import SimpleNamespace
    from backend.services import construction_bsbf as source, construction_approvals as approvals

    ref, other = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
    headers = [request_row(request_ref=key, parent="С00005336") for key in (ref, other)]
    snapshot = source.build_sites(headers, {})
    snapshot["rows"] = headers
    monkeypatch.setattr(source, "portfolio", ConstructionSnapshotStore(
        loader=lambda _: dict(snapshot, summaries={}, lock=threading.Lock())))
    monkeypatch.setattr(construction_api, "get_construction_management_service",
                        lambda: SimpleNamespace(get_object=lambda *args, **kwargs: {}))
    monkeypatch.setattr(source.bsbf_service, "_rebuild_document_ref", lambda c, doc, key: key)
    for name in ("_load_lines", "_load_assignments", "_load_document_events", "_load_bsbf_reserves"):
        monkeypatch.setattr(source, name, lambda *args, **kwargs: [])
    monkeypatch.setattr(source, "_read", lambda payload: source.read_bsbf(None, payload))
    route = [
        dict(role="Начальник участка", decision="Согласовано", active=False),
        dict(role="Руководитель проекта", decision="", active=True),
        dict(role="Менеджер", decision="", active=False),
    ]
    history = [dict(role="Начальник участка", decision="Отклонено", comment="Нужен расчёт")]
    monkeypatch.setattr(approvals, "_read_rows", lambda c, refs, *, history_only, detail:
                        {ref: history if history_only else [dict(step) for step in route]} if ref in refs else {})
    client = _api_client(permissions=["construction.read"])
    url = f"/construction/objects/bsbf-25/directions/{GROUP_ONE}/requests"
    return client, url, ref, other, route


def test_approval_route_and_history_are_scoped_to_the_request(monkeypatch, approval_case):
    from backend.services import construction_approvals as approvals

    client, url, ref, other, route = approval_case
    data = client.get(url, params={"view": "all"}).json()
    by_ref = {item["request_ref"]: item["approval"] for item in data["items"]}
    assert by_ref[ref]["status"] == "pending"
    assert by_ref[ref]["current_roles"] == ["Руководитель проекта"]
    assert by_ref[ref]["approved"] == 1
    assert "history" not in by_ref[ref]
    assert by_ref[other]["status"] == "none"
    detail = client.get(f"{url}/{ref}").json()["approval"]
    assert detail["history"][0]["comment"] == "Нужен расчёт"
    assert detail["status"] == "pending"
    assert client.get(f"{url}/{other}").json()["approval"]["history"] == []
    route[1].update(decision="Отклонено", active=False, comment="Уточнить объём", person="Сотрудник")
    assert client.get(f"{url}/{ref}").json()["approval"]["status"] == "rejected"
    refreshed = client.get(url, params={"view": "all"}).json()["items"]
    summary = next(item["approval"] for item in refreshed if item["request_ref"] == ref)
    assert summary["status"] == "rejected"
    assert "history" not in summary
    assert all("person" not in step and "comment" not in step for step in summary["steps"])
    route[1].update(decision="Согласовано")
    assert client.get(f"{url}/{ref}").json()["approval"]["status"] == "incomplete"

    def unavailable(*args, **kwargs):
        raise RuntimeError("offline")

    monkeypatch.setattr(approvals, "_read_rows", unavailable)
    response = client.get(f"{url}/{ref}")
    assert response.status_code == 200
    assert response.json()["approval"]["status"] == "unavailable"


@pytest.mark.parametrize("newer_read", ["detail", "first_list"])
def test_slow_detail_does_not_replace_newer_approval(monkeypatch, approval_case, newer_read):
    from concurrent.futures import ThreadPoolExecutor
    import threading
    from backend.services import construction_bsbf as source

    client, url, ref, _, route = approval_case
    if newer_read == "detail":
        assert client.get(url, params={"view": "all"}).status_code == 200
    route[1].update(decision="Согласовано", active=False)
    # A slow earlier detail must not undo the decision observed by a later read.
    started, release = threading.Event(), threading.Event()
    real_read = source._read

    def slow_first(payload):
        result = real_read(payload)
        if not started.is_set():
            started.set()
            assert release.wait(5)
        return result

    monkeypatch.setattr(source, "_read", slow_first)
    with ThreadPoolExecutor(max_workers=1) as pool:
        older = pool.submit(client.get, f"{url}/{ref}")
        try:
            assert started.wait(5)
            route[2].update(decision="Согласовано")
            if newer_read == "detail":
                assert client.get(f"{url}/{ref}").json()["approval"]["status"] == "approved"
            else:
                first = client.get(url, params={"view": "all"}).json()["items"]
                assert next(item["approval"]["status"] for item in first if item["request_ref"] == ref) == "approved"
        finally:
            release.set()
        assert older.result().json()["approval"]["status"] == "incomplete"
    refreshed = client.get(url, params={"view": "all"}).json()["items"]
    assert next(item["approval"]["status"] for item in refreshed if item["request_ref"] == ref) == "approved"
