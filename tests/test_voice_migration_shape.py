"""Unit tests for exact voice schema contract validation helpers."""
from __future__ import annotations

import pytest

from voice_server.migration_shape import validate_defaults, validate_index, validate_unique_contracts


class _Inspector:
    def __init__(self, *, indexes=(), uniques=(), columns=()):
        self._indexes = list(indexes)
        self._uniques = list(uniques)
        self._columns = list(columns)

    def get_indexes(self, table, schema=None):
        return self._indexes

    def get_unique_constraints(self, table, schema=None):
        return self._uniques

    def get_columns(self, table, schema=None):
        return self._columns


def _index(**overrides):
    value = {
        "name": "uq_voice_assignment_statuses_base_key",
        "unique": True,
        "column_names": ["base_filename", "item_key"],
        "include_columns": [],
        "dialect_options": {"postgresql_include": []},
    }
    value.update(overrides)
    return value


def test_validate_index_rejects_partial_unique_index():
    inspector = _Inspector(
        indexes=[_index(dialect_options={"postgresql_include": [], "postgresql_where": "item_key IS NOT NULL"})]
    )
    with pytest.raises(RuntimeError, match="postgresql_where"):
        validate_index(
            inspector,
            schema="voice",
            table="voice_assignment_statuses",
            name="uq_voice_assignment_statuses_base_key",
            columns=["base_filename", "item_key"],
            unique=True,
        )


def test_validate_unique_contracts_rejects_extra_unique_index():
    inspector = _Inspector(
        indexes=[{"name": "uq_voice_jobs_base_filename", "unique": True, "column_names": ["base_filename"]}]
    )
    with pytest.raises(RuntimeError, match="Unexpected unique"):
        validate_unique_contracts(inspector, schema="voice", table="voice_jobs", allowed=())


def test_validate_unique_contracts_rejects_obsolete_assignment_unique_in_any_order():
    inspector = _Inspector(
        uniques=[{"name": "uq_old", "column_names": ["num", "base_filename"]}],
        indexes=[],
    )
    with pytest.raises(RuntimeError, match="Unexpected unique"):
        validate_unique_contracts(
            inspector,
            schema="voice",
            table="voice_assignment_statuses",
            allowed=(("base_filename", "item_key"),),
        )


def test_validate_defaults_rejects_unexpected_default():
    inspector = _Inspector(columns=[{"name": "stage", "default": "'x'::character varying"}])
    with pytest.raises(RuntimeError, match="Default mismatch"):
        validate_defaults(inspector, schema="voice", table="voice_jobs", expected={})


def test_validate_defaults_accepts_canonical_string_form():
    inspector = _Inspector(columns=[{"name": "status", "default": "'pending'::character varying"}])
    validate_defaults(
        inspector,
        schema="voice",
        table="voice_assignment_statuses",
        expected={"status": "'pending'"},
    )
