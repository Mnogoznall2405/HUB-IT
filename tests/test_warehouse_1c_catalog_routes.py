"""The shared 2.0 catalog cannot describe or refresh an on-demand 3.0 branch."""
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.api import deps
from backend.api.v1 import database, equipment, warehouse_1c
from backend.models.auth import User
from backend.services import warehouse_1c_bsbf
from backend.services.authorization_service import PERM_PERMISSIONS_EXACT


STATUS = "/api/v1/warehouse-1c/catalog/status"
SYNC = "/api/v1/warehouse-1c/catalog/sync"


@pytest.fixture
def catalog(monkeypatch):
    user = User(id=1, username="tester", role="admin", permissions=[warehouse_1c.PERM_WAREHOUSE_1C_READ])
    monkeypatch.setattr(database, "get_all_db_configs", lambda: [{"id": "OBJ-ITINVENT"}, {"id": "ITINVENT"}])
    monkeypatch.setattr(database, "_get_persisted_user_database", lambda user: None)
    branches = Mock(return_value=None)
    monkeypatch.setattr(equipment.it_object_branch_scope, "branch_scope", branches)

    read = Mock(return_value={"warehouses_count": 8, "last_error": "snapshot error"})
    sync = Mock(return_value={"warehouses_count": 9})
    monkeypatch.setattr(warehouse_1c.warehouse_1c_service, "get_catalog_status", read)
    monkeypatch.setattr(warehouse_1c.warehouse_1c_service, "sync_catalog_from_1c_as_leader", sync)
    monkeypatch.setattr(warehouse_1c_bsbf, "bsbf_service", SimpleNamespace(source_base="bsbf"))

    app = FastAPI()
    app.include_router(warehouse_1c.router, prefix="/api/v1/warehouse-1c")
    app.dependency_overrides[deps.get_current_user] = lambda: user
    with TestClient(app, headers={"X-Database-ID": "OBJ-ITINVENT"}) as client:
        yield SimpleNamespace(client=client, user=user, read=read, sync=sync, branches=branches)


def test_bsbf_status_does_not_read_common_catalog(catalog):
    response = catalog.client.get(STATUS, params={"branch_no": 10})
    assert response.status_code == 200
    assert response.json() == {"source_base": "bsbf", "sync_supported": False}
    catalog.read.assert_not_called()


def test_bsbf_sync_does_not_refresh_common_catalog(catalog):
    assert catalog.client.post(SYNC, params={"branch_no": 10}).status_code == 409
    catalog.read.assert_not_called()
    catalog.sync.assert_not_called()


def test_admin_catalog_conflict_rejects_stale_branch_before_read_or_sync(catalog, monkeypatch):
    monkeypatch.setattr(database, "_get_persisted_user_database", lambda user: "ITINVENT")
    assert catalog.client.post(SYNC, params={"branch_no": 10}).status_code == 409
    assert catalog.client.get(STATUS, params={"branch_no": 10}).status_code == 409
    catalog.sync.assert_not_called()
    catalog.read.assert_not_called()

    catalog.client.headers["X-Database-ID"] = "ITINVENT"
    assert catalog.client.post(SYNC, params={"branch_no": 10}).status_code == 200
    catalog.sync.assert_called_once_with()


def test_reader_cannot_see_snapshot_errors_and_admin_keeps_them(catalog):
    catalog.read.return_value["app_snapshot"] = {"generation": 2, "last_error": "internal error"}
    catalog.user.role = "viewer"
    catalog.user.assigned_database = "OBJ-ITINVENT"
    response = catalog.client.get(STATUS, params={"branch_no": 11})
    assert response.json() == {
        "warehouses_count": 8, "app_snapshot": {"generation": 2},
        "source_base": "buh20", "sync_supported": True,
    }

    catalog.user.role = "admin"
    assert catalog.client.get(STATUS).json() == {
        "warehouses_count": 8, "last_error": "snapshot error",
        "app_snapshot": {"generation": 2, "last_error": "internal error"},
    }


def test_unscoped_legacy_status_does_not_require_a_hub_assignment(catalog):
    catalog.user.role = "viewer"
    catalog.user.assigned_database = "REMOVED"
    assert catalog.client.get(STATUS).json() == {"warehouses_count": 8}
    assert catalog.client.get(STATUS, params={"branch_no": 10}).status_code == 409
    catalog.read.assert_called_once_with()


def test_status_requires_warehouse_read_permission(catalog):
    catalog.user.role = "viewer"
    catalog.user.assigned_database = "OBJ-ITINVENT"
    catalog.user.permissions = []
    catalog.user.use_custom_permissions = True
    catalog.user.custom_permissions = [PERM_PERMISSIONS_EXACT]
    assert catalog.client.get(STATUS, params={"branch_no": 10}).status_code == 403
    catalog.read.assert_not_called()


@pytest.mark.parametrize("db_id,branch", [("ITINVENT", 10), ("OBJ-ITINVENT", 11), ("OBJ-ITINVENT", None)])
def test_legacy_catalog_preserves_unscoped_contract_and_reports_scoped_source(catalog, db_id, branch):
    catalog.client.headers["X-Database-ID"] = db_id
    params = {"branch_no": branch} if branch is not None else {}
    metadata = {"source_base": "buh20", "sync_supported": True} if branch is not None else {}
    assert catalog.client.get(STATUS, params=params).json() == {
        "warehouses_count": 8, "last_error": "snapshot error", **metadata,
    }
    assert catalog.client.post(SYNC, params=params).json() == {"warehouses_count": 9, **metadata}
    catalog.read.assert_called_once_with()
    catalog.sync.assert_called_once_with()


def test_reader_is_bound_to_assigned_catalog_and_allowed_branches(catalog):
    catalog.user.role = "viewer"
    catalog.user.assigned_database = "ITINVENT"
    catalog.branches.return_value = frozenset({10})
    assert catalog.client.get(STATUS, params={"branch_no": 10}).json() == {
        "warehouses_count": 8, "source_base": "buh20", "sync_supported": True,
    }
    assert catalog.client.get(STATUS, params={"branch_no": 11}).status_code == 403
    assert catalog.client.post(SYNC, params={"branch_no": 10}).status_code == 403
    catalog.user.assigned_database = "OBJ-ITINVENT"
    assert catalog.client.post(SYNC, params={"branch_no": 10}).status_code == 403
    catalog.user.assigned_database = "REMOVED"
    assert catalog.client.get(STATUS, params={"branch_no": 10}).status_code == 409
    catalog.read.assert_called_once_with()
    catalog.sync.assert_not_called()


def test_invalid_or_disallowed_branch_never_refreshes_the_shared_catalog(catalog):
    catalog.branches.return_value = frozenset({10})
    for branch, status in [(0, 422), (11, 403)]:
        assert catalog.client.get(STATUS, params={"branch_no": branch}).status_code == status
        assert catalog.client.post(SYNC, params={"branch_no": branch}).status_code == status
    catalog.read.assert_not_called()
    catalog.sync.assert_not_called()
