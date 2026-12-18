"""_rebuild_ref/_rebuild_document_ref error classification.

A dead COM session must surface as Warehouse1CQueryError so the pool drops the
connection and retries; only a malformed UUID is a validation error. This can
only be exercised at the unit level — reproducing a stale 1C session in an
E2E test would require a live COM connection.
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = ROOT / "WEB-itinvent"
if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

from backend.services.warehouse_1c_service import (  # noqa: E402
    Warehouse1CQueryError,
    Warehouse1CValidationError,
    warehouse_1c_service,
)

VALID_UUID = "9190ffe0-a137-11f1-bf5b-5cba2c62ec78"


class _DeadConnection:
    """COM proxy whose every call fails like a dropped 1C session."""

    def __init__(self):
        self.calls = 0

    def NewObject(self, *args):
        self.calls += 1
        raise RuntimeError("mocked COM failure")

    @property
    def Справочники(self):  # noqa: N802 - COM attribute name
        raise RuntimeError("mocked COM failure")

    @property
    def Документы(self):  # noqa: N802 - COM attribute name
        raise RuntimeError("mocked COM failure")


class _SilentConnection:
    """Connection that must never be touched for invalid input."""

    def __getattr__(self, name):
        raise AssertionError("connection must not be used for malformed refs")


def test_rebuild_ref_maps_com_failure_to_query_error():
    with pytest.raises(Warehouse1CQueryError):
        warehouse_1c_service._rebuild_ref(_DeadConnection(), "Склады", VALID_UUID)


def test_rebuild_ref_rejects_malformed_uuid_without_com():
    with pytest.raises(Warehouse1CValidationError):
        warehouse_1c_service._rebuild_ref(_SilentConnection(), "Склады", "not-a-uuid")


def test_rebuild_document_ref_maps_com_failure_to_query_error():
    with pytest.raises(Warehouse1CQueryError):
        warehouse_1c_service._rebuild_document_ref(
            _DeadConnection(), "бит_стр_ПриходныйОрдер", VALID_UUID
        )


def test_rebuild_document_ref_rejects_malformed_uuid_without_com():
    with pytest.raises(Warehouse1CValidationError):
        warehouse_1c_service._rebuild_document_ref(
            _SilentConnection(), "бит_стр_ПриходныйОрдер", "not-a-uuid"
        )
