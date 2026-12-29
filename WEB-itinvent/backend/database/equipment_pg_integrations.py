"""Inventory identity and warehouse projections on the bound PostgreSQL catalog."""
from dataclasses import replace
import re

from backend.database import equipment_pg_documents, queries
from backend.database.equipment_pg_reads import _CARD, _GROUP, _ITEMS
from backend.database.equipment_pg_writes import EquipmentError, execute

_PART = "trim(coalesce(i.part_no,''))"
_EXCLUDED = f"lower({_PART}) ~ '^нет[[:space:]]+в[[:space:]]+1[сc]'"
_PENDING = f"({_PART} IN ('','-','—') OR lower({_PART}) ~ 'не[[:space:]]*найден')"
_LINKED = f"(NOT {_PENDING} AND NOT ({_EXCLUDED}))"
_OWNER = 'o.owner_no AS "OWNER_NO",o.owner_display_name AS "OWNER_DISPLAY_NAME",o.owner_dept AS "OWNER_DEPT"'
_COLUMNS = _CARD + ", i.id AS item_id, i.inv_no::text AS inv_no, l.descr AS location_name, i.empl_no AS owner_no"


def _limit(n, maximum=500):
    return min(max(int(n or 1), 1), maximum)


def _ids(values):
    return list(dict.fromkeys(int(n) for n in values or [] if str(n).isdigit() and int(n) > 0))


class InventoryQueries:
    def __init__(self, pg, actor):
        self.pg = pg
        self.actor = actor
        self.source = _ITEMS + pg._scope()

    def _select(self, tail="", columns=_COLUMNS, **params):
        from backend.services.inventory_1c import comparison_source, migrated_branches

        source = comparison_source.get()
        migrated = migrated_branches(self.pg.db_id)
        if source and migrated:
            # Intersect with the existing access filter. NULL branches remain in 2.0.
            tail = " AND coalesce(i.branch_no=ANY(CAST(:migrated AS integer[])),false)=:use_bsbf " + tail
            params.update(migrated=list(migrated), use_bsbf=source == "bsbf")
        return self.pg._rows(f"SELECT {columns} {self.source} {tail}", **params)

    def get_all_equipment_flat(self, limit):
        return self._select("ORDER BY i.inv_no,i.id LIMIT :n",
                            _GROUP + ', i.descr AS "DESCRIPTION",v.vendor_name AS manufacturer',
                            n=max(int(limit), 1))

    def get_equipment_grouped(self, page, limit):
        return self.pg.grouped(page, limit, None)

    def workspace(self, address):
        if not address:
            return []
        # Determine the active PC, its owner and the most recent previous owner in one snapshot.
        return self.pg._rows(f"""
            WITH pc AS (
                SELECT i.id,i.inv_no,i.ci_type,i.empl_no,i.ip_address,m.model_name,t.type_name,
                       o.owner_display_name AS owner_name
                {self.source} AND i.status_no=1 AND i.ip_address=:address
                ORDER BY i.id DESC LIMIT 1
            )
            SELECT p.id AS "ID",p.inv_no AS "INV_NO",p.ci_type AS "CI_TYPE",p.empl_no AS "EMPL_NO",
                   p.ip_address AS "IP_ADDRESS",p.model_name AS "MODEL_NAME",p.type_name AS "TYPE_NAME",
                   p.owner_name,i.inv_no AS linked_inv,
                   (i.id=p.id OR old.empl_no_old=prev.empl_no_old) AS linked
            FROM pc p
            LEFT JOIN pilot_import.items i ON i.db_id=:db AND i.empl_no=p.empl_no AND i.status_no=1
                   AND i.ci_type=1 {self.pg._scope()}
            LEFT JOIN LATERAL (
                SELECT h.empl_no_old FROM pilot_import.ci_history h
                WHERE h.db_id=:db AND h.item_id=p.id ORDER BY h.hist_id DESC LIMIT 1
            ) prev ON true
            LEFT JOIN LATERAL (
                SELECT h.empl_no_old FROM pilot_import.ci_history h
                WHERE h.db_id=:db AND h.item_id=i.id ORDER BY h.hist_id DESC LIMIT 1
            ) old ON true
            ORDER BY i.id
        """, address=address)

    def get_equipment_by_inv(self, inv_no):
        return self.pg.card(str(inv_no))

    def get_equipment_items_by_inv_nos(self, inv_nos):
        return self.pg.cards(inv_nos or [])

    def get_equipment_by_owner(self, owner_no):
        return self._select("AND i.empl_no=:owner ORDER BY i.inv_no", owner=owner_no)

    def get_equipment_history_by_inv(self, inv_no):
        card = self.get_equipment_by_inv(inv_no)
        return dict(item_id=card["id"] if card else None,
                    history=equipment_pg_documents.history(self.pg, card["id"]) if card else [])

    def list_pc_cards_for_binding(self):
        return self._select("AND i.inv_no IS NOT NULL ORDER BY i.id DESC",
                            """i.id AS item_id,i.inv_no::text AS inv_no,t.type_name,i.mac_address,i.netbios_name AS network_name,
                               i.domain_name,i.ip_address,m.model_name,i.branch_no,b.branch_name,
                               l.descr AS location_name,o.owner_display_name AS employee_name""")

    def get_equipment_items_by_serials(self, serials, include_suffix):
        tokens = [re.sub("[^0-9A-Za-z]", "", str(v or "")).upper() for v in serials or []]
        patterns = [("%" if include_suffix else "") + token for token in tokens if token]
        if not patterns:
            return []
        return self._select("""
            AND (upper(regexp_replace(i.serial_no,'[^0-9A-Za-z]','','g')) LIKE ANY(CAST(:patterns AS text[]))
              OR upper(regexp_replace(i.hw_serial_no,'[^0-9A-Za-z]','','g')) LIKE ANY(CAST(:patterns AS text[])))
            ORDER BY i.id DESC
        """, patterns=patterns)

    def resolve_pc_context_by_mac_or_hostname(self, mac_address, hostname):
        mac = queries._normalize_mac_for_lookup(mac_address)
        host = (hostname or "").strip().upper()
        if mac:
            rows = self._select("""
                AND :mac=ANY(regexp_split_to_array(translate(upper(i.mac_address),':-.',''),'[;,[:space:]]+'))
                ORDER BY i.id DESC LIMIT 1
            """, mac=mac)
            if rows:
                return rows[0]
        if host:
            for candidate in dict.fromkeys((host, host.split(".")[0])):
                rows = self._select("""AND (upper(i.netbios_name)=:name OR upper(i.domain_name)=:name)
                                       ORDER BY i.id DESC LIMIT 1""", name=candidate)
                if rows:
                    return rows[0]
        return None

    def search_owners(self, search_term, limit):
        return self.pg.owners(search_term, _limit(limit, 50000))

    def list_owners_compact(self, limit):
        visible = ""
        if self.pg.scope is not None:
            visible = f"""AND EXISTS (SELECT 1 FROM pilot_import.items i
                WHERE i.db_id=o.db_id AND i.empl_no=o.owner_no AND i.ci_type=1 {self.pg._scope()})"""
        return self.pg._rows(f"""SELECT {_OWNER} FROM pilot_import.owners o WHERE db_id=:db
            AND trim(owner_display_name)<>'' {visible} ORDER BY owner_display_name,owner_no LIMIT :n""",
                             n=_limit(limit, 50000))

    def get_owner_by_no(self, owner_no):
        rows = self.pg._rows(f"""SELECT {_OWNER},o.owner_email AS "OWNER_EMAIL",
            to_jsonb(o)->>'owner_login' AS "OWNER_LOGIN" FROM pilot_import.owners o
            WHERE o.db_id=:db AND o.owner_no=:owner""", owner=owner_no)
        return rows[0] if rows else None

    def get_owner_email_by_no(self, owner_no):
        return (self.get_owner_by_no(owner_no) or {}).get("OWNER_EMAIL")

    def get_owner_part_no_counts(self):
        from backend.services.inventory_1c import migrated_branches

        # Preserve card identity for serial matching without expanding legacy buckets.
        return self._select(
            """AND (i.empl_no>0 OR (i.branch_no=ANY(CAST(:projects AS integer[]))
                   AND trim(i.serial_no)<>'')) GROUP BY i.empl_no,i.branch_no,i.part_no""",
            """i.empl_no AS owner_no,i.branch_no,i.part_no,count(*) AS item_count,
               jsonb_agg(jsonb_build_object('id',i.id,'serial',i.serial_no))
               FILTER (WHERE i.branch_no=ANY(CAST(:projects AS integer[]))) AS cards""",
            projects=list(migrated_branches(self.pg.db_id)),
        )

    def count_equipment_by_owners_and_part_nos(self, owner_nos, part_nos):
        codes = [p.strip().lower() for p in (part_nos or []) if queries._is_usable_hub_part_no(p)]
        rows = self._select(f"""AND i.empl_no=ANY(CAST(:owners AS integer[]))
                            AND lower({_PART})=ANY(CAST(:codes AS text[])) GROUP BY 1,2""",
                            f"i.empl_no,lower({_PART}) AS code,count(*) AS n", owners=_ids(owner_nos), codes=codes)
        return {(r["empl_no"], r["code"]): r["n"] for r in rows}

    def _owner_counts(self, owners, limit, terms):
        parts, model = queries._resolve_hub_equipment_match_targets(**terms)
        if not parts and not model:
            return []
        conditions = []
        if parts:
            conditions.append(f"lower({_PART})=ANY(CAST(:parts AS text[]))")
        if model:
            conditions.append(f"({'TRUE' if not parts else _PENDING} AND m.model_name ILIKE :model)")
        extra = "AND i.empl_no=ANY(CAST(:owners AS integer[]))" if owners is not None else ""
        return self._select(f"""AND i.empl_no>0 {extra} AND ({' OR '.join(conditions)})
                             GROUP BY i.empl_no ORDER BY hub_count DESC,owner_display_name,i.empl_no LIMIT :n""",
                            """i.empl_no AS owner_no,count(*) AS hub_count,
                               coalesce(max(o.owner_display_name),'') AS owner_display_name,
                               coalesce(max(o.owner_dept),'') AS owner_dept""",
                            parts=[p.lower() for p in parts], model=f"%{model}%", owners=owners, n=limit)

    def count_all_owners_by_hub_query(self, limit, **terms):
        return self._owner_counts(None, _limit(limit, 5000), terms)

    def count_equipment_by_owners_hub_query(self, owner_nos, **terms):
        owners = _ids(owner_nos)
        result = dict.fromkeys(owners, 0)
        result.update({r["owner_no"]: r["hub_count"] for r in self._owner_counts(owners, len(owners), terms)})
        return result

    def _matches(self, clause, limit, prefer=None, **params):
        rows = self._select(f"""AND ({clause}) ORDER BY (i.empl_no=:preferred) DESC NULLS LAST,
                             o.owner_display_name NULLS FIRST,i.inv_no LIMIT :n""",
                            preferred=prefer, n=limit, **params)
        return [queries._normalize_hub_match_row(r, prefer_owner_no=prefer) for r in rows]

    def list_hub_items_by_part_no(self, part_no, limit):
        code = str(part_no or "").strip()
        return self._matches(f"lower({_PART})=lower(:code)", _limit(limit), code=code) if code else []

    def match_nomenclature_to_hub_query(self, part_nos, model_patterns, prefer_owner_no, limit):
        prefer = queries._normalize_prefer_owner_no(prefer_owner_no)
        parts = [p.strip().lower() for p in part_nos or [] if queries._is_usable_hub_part_no(p)]
        patterns = ["%" + p.strip() + "%" for p in model_patterns or [] if p and len(p.strip()) >= 3]
        n = _limit(limit, 200)
        exact = self._matches(f"lower({_PART})=ANY(CAST(:parts AS text[]))", n, prefer, parts=parts)
        candidates = self._matches(f"{_PENDING} AND m.model_name ILIKE ANY(CAST(:patterns AS text[]))",
                                   n, prefer, patterns=patterns)
        return dict(exact=exact, candidates=candidates)

    def count_hub_part_no_coverage(self):
        row = self._select(columns=f"""count(*) FILTER(WHERE {_PENDING}) AS pending_count,
            count(*) FILTER(WHERE {_EXCLUDED}) AS not_in_1c_count,
            count(*) FILTER(WHERE {_LINKED}) AS linked_count,count(*) AS total_count""")[0]
        return {**row, **{"legacy_" + k: v for k, v in row.items() if k != "total_count"}}

    def list_hub_equipment_by_part_no_status(self, status, limit, offset, q, has_owner):
        owner = has_owner if has_owner in ("with", "without") else "all"
        mode = {"not_in_1c": _EXCLUDED, "linked": _LINKED}.get(status, _PENDING)
        clause = {"with": "AND i.empl_no>0", "without": "AND coalesce(i.empl_no,0)=0"}.get(owner, "")
        where = f"""AND {mode} {clause} AND concat_ws(' ',i.inv_no,i.serial_no,i.hw_serial_no,i.part_no,
                    m.model_name,t.type_name,v.vendor_name,o.owner_display_name,o.owner_dept) ILIKE :q"""
        n, start = _limit(limit), max(0, offset)
        params = dict(q=f"%{(q or '').strip()}%")
        rows = self._select(where + """ ORDER BY (coalesce(i.empl_no,0)=0),o.owner_display_name,
                             i.inv_no LIMIT :n OFFSET :start""", n=n, start=start, **params)
        total = self._select(where, "count(*) AS n", **params)[0]["n"]
        return dict(items=[queries._normalize_hub_match_row(r, prefer_owner_no=None) for r in rows],
                    total=total, limit=n, offset=start, has_owner=owner)

    def list_hub_part_no_projection_candidates(self, limit, offset):
        return self._select(f"AND NOT {_PENDING} ORDER BY i.id LIMIT :n OFFSET :start",
                            f"i.id,i.inv_no,{_PART} AS part_no", n=_limit(limit, 5000), start=max(0, offset))

    def _groups(self, limit, count=None, code=""):
        groups = f"SELECT {_PART} AS part_no,count(*) AS hub_count {self.source} AND {_LINKED} GROUP BY 1"
        return self.pg._rows(f"""
            WITH grouped AS ({groups})
            SELECT part_no,hub_count FROM grouped
            WHERE CAST(:count AS bigint) IS NULL OR hub_count<:count OR (hub_count=:count AND part_no>:code)
            ORDER BY hub_count DESC,part_no LIMIT :n
        """, count=count, code=code, n=limit)

    def count_hub_items_by_usable_part_no(self, limit):
        return self._groups(_limit(limit, 20000))

    def get_hub_items_by_usable_part_no_page(self, limit, after_hub_count, after_part_no):
        n = _limit(limit)
        rows = self._groups(n+1, after_hub_count, after_part_no)
        total = self._select(f"AND {_LINKED}", f"count(DISTINCT {_PART}) AS n")[0]["n"]
        return dict(items=rows[:n], total=total, has_more=len(rows)>n, returned=min(n, len(rows)), source="sql_keyset")

    def update_equipment_fields(self, inv_no, fields, changed_by):
        if set(fields) != {"part_no"}:
            raise PermissionError("This integration may only project the 1C code")
        return self._write_part(inv_no, fields["part_no"], None)

    def update_equipment_part_no_if_current(self, inv_no, part_no, expected_part_no, changed_by):
        return self._write_part(inv_no, part_no, str(expected_part_no or "").strip())

    def _write_part(self, inv_no, value, expected):
        if not self.pg.writable or self.actor is None:
            raise PermissionError("An authorized reconciliation actor is required")
        from backend.services.equipment_pg_service import _number

        def apply(tx):
            row, = tx.locked([_number(str(inv_no))])
            if expected is not None and (row["part_no"] or "") != expected:
                return {"updated": False}
            updated = tx.update(row, {"part_no": code})
            if updated is not row:
                tx.history(row, updated, "Сверка кода номенклатуры 1С")
            return {"updated": True}

        code = str(value or "").strip()
        pg = replace(self.pg, request_id=None)
        try:
            result = execute(pg, self.actor, "warehouse_projection",
                             dict(inv_no=inv_no, part_no=code, expected=expected), apply)
        except EquipmentError as exc:
            if exc.status == 404:
                return False
            raise
        return result["updated"]
