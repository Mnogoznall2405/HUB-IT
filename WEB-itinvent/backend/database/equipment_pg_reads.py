"""Read the isolated IT Invent snapshot. Never consult the legacy pools or caches."""
from dataclasses import dataclass
from math import isfinite

from sqlalchemy import Engine, text

from backend.database.equipment_db import _group_rows_by_branch_location
from backend.utils.inv_no import normalize_inv_no_token


# db_id is part of every join, including the optional dimensions of an orphan card.
_ITEMS = """
FROM pilot_import.items i
LEFT JOIN pilot_import.ci_types t ON t.db_id=i.db_id AND t.ci_type=i.ci_type AND t.type_no=i.type_no
LEFT JOIN pilot_import.ci_models m ON m.db_id=i.db_id AND m.ci_type=i.ci_type AND m.model_no=i.model_no
LEFT JOIN pilot_import.vendors v ON v.db_id=i.db_id AND v.vendor_no=m.vendor_no
LEFT JOIN pilot_import.status s ON s.db_id=i.db_id AND s.status_no=i.status_no
LEFT JOIN pilot_import.owners o ON o.db_id=i.db_id AND o.owner_no=i.empl_no
LEFT JOIN pilot_import.branches b ON b.db_id=i.db_id AND b.branch_no=i.branch_no
LEFT JOIN pilot_import.locations l ON l.db_id=i.db_id AND l.loc_no=i.loc_no
WHERE i.db_id=:db AND i.ci_type=1
"""
_STOCK = _ITEMS.replace("WHERE i.db_id=:db AND i.ci_type=1", "WHERE i.db_id=:db AND i.ci_type=4")
# Historical joins must still resolve retired model IDs. Only active pickers/writers filter them.
_ACTIVE_MODEL = """NOT EXISTS (SELECT 1 FROM pilot_ops.retired_ids retired
    WHERE retired.db_id=m.db_id AND retired.category='model:' || CAST(m.ci_type AS text)
      AND retired.number=m.model_no)"""
_SEARCH = """
i.id, i.inv_no, i.serial_no, i.hw_serial_no, i.part_no,
i.ip_address, i.mac_address, i.netbios_name AS network_name, i.domain_name,
t.type_no, t.type_name, m.model_no, m.model_name, m.vendor_no, v.vendor_name,
s.status_no, s.descr AS status_name, o.owner_no AS empl_no, o.owner_display_name AS employee_name,
o.owner_dept AS employee_dept, b.branch_no, b.branch_name, l.loc_no, l.descr AS location_name
"""
_CARD = """
i.id, i.serial_no, i.hw_serial_no, i.part_no, i.ci_type, i.type_no, i.model_no,
i.status_no, i.empl_no, i.branch_no, i.loc_no, t.type_name, m.model_name, v.vendor_name,
s.descr AS status, o.owner_display_name AS employee_name, o.owner_dept AS employee_dept,
o.owner_email AS employee_email, b.branch_name, l.descr AS location, i.descr AS "DESCRIPTION",
i.ip_address, i.mac_address, i.netbios_name AS network_name, i.domain_name
"""
_GROUP = """
i.id AS "ID", i.inv_no AS "INV_NO", i.serial_no AS "SERIAL_NO", i.hw_serial_no AS "HW_SERIAL_NO",
i.part_no, i.type_no, t.type_name, i.model_no, m.model_name, i.empl_no,
o.owner_display_name AS employee_name, o.owner_dept AS employee_dept,
i.branch_no, b.branch_name, i.loc_no, l.descr AS location, i.status_no, s.descr AS status,
i.qty, i.ip_address, i.mac_address, i.netbios_name AS network_name, i.domain_name
"""
_FIELDS = {
    "serial": ("i.serial_no", "i.hw_serial_no"),
    "model": ("m.model_name",),
    "inv_no": ("CAST(CAST(i.inv_no AS bigint) AS text)",),
    "part_no": ("i.part_no",),
    "employee": ("o.owner_display_name", "o.owner_dept"),
    "branch": ("b.branch_name",),
    "location": ("l.descr",),
    "status": ("s.descr",),
    "vendor": ("v.vendor_name",),
    "type": ("t.type_name",),
    "ip": ("i.ip_address",),
    "mac": ("i.mac_address",),
    "netbios": ("i.netbios_name", "i.domain_name"),
}
_ALL = tuple(column for group in _FIELDS.values() for column in group)
_ORDER = "i.inv_no NULLS FIRST, i.id"


def _match(columns, term, params):
    params["pattern"] = f"%{term}%"
    checks = [f"{col} ILIKE :pattern ESCAPE ''" for col in columns]
    if term.isdecimal() and _FIELDS["inv_no"][0] in columns:
        params["number"] = float(term)
        checks.append("i.inv_no=:number")
    return " AND (" + " OR ".join(checks) + ")"


@dataclass(frozen=True)
class PostgresEquipmentReads:
    engine: Engine
    db_id: str
    scope: frozenset[int] | None
    writable: bool = False
    request_id: str | None = None
    if_match: str | None = None
    chunk_root: str | None = None
    mail_sender: object = None
    recognizer: object = None
    tasks: object = None
    task_controller: dict | None = None

    def version(self):
        if not self.writable:
            return 0
        return self._rows("SELECT coalesce(max(version),0) AS v FROM pilot_ops.operations WHERE db_id=:db")[0]["v"]

    def _scope(self, column="i.branch_no"):
        return "" if self.scope is None else f" AND {column}=ANY(CAST(:allowed AS integer[]))"

    def _rows(self, sql, **params):
        if self.scope is not None:
            params["allowed"] = sorted(self.scope)
        with self.engine.begin() as conn:
            conn.execute(text("SET TRANSACTION READ ONLY"))
            result = conn.execute(text(sql), {"db": self.db_id, **params})
            return [dict(row) for row in result.mappings()]

    def _page(self, columns, source, order, page, limit, params, key="equipment", *, offset=None):
        # A single snapshot includes the total even for a page after the last result.
        sql = f"""
            WITH matches AS (
                SELECT {columns}, row_number() OVER (ORDER BY {order}) AS position {source}
            )
            SELECT page_rows.*, totals.row_count
            FROM (SELECT count(*) AS row_count FROM matches) totals
            LEFT JOIN matches page_rows ON page_rows.position BETWEEN :first AND :last
            ORDER BY page_rows.position
        """
        start = (page - 1) * limit if offset is None else offset
        rows = self._rows(sql, first=start + 1, last=start + limit, **params)
        total = rows[0]["row_count"]
        data = []
        for row in rows:
            del row["row_count"]
            if row.pop("position") is not None:
                data.append(row)
        return {key: data, "total": total, "page": page, "pages": (total + limit - 1) // limit}

    def serial(self, q):
        term = q.strip()
        columns = _FIELDS["serial"] + _FIELDS["part_no"]
        if term.isdecimal():
            columns += _FIELDS["inv_no"]
        params = {}
        where = _match(columns, term, params)
        return self._rows(f"SELECT {_SEARCH} {_ITEMS} {self._scope()} {where} ORDER BY {_ORDER} LIMIT 200",
                          **params)

    def universal(self, q, page, limit, type_no, field):
        term = q.strip()
        source = _ITEMS + self._scope()
        params = {}
        if type_no is not None:
            source += " AND i.type_no=:type_no"
            params["type_no"] = type_no
        if term:
            source += _match(_FIELDS.get((field or "").strip().lower(), _ALL), term, params)
        return self._page(_SEARCH, source, _ORDER, page, limit, params)

    def card(self, inv_no):
        try:
            number = float(inv_no)
        except ValueError:
            return None
        if not isfinite(number):
            return None
        rows = self._rows(f"""
            SELECT {_CARD}, i.inv_no, i.qty, i.create_date AS date_create,
                   {"i.row_revision AS revision," if self.writable else ""}
                   i.ch_date AS date_last_modify, i.ch_user
            {_ITEMS} {self._scope()} AND i.inv_no=:inv
        """, inv=number)
        return rows[0] if rows else None

    def cards(self, tokens):
        numbers = [float(n) for token in tokens if (n := normalize_inv_no_token(token, strict_digits=True))]
        return self._rows(f"""
            SELECT {_CARD}, {"i.row_revision AS revision," if self.writable else ""}
                   i.id AS item_id, CAST(i.inv_no AS text) AS inv_no, l.descr AS location_name
            {_ITEMS} {self._scope()} AND i.inv_no=ANY(CAST(:numbers AS double precision[]))
            ORDER BY {_ORDER}
        """, numbers=numbers)

    def equipment(self, page, limit):
        return self._page(
            "CAST(i.inv_no AS text) AS inv_no, i.serial_no, t.type_name, m.model_name, "
            "o.owner_display_name AS employee_name, b.branch_name, l.descr AS location_name, "
            "s.descr AS status_name", _ITEMS + self._scope(), _ORDER, page, limit, {},
        )

    def object_equipment(self, branch_no, page, limit):
        result = self._page(
            """i.id, i.inv_no, i.serial_no, i.part_no, i.ip_address, i.descr AS description,
               t.type_name, m.model_name, v.vendor_name, s.descr AS status,
               o.owner_display_name AS employee_name, o.owner_dept AS employee_dept, l.descr AS location""",
            _ITEMS + self._scope() + " AND i.branch_no=:branch",
            "l.descr NULLS FIRST, i.inv_no NULLS FIRST, i.id", page, limit, {"branch": branch_no},
        )
        return {**result, "limit": limit}

    def grouped(self, page, limit, branch, *, stock=False):
        version = self.version()
        source = (_STOCK if stock else _ITEMS) + self._scope()
        columns = _GROUP + (', i.descr AS "DESCRIPTION", v.vendor_name AS manufacturer' if stock else '')
        if self.writable and not stock:
            columns += ", i.row_revision AS revision"
        if branch:
            source += " AND lower(b.branch_name)=lower(:branch)"
        order = "b.branch_name NULLS FIRST, l.descr NULLS FIRST, " + _ORDER
        result = self._page(columns, source, order, page, limit, {"branch": branch})
        rows = result.pop("equipment")
        if branch and self.scope is None:
            grouped = {branch: {}}
            for row in rows:
                grouped[branch].setdefault(row["location"] or "Не указано", []).append(row)
        else:
            grouped = _group_rows_by_branch_location(rows)
        return {**result, "grouped": grouped, "limit": limit, "data_version": version}

    def consumables(self, *, item=None, type_no=None, model=None, branch=None, location=None,
                    positive=False, limit=1):
        params = {"limit": limit}
        source = _STOCK + self._scope()
        for key, value in (("id", item), ("type_no", type_no), ("branch_no", branch), ("loc_no", location)):
            if value not in (None, ""):
                try:
                    params[key] = int(value)
                except ValueError:
                    return []
                source += f" AND i.{key}=:{key}"
        if positive:
            source += " AND i.qty>0"
        if model:
            source += " AND m.model_name ILIKE :model"
            params["model"] = f"%{model.strip()}%"
        return self._rows(f"""
            SELECT i.id, i.inv_no::text AS inv_no, i.type_no, t.type_name, i.model_no, m.model_name,
                   coalesce(i.qty,0) AS qty, i.branch_no, b.branch_name, i.loc_no, l.descr AS location_name,
                   i.part_no, i.descr AS description
            {source} ORDER BY m.model_name, b.branch_name, l.descr, i.id LIMIT :limit
        """, **params)

    def assigned(self, owner_no):
        return self._rows(f"""
            SELECT {_SEARCH}, i.inv_no::text AS inventory, o.owner_email AS employee_email,
                   i.descr AS description, i.create_date AS date_create, i.ch_date AS date_last_modify
            {_ITEMS} {self._scope()} AND i.empl_no=:owner ORDER BY {_ORDER}
        """, owner=owner_no)

    def branches(self, raw=False):
        fields = 'branch_no AS "BRANCH_NO", branch_name AS "BRANCH_NAME"' if raw else (
            "branch_no AS id, branch_name AS name"
        )
        return self._rows(f"""
            SELECT {fields} FROM pilot_import.branches
            WHERE db_id=:db AND branch_name IS NOT NULL {self._scope("branch_no")}
            ORDER BY branch_name, branch_no
        """)

    def rooms(self, branch_no, only_branch=False):
        try:
            number = None if branch_no in (None, "", "null") else int(branch_no)
        except ValueError:
            return []
        if self.scope is not None and number is not None and number not in self.scope:
            return []
        used = f"""EXISTS (SELECT 1 FROM pilot_import.items i
            WHERE i.db_id=l.db_id AND i.loc_no=l.loc_no {self._scope()}
            AND (CAST(:number AS bigint) IS NULL OR i.branch_no=:number))"""
        linked = f"""EXISTS (SELECT 1 FROM pilot_import.loc_branch lb
            WHERE lb.db_id=l.db_id AND lb.loc_no=l.loc_no {self._scope("lb.branch_no")}
            AND (CAST(:number AS bigint) IS NULL OR lb.branch_no=:number))"""
        restrict = (only_branch and number is not None) or self.scope is not None
        where = f"AND ({used} OR {linked})" if restrict else ""
        priority = f"{used} DESC, " if number is not None and not only_branch else ""
        return self._rows(f"""
            SELECT l.loc_no, l.descr AS loc_name FROM pilot_import.locations l
            WHERE l.db_id=:db AND l.loc_no IS NOT NULL {where}
            ORDER BY {priority}l.descr NULLS FIRST, l.loc_no
        """, number=number)

    def types(self):
        return self._rows("""
            SELECT ci_type AS "CI_TYPE", type_no AS "TYPE_NO", type_name AS "TYPE_NAME"
            FROM pilot_import.ci_types WHERE db_id=:db
            ORDER BY type_name NULLS FIRST, ci_type, type_no
        """)

    def models(self, type_no, ci_type):
        # The pre-migration read-only snapshot has no pilot_ops schema.
        active = _ACTIVE_MODEL if self.writable else "TRUE"
        return self._rows(f"""
            SELECT model_no, model_name, type_no, ci_type FROM pilot_import.ci_models m
            WHERE db_id=:db AND type_no=:type_no AND ci_type=:ci_type AND {active}
            ORDER BY model_name NULLS FIRST, model_no
        """, type_no=type_no, ci_type=ci_type)

    def statuses(self):
        return self._rows("""
            SELECT status_no, descr AS status_name FROM pilot_import.status
            WHERE db_id=:db ORDER BY descr NULLS FIRST, status_no
        """)

    def employees(self, term, page, limit):
        # Page the directory before counting equipment. Branch access limits the counts only.
        # Preserve the old join's multiplicity for duplicate owner records in imports.
        offset = (page - 1) * limit
        rows = self._rows(f"""
            WITH matches AS (
                SELECT db_id, owner_no, owner_display_name, owner_dept, count(*) AS copies
                FROM pilot_import.owners
                WHERE db_id=:db AND (owner_display_name ILIKE :q OR owner_dept ILIKE :q)
                GROUP BY db_id, owner_no, owner_display_name, owner_dept
            ), selected AS (
                SELECT * FROM matches
                ORDER BY owner_display_name NULLS FIRST, owner_no, owner_dept NULLS FIRST
                LIMIT :limit OFFSET :offset
            ), cards AS (
                SELECT o.owner_no, o.owner_display_name, o.owner_dept, o.copies * count(i.inv_no) AS equipment_count
                FROM selected o
                LEFT JOIN pilot_import.items i ON i.db_id=o.db_id AND i.empl_no=o.owner_no
                    AND i.db_id=:db AND i.ci_type=1 {self._scope()}
                GROUP BY o.owner_no, o.owner_display_name, o.owner_dept, o.copies
            )
            SELECT c.owner_no, coalesce(c.owner_display_name, '') AS name, c.owner_dept AS department,
                   c.equipment_count, totals.row_count
            FROM (SELECT count(*) AS row_count FROM matches) totals
            LEFT JOIN cards c ON true
            ORDER BY c.owner_display_name NULLS FIRST, c.owner_no, c.owner_dept NULLS FIRST
        """, q=f"%{term}%", limit=limit, offset=min(offset, 2**63 - 1))
        total = rows[0]["row_count"]
        for row in rows:
            del row["row_count"]
        employees = rows if offset < total else []
        return {"employees": employees, "total": total, "page": page, "pages": (total + limit - 1) // limit}

    def owners(self, term, limit):
        return self._rows("""
            SELECT owner_no AS "OWNER_NO", owner_display_name AS "OWNER_DISPLAY_NAME",
                   owner_dept AS "OWNER_DEPT"
            FROM pilot_import.owners WHERE db_id=:db
            AND (owner_display_name ILIKE :q OR owner_dept ILIKE :q)
            ORDER BY owner_display_name NULLS FIRST, owner_no LIMIT :limit
        """, q=f"%{term}%", limit=limit)

    def departments(self, limit):
        rows = self._rows("""
            SELECT min(trim(owner_dept)) AS dept FROM pilot_import.owners
            WHERE db_id=:db AND trim(owner_dept)<>''
            GROUP BY lower(trim(owner_dept)) ORDER BY lower(trim(owner_dept)) LIMIT :limit
        """, limit=limit)
        return [r["dept"] for r in rows]
