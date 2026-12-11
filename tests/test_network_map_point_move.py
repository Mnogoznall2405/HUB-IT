"""Guarded map-point move through the real HTTP router and service.

Covers the versioned PATCH /networks/map-points/{id}/position contract on the
real appdb SQLAlchemy compatibility path (temp SQLite file, environment guarded
by tests/conftest.py): authz, validation, success, stale-version conflict
without overwrite, concurrent same-version writers, deleted points, the
require_unplaced create guard versus the legacy rebind behaviour, and strict
queued-placement concurrency across independent service instances.
"""
from __future__ import annotations

import sqlite3
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.api import deps
from backend.api.v1 import networks
from backend.models.auth import User
from backend.services import network_service as network_service_module


def _public_user(user_id: int, permissions: list[str]) -> User:
    return User(
        id=user_id,
        username=f"user{user_id}",
        email=None,
        full_name=f"User {user_id}",
        role="admin" if "networks.write" in permissions else "viewer",
        is_active=True,
        permissions=list(permissions),
        use_custom_permissions=True,
        custom_permissions=list(permissions),
        auth_source="local",
        telegram_id=None,
        assigned_database=None,
        mailbox_email=None,
        mailbox_login=None,
        mail_profile_mode="manual",
        mail_signature_html=None,
        mail_is_configured=False,
        created_at=None,
        updated_at=None,
        mail_updated_at=None,
    )


def _seed(sqlite_path: Path, statements: list[tuple[str, tuple]]) -> None:
    conn = sqlite3.connect(str(sqlite_path))
    try:
        for sql, params in statements:
            conn.execute(sql, params)
        conn.commit()
    finally:
        conn.close()


def _seed_fixture_rows(db_path: Path) -> None:
    now = "2026-01-01T00:00:00+00:00"
    _seed(db_path, [
        ("INSERT INTO network_branches(id,city_code,branch_code,name,is_active,created_at,updated_at) VALUES (1,'tmn','b1','Branch 1',1,?,?)", (now, now)),
        ("INSERT INTO network_maps(id,branch_id,site_id,title,floor_label,file_name,mime_type,file_blob,file_size,checksum_sha256,created_at,updated_at) VALUES (1,1,NULL,'Floor 1',NULL,'m1.png','image/png',x'00',1,'x',?,?)", (now, now)),
        ("INSERT INTO network_sockets(id,branch_id,site_id,socket_code,created_at,updated_at) VALUES (1,1,NULL,'6/46',?,?)", (now, now)),
        ("INSERT INTO network_sockets(id,branch_id,site_id,socket_code,created_at,updated_at) VALUES (2,1,NULL,'6/47',?,?)", (now, now)),
        ("INSERT INTO network_map_points(id,branch_id,map_id,site_id,device_id,port_id,socket_id,x_ratio,y_ratio,label,note,color,created_at,updated_at) VALUES (1,1,1,NULL,NULL,NULL,1,0.3,0.3,NULL,NULL,NULL,?,'v1')", (now,)),
    ])


def _make_service(db_path: Path, monkeypatch) -> network_service_module.NetworkService:
    # Guard: construction must never fall back to a live local store. The real
    # appdb SQL compatibility path is exercised via the sqlite database_url.
    monkeypatch.setattr(
        network_service_module,
        "get_local_store",
        lambda: SimpleNamespace(db_path=str(db_path)),
    )
    return network_service_module.NetworkService(database_url=f"sqlite:///{db_path.as_posix()}")


@pytest.fixture
def move_env(tmp_path, monkeypatch):
    db_path = tmp_path / "networks.sqlite3"
    service = _make_service(db_path, monkeypatch)
    assert service._use_app_db is True
    _seed_fixture_rows(db_path)

    previous_service = networks.network_service
    networks.network_service = service

    app = FastAPI()
    app.include_router(networks.router, prefix="/networks")
    current = {"user": _public_user(1, ["networks.read", "networks.write"])}
    app.dependency_overrides[deps.get_current_active_user] = lambda: current["user"]
    client = TestClient(app)

    yield SimpleNamespace(
        client=client,
        service=service,
        db_path=db_path,
        set_user=lambda user: current.update({"user": user}),
    )

    networks.network_service = previous_service


def _point_row(db_path: Path, point_id: int = 1) -> sqlite3.Row:
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    try:
        return conn.execute("SELECT * FROM network_map_points WHERE id=?", (point_id,)).fetchone()
    finally:
        conn.close()


def _move_payload(**overrides) -> dict:
    payload = {
        "map_id": 1,
        "expected_updated_at": "v1",
        "x_ratio": 0.5,
        "y_ratio": 0.55,
    }
    payload.update(overrides)
    return payload


def test_move_requires_write_permission(move_env):
    move_env.set_user(_public_user(2, ["networks.read"]))
    response = move_env.client.patch("/networks/map-points/1/position", json=_move_payload())
    assert response.status_code == 403, response.text


def test_move_invalid_payload_is_422(move_env):
    missing_version = move_env.client.patch(
        "/networks/map-points/1/position",
        json={"map_id": 1, "x_ratio": 0.5, "y_ratio": 0.5},
    )
    assert missing_version.status_code == 422, missing_version.text

    out_of_range = move_env.client.patch(
        "/networks/map-points/1/position",
        json=_move_payload(x_ratio=1.5),
    )
    assert out_of_range.status_code == 422, out_of_range.text

    bad_map = move_env.client.patch(
        "/networks/map-points/1/position",
        json=_move_payload(map_id=0),
    )
    assert bad_map.status_code == 422, bad_map.text


def test_move_success_returns_updated_point(move_env):
    response = move_env.client.patch("/networks/map-points/1/position", json=_move_payload())
    assert response.status_code == 200, response.text
    body = response.json()
    assert abs(body["x_ratio"] - 0.5) < 1e-9
    assert abs(body["y_ratio"] - 0.55) < 1e-9
    assert body["updated_at"] != "v1"
    assert body["id"] == 1
    row = _point_row(move_env.db_path)
    assert abs(row["x_ratio"] - 0.5) < 1e-9
    assert row["updated_at"] == body["updated_at"]
    # No other fields touched.
    assert row["socket_id"] == 1
    assert row["map_id"] == 1


def test_move_stale_version_conflicts_without_overwrite(move_env):
    response = move_env.client.patch(
        "/networks/map-points/1/position",
        json=_move_payload(expected_updated_at="somebody-elses-version"),
    )
    assert response.status_code == 409, response.text
    row = _point_row(move_env.db_path)
    assert abs(row["x_ratio"] - 0.3) < 1e-9
    assert row["updated_at"] == "v1"


def test_move_deleted_point_conflicts(move_env):
    conn = sqlite3.connect(str(move_env.db_path))
    conn.execute("DELETE FROM network_map_points WHERE id=1")
    conn.commit()
    conn.close()
    response = move_env.client.patch("/networks/map-points/1/position", json=_move_payload())
    assert response.status_code == 409, response.text


def test_concurrent_same_version_exactly_one_winner(move_env):
    results = []

    def writer(x_ratio):
        response = move_env.client.patch(
            "/networks/map-points/1/position",
            json=_move_payload(x_ratio=x_ratio),
        )
        results.append((response.status_code, x_ratio))

    barrier = threading.Barrier(2)

    def synced_writer(x_ratio):
        barrier.wait()
        writer(x_ratio)

    threads = [
        threading.Thread(target=synced_writer, args=(0.61,)),
        threading.Thread(target=synced_writer, args=(0.62,)),
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    codes = sorted(item[0] for item in results)
    assert codes == [200, 409], results
    winner_x = next(x for code, x in results if code == 200)
    row = _point_row(move_env.db_path)
    assert abs(row["x_ratio"] - winner_x) < 1e-9


def test_version_rejection_even_after_returning_to_same_coords(move_env):
    first = move_env.client.patch("/networks/map-points/1/position", json=_move_payload())
    assert first.status_code == 200, first.text
    second = move_env.client.patch(
        "/networks/map-points/1/position",
        json=_move_payload(expected_updated_at=first.json()["updated_at"], x_ratio=0.3, y_ratio=0.3),
    )
    assert second.status_code == 200, second.text
    # Coordinates are back to the original values, but the original version is stale.
    stale = move_env.client.patch("/networks/map-points/1/position", json=_move_payload())
    assert stale.status_code == 409, stale.text


def test_require_unplaced_conflicts_but_legacy_rebind_still_works(move_env):
    create_payload = {
        "branch_id": 1,
        "map_id": 1,
        "socket_id": 1,
        "x_ratio": 0.8,
        "y_ratio": 0.8,
    }
    guarded = move_env.client.post("/networks/map-points", json={**create_payload, "require_unplaced": True})
    assert guarded.status_code == 409, guarded.text

    legacy = move_env.client.post("/networks/map-points", json=create_payload)
    assert legacy.status_code == 200, legacy.text
    assert int(legacy.json()["id"]) == 1
    row = _point_row(move_env.db_path)
    assert abs(row["x_ratio"] - 0.8) < 1e-9

    unplaced = move_env.client.post(
        "/networks/map-points",
        json={**create_payload, "socket_id": 2, "require_unplaced": True},
    )
    assert unplaced.status_code == 200, unplaced.text
    assert int(unplaced.json()["id"]) != 1


def test_strict_placement_concurrent_services_exactly_one_succeeds(tmp_path, monkeypatch):
    """Two independent service instances (separate process emulation) race to
    strictly place the same socket: the first-statement socket write lock must
    serialize them so exactly one create succeeds and one conflicts."""
    db_path = tmp_path / "networks.sqlite3"
    service_a = _make_service(db_path, monkeypatch)
    _seed_fixture_rows(db_path)
    # Socket 2 is unplaced in the fixture; both instances race for it.
    service_b = _make_service(db_path, monkeypatch)

    barrier = threading.Barrier(2)
    outcomes = []

    def place(service):
        barrier.wait()
        try:
            result = service.create_map_point(
                payload={
                    "branch_id": 1,
                    "map_id": 1,
                    "socket_id": 2,
                    "x_ratio": 0.7,
                    "y_ratio": 0.7,
                    "require_unplaced": True,
                },
                actor_user_id=1,
                actor_role="admin",
            )
            outcomes.append(("ok", int(result["id"])))
        except network_service_module.NetworkConflictError as error:
            outcomes.append(("conflict", str(error)))
        except Exception as error:  # noqa: BLE001 - surfaced in the assertion
            outcomes.append(("error", repr(error)))

    threads = [
        threading.Thread(target=place, args=(service_a,)),
        threading.Thread(target=place, args=(service_b,)),
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=60)

    kinds = sorted(item[0] for item in outcomes)
    assert kinds == ["conflict", "ok"], outcomes

    conn = sqlite3.connect(str(db_path))
    try:
        count = conn.execute(
            "SELECT COUNT(*) FROM network_map_points WHERE socket_id=2",
        ).fetchone()[0]
    finally:
        conn.close()
    assert count == 1
