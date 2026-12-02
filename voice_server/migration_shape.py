"""PostgreSQL shape validation helpers for voice Alembic adoption migrations."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Sequence

VOICE_REQUIRED_TABLES = (
    "voice_jobs",
    "share_links",
    "voice_assignment_statuses",
    "label_projects",
    "glossary_terms",
)
VOICE_INDEX_CONTRACT = (
    ("voice_jobs", "ix_voice_jobs_base_filename", ["base_filename"], False),
    ("voice_jobs", "ix_voice_jobs_status", ["status"], False),
    ("voice_jobs", "ix_voice_jobs_created_at", ["created_at"], False),
    ("voice_jobs", "ix_voice_jobs_archive_at", ["archive_at"], False),
    ("share_links", "ix_share_links_expires_at", ["expires_at"], False),
    ("voice_assignment_statuses", "ix_voice_assignment_statuses_base", ["base_filename"], False),
    ("voice_assignment_statuses", "uq_voice_assignment_statuses_base_key", ["base_filename", "item_key"], True),
    ("label_projects", "ix_label_projects_created_at", ["created_at"], False),
    ("glossary_terms", "uq_glossary_terms_term_key", ["term_key"], True),
    ("glossary_terms", "ix_glossary_terms_status", ["status"], False),
)


@dataclass(frozen=True)
class ColumnShape:
    type_names: tuple[str, ...]
    nullable: bool
    length: int | None = None
    timezone: bool | None = None


def string(length: int, nullable: bool) -> ColumnShape:
    return ColumnShape(("VARCHAR",), nullable, length=length)


def text(nullable: bool = True) -> ColumnShape:
    return ColumnShape(("TEXT",), nullable)


def json_column(nullable: bool = True) -> ColumnShape:
    return ColumnShape(("JSON",), nullable)


def timestamp(nullable: bool = True) -> ColumnShape:
    return ColumnShape(("TIMESTAMP",), nullable, timezone=True)


def integer(nullable: bool = True) -> ColumnShape:
    return ColumnShape(("INTEGER",), nullable)


def bigint(nullable: bool = True) -> ColumnShape:
    return ColumnShape(("BIGINT",), nullable)


def boolean(nullable: bool = True) -> ColumnShape:
    return ColumnShape(("BOOLEAN",), nullable)


def float_column(nullable: bool = True) -> ColumnShape:
    return ColumnShape(("DOUBLE_PRECISION", "FLOAT"), nullable)


def validate_table_shape(
    inspector,
    *,
    schema: str,
    table: str,
    columns: dict[str, ColumnShape],
    primary_key: Sequence[str],
) -> None:
    """Fail closed unless an existing table is safe to treat as the expected shape."""
    if not inspector.has_table(table, schema=schema):
        raise RuntimeError(f"Missing expected table {schema}.{table}")

    actual_columns = {
        str(item.get("name") or ""): item for item in inspector.get_columns(table, schema=schema)
    }
    errors: list[str] = []
    missing = sorted(set(columns) - set(actual_columns))
    unexpected = sorted(set(actual_columns) - set(columns))
    if missing:
        errors.append("missing columns: " + ", ".join(missing))
    if unexpected:
        errors.append("unexpected columns: " + ", ".join(unexpected))

    for name, expected in columns.items():
        actual = actual_columns.get(name)
        if actual is None:
            continue
        actual_type = actual.get("type")
        type_name = type(actual_type).__name__
        if type_name not in expected.type_names:
            errors.append(f"column {name} type {type_name}, expected {'/'.join(expected.type_names)}")
            continue
        if expected.length is not None and getattr(actual_type, "length", None) != expected.length:
            errors.append(
                f"column {name} length {getattr(actual_type, 'length', None)}, expected {expected.length}"
            )
        if bool(actual.get("nullable")) != expected.nullable:
            errors.append(f"column {name} nullable={actual.get('nullable')}, expected {expected.nullable}")
        if expected.timezone is not None and bool(getattr(actual_type, "timezone", False)) != expected.timezone:
            errors.append(
                f"column {name} timezone={getattr(actual_type, 'timezone', False)}, expected {expected.timezone}"
            )

    pk = inspector.get_pk_constraint(table, schema=schema) or {}
    pk_columns = [str(item) for item in (pk.get("constrained_columns") or [])]
    if pk_columns != list(primary_key):
        errors.append(f"primary key {pk_columns}, expected {list(primary_key)}")
    foreign_keys = inspector.get_foreign_keys(table, schema=schema)
    check_constraints = inspector.get_check_constraints(table, schema=schema)
    if foreign_keys:
        errors.append(f"unexpected foreign key constraints: {len(foreign_keys)}")
    if check_constraints:
        errors.append(f"unexpected check constraints: {len(check_constraints)}")

    if errors:
        raise RuntimeError(f"Shape mismatch in {schema}.{table}: " + "; ".join(errors))


def validate_index(
    inspector,
    *,
    schema: str,
    table: str,
    name: str,
    columns: Sequence[str],
    unique: bool,
) -> None:
    """Require an index with the exact name, uniqueness, and column order."""
    indexes = inspector.get_indexes(table, schema=schema)
    actual = next((item for item in indexes if str(item.get("name") or "") == name), None)
    if actual is None:
        raise RuntimeError(f"Missing expected index {schema}.{table}.{name}")
    actual_columns = [str(item) for item in (actual.get("column_names") or [])]
    problems: list[str] = []
    if bool(actual.get("unique")) != unique:
        problems.append(f"unique={actual.get('unique')}, expected {unique}")
    if actual_columns != list(columns):
        problems.append(f"columns={actual_columns}, expected {list(columns)}")
    dialect_options = actual.get("dialect_options") or {}
    for option, value in dialect_options.items():
        if value is None or value is False:
            continue
        if isinstance(value, (list, tuple, set, dict)) and not value:
            continue
        problems.append(f"unexpected dialect option {option}={value!r}")
    if actual.get("include_columns"):
        problems.append(f"unexpected include columns {actual.get('include_columns')}")
    if problems:
        raise RuntimeError(f"Index mismatch in {schema}.{table}.{name}: " + "; ".join(problems))


def validate_unique_contracts(
    inspector,
    *,
    schema: str,
    table: str,
    allowed: Sequence[Sequence[str]],
) -> None:
    """Reject unique constraints/indexes outside the exact runtime contract."""
    allowed_sets = {tuple(columns) for columns in allowed}
    offenders: list[str] = []
    for item in inspector.get_unique_constraints(table, schema=schema):
        columns = tuple(str(col) for col in (item.get("column_names") or []))
        if columns not in allowed_sets:
            offenders.append(f"constraint {item.get('name') or '<unnamed>'} on {list(columns)}")
    for item in inspector.get_indexes(table, schema=schema):
        if not bool(item.get("unique")):
            continue
        columns = tuple(str(col) for col in (item.get("column_names") or []))
        if columns not in allowed_sets:
            offenders.append(f"index {item.get('name') or '<unnamed>'} on {list(columns)}")
    if offenders:
        raise RuntimeError(f"Unexpected unique constraint/index on {schema}.{table}: " + "; ".join(offenders))


def validate_no_extra_constraints(inspector, *, schema: str, table: str) -> None:
    """The voice schema contract has primary keys and indexes, but no FK/CHECK constraints."""
    foreign_keys = inspector.get_foreign_keys(table, schema=schema)
    check_constraints = inspector.get_check_constraints(table, schema=schema)
    if foreign_keys or check_constraints:
        raise RuntimeError(
            f"Unexpected constraints on {schema}.{table}: "
            f"foreign_keys={len(foreign_keys)}, check_constraints={len(check_constraints)}"
        )


def validate_defaults(
    inspector,
    *,
    schema: str,
    table: str,
    expected: dict[str, str | None],
) -> None:
    """Require exact presence/absence of server defaults after canonicalization."""

    def normalize(value: object) -> str | None:
        if value is None:
            return None
        normalized = str(value).strip().lower()
        if normalized.endswith("::character varying"):
            normalized = normalized[: -len("::character varying")].strip()
        return normalized

    errors: list[str] = []
    actual_columns = inspector.get_columns(table, schema=schema)
    for item in actual_columns:
        name = str(item.get("name") or "")
        actual_default = normalize(item.get("default"))
        expected_default = normalize(expected.get(name))
        if actual_default != expected_default:
            errors.append(f"column {name} default {actual_default!r}, expected {expected_default!r}")
    if errors:
        raise RuntimeError(f"Default mismatch in {schema}.{table}: " + "; ".join(errors))


def validate_no_unique_on(
    inspector,
    *,
    schema: str,
    table: str,
    columns: Sequence[str],
) -> None:
    """Reject a legacy unique constraint/index that contradicts the final contract."""
    expected = list(columns)
    offenders: list[str] = []
    for item in inspector.get_unique_constraints(table, schema=schema):
        if [str(col) for col in (item.get("column_names") or [])] == expected:
            offenders.append(str(item.get("name") or "<unnamed constraint>"))
    for item in inspector.get_indexes(table, schema=schema):
        if bool(item.get("unique")) and [str(col) for col in (item.get("column_names") or [])] == expected:
            offenders.append(str(item.get("name") or "<unnamed index>"))
    if offenders:
        raise RuntimeError(
            f"Obsolete unique constraint/index on {schema}.{table}({', '.join(expected)}): "
            + ", ".join(sorted(set(offenders)))
        )
