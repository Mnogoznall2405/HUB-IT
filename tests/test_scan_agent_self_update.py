"""Tests for agent self_update package resolution and task whitelist."""

from __future__ import annotations

import hashlib
import os
from pathlib import Path
from types import SimpleNamespace

import pytest

import scan_server.agent_package as agent_package
from scan_server.agent_package import package_payload, resolve_agent_package
from scan_server.database import ScanStore
from scripts.scan.rollout_self_update import _queued_new_update, _wave_target_met


def test_resolve_agent_package_from_local_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    msi = tmp_path / "misleading-name-9.9.9.msi"
    content = b"fake-msi-content"
    msi.write_bytes(content)
    monkeypatch.setattr(agent_package, "_read_msi_product_version", lambda path: "1.4.27")
    expected_sha = hashlib.sha256(content).hexdigest()

    info = resolve_agent_package(package_path=str(msi))
    assert info.msi_url == "agent-package"
    assert info.msi_sha256 == expected_sha
    assert info.filename == msi.name
    assert info.local_path == msi.resolve()
    assert info.expected_version == "1.4.27"

    payload = package_payload(info)
    assert payload["msi_url"] == "agent-package"
    assert payload["msi_sha256"] == expected_sha
    assert payload["expected_version"] == "1.4.27"


def test_resolve_agent_package_local_replacement_refreshes_identity(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    msi = tmp_path / "agent.msi"
    first = b"A" * 128
    second = b"B" * 128
    msi.write_bytes(first)

    def fake_version(path: Path) -> str:
        data = path.read_bytes()
        if data == first:
            return "1.4.27"
        if data == second:
            return "1.4.28"
        raise AssertionError("unexpected MSI bytes")

    monkeypatch.setattr(agent_package, "_read_msi_product_version", fake_version)
    initial = resolve_agent_package(package_path=str(msi))

    replacement = tmp_path / "replacement.msi"
    replacement.write_bytes(second)
    os.replace(replacement, msi)
    updated = resolve_agent_package(package_path=str(msi))

    assert initial.expected_version == "1.4.27"
    assert initial.msi_sha256 == hashlib.sha256(first).hexdigest()
    assert updated.expected_version == "1.4.28"
    assert updated.msi_sha256 == hashlib.sha256(second).hexdigest()

    original = msi.stat()
    with msi.open("r+b") as handle:
        handle.write(first)
        handle.flush()
        os.fsync(handle.fileno())
    os.utime(msi, ns=(original.st_atime_ns, original.st_mtime_ns))
    rewritten = resolve_agent_package(package_path=str(msi))

    assert rewritten.expected_version == "1.4.27"
    assert rewritten.msi_sha256 == hashlib.sha256(first).hexdigest()


def test_resolve_agent_package_unreadable_local_file_is_controlled(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    msi = tmp_path / "agent.msi"
    msi.write_bytes(b"fake-msi")
    monkeypatch.setattr(agent_package, "_read_msi_product_version", lambda path: "1.4.27")

    def denied(path: Path) -> str:
        raise PermissionError("denied")

    monkeypatch.setattr(agent_package, "_sha256_file", denied)
    with pytest.raises(ValueError, match="^Unable to read configured local MSI$"):
        resolve_agent_package(package_path=str(msi))


def test_resolve_agent_package_invalid_local_file_fails_closed(tmp_path: Path):
    msi = tmp_path / "not-an-msi.msi"
    msi.write_bytes(b"not an MSI database")
    with pytest.raises(ValueError, match="MSI|msi"):
        resolve_agent_package(package_path=str(msi))


def test_resolve_agent_package_rejects_renamed_maintenance_msi(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    msi = tmp_path / "renamed.msi"
    msi.write_bytes(b"fake-msi")
    properties = "Property\tValue\nProductVersion\t1.4.30\nHUB_MAINTENANCE_ONLY\t1\n"
    monkeypatch.setattr(agent_package, "sys", SimpleNamespace(platform="linux"))
    monkeypatch.setattr(agent_package.shutil, "which", lambda name: "msiinfo")
    monkeypatch.setattr(agent_package.subprocess, "run", lambda *args, **kwargs: SimpleNamespace(stdout=properties))

    with pytest.raises(ValueError, match="Maintenance-only MSI cannot be used for self_update"):
        resolve_agent_package(package_path=str(msi))


def test_resolve_agent_package_rejects_nonhex_sha(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    msi = tmp_path / "agent.msi"
    msi.write_bytes(b"fake-msi")
    monkeypatch.setattr(agent_package, "_read_msi_product_version", lambda path: "1.4.27")
    with pytest.raises(ValueError, match="64 lowercase hexadecimal"):
        resolve_agent_package(package_path=str(msi), package_sha256="z" * 64)


def test_resolve_agent_package_rejects_wrong_local_pins(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    msi = tmp_path / "agent.msi"
    msi.write_bytes(b"fake-msi")
    monkeypatch.setattr(agent_package, "_read_msi_product_version", lambda path: "1.4.27")
    with pytest.raises(ValueError, match="SHA256 does not match"):
        resolve_agent_package(package_path=str(msi), package_sha256="0" * 64)
    with pytest.raises(ValueError, match="VERSION does not match"):
        resolve_agent_package(package_path=str(msi), package_version="1.4.28")


def test_resolve_agent_package_url_requires_sha_and_version():
    sha = "a" * 64
    with pytest.raises(ValueError, match="SHA256"):
        resolve_agent_package(package_url="\\\\share\\agent.msi")
    with pytest.raises(ValueError, match="VERSION"):
        resolve_agent_package(package_url="\\\\share\\agent.msi", package_sha256=sha)
    with pytest.raises(ValueError, match="Invalid MSI ProductVersion"):
        resolve_agent_package(package_url="\\\\share\\agent.msi", package_sha256=sha, package_version="1.04.2")


def test_resolve_agent_package_url_with_sha_and_version():
    sha = "a" * 64
    info = resolve_agent_package(
        package_url="\\\\fileserver\\itinvent\\agent.msi",
        package_sha256=sha,
        package_version="1.4.27",
    )
    assert info.msi_url.startswith("\\\\")
    assert info.msi_sha256 == sha
    assert info.expected_version == "1.4.27"
    assert info.local_path is None


@pytest.mark.parametrize("channel", ["Migration", "Upgrade"])
def test_resolve_agent_package_rejects_maintenance_url(channel: str):
    url = f"https://packages.invalid/HUB-IT-Agent%2D{channel}-1.4.30-win64.msi?download=1"
    with pytest.raises(ValueError, match="Maintenance-only MSI cannot be used for self_update"):
        resolve_agent_package(package_url=url, package_sha256="a" * 64, package_version="1.4.30")


def test_resolve_agent_package_allows_pinned_opaque_url():
    url = "https://packages.invalid/download?id=30"
    info = resolve_agent_package(package_url=url, package_sha256="a" * 64, package_version="1.4.30")
    assert info.msi_url == url
    assert info.expected_version == "1.4.30"


def test_create_task_accepts_self_update(tmp_path: Path):
    db_path = tmp_path / "scan.db"
    store = ScanStore(
        db_path=db_path,
        archive_dir=tmp_path / "archive",
        task_ack_timeout_sec=300,
        agent_online_timeout_sec=1800,
        resolve_agent_sql_context=False,
        job_processing_timeout_sec=1800,
    )
    created = store.create_task(
        agent_id="agent-1",
        command="self_update",
        payload={"msi_url": "agent-package", "msi_sha256": "b" * 64, "expected_version": "1.4.0"},
        dedupe_key="self_update:agent-1",
    )
    assert created["status"] == "queued"
    assert created["command"] == "self_update"

    again = store.create_task(
        agent_id="agent-1",
        command="self_update",
        payload={"msi_url": "agent-package", "msi_sha256": "b" * 64},
        dedupe_key="self_update:agent-1",
    )
    assert again["id"] == created["id"]


def test_rollout_does_not_count_update_blocked_by_active_task(tmp_path: Path):
    store = ScanStore(
        db_path=tmp_path / "scan.db",
        archive_dir=tmp_path / "archive",
        task_ack_timeout_sec=300,
        agent_online_timeout_sec=1800,
        resolve_agent_sql_context=False,
        job_processing_timeout_sec=1800,
    )
    store.create_task(agent_id="busy", command="scan_now", dedupe_key="scan_now:busy")
    busy_result = store.create_task(agent_id="busy", command="self_update", dedupe_key="self_update:busy")
    ready_result = store.create_task(agent_id="ready", command="self_update", dedupe_key="self_update:ready")

    assert not _queued_new_update(busy_result, "busy")
    assert _queued_new_update(ready_result, "ready")


def test_rollout_waits_for_pilot_threshold_before_next_wave():
    assert not _wave_target_met(updated=29, total=32, number=1, pilot_min_pct=96)
    assert _wave_target_met(updated=31, total=32, number=1, pilot_min_pct=96)
    assert not _wave_target_met(updated=57, total=64, number=2, pilot_min_pct=96)
    assert _wave_target_met(updated=58, total=64, number=2, pilot_min_pct=96)
