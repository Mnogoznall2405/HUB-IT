"""Isolated, read-only BSBF service for inventory. Never load the buh20 catalog."""
from __future__ import annotations

import asyncio
import time

from backend.services.inventory_1c import bsbf_part_no
from backend.services.warehouse_1c_service import (
    AUTOCOMPLETE_MAX_LIMIT,
    CATALOG_WAREHOUSES_MAX_ROWS,
    Warehouse1CCatalogUnavailableError,
    Warehouse1CService,
    _PROCESS_BRIDGE_DISABLED,
    empty_catalog_cache,
    normalize_catalog_text,
    normalize_text,
    one_c_text,
    ref_uuid,
)


class BsbfInventoryService(Warehouse1CService):
    source_base = "bsbf"
    # The employee card uses serial-level rows and pagination, never reserve totals.
    _employee_balance_aggregates = False

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self._warehouse_lock = asyncio.Lock()
        self._warehouse_until = 0.0
        self._project_warehouses = {}

    def load_catalog_cache(self):
        return empty_catalog_cache()

    def save_catalog_cache(self, payload):
        raise RuntimeError("У 1С 3.0 нет общего файлового кэша с 2.0")

    async def ensure_warehouses(self):
        if time.monotonic() < self._warehouse_until:
            return
        async with self._warehouse_lock:
            if time.monotonic() < self._warehouse_until:
                return
            rows = await self._run_process_bridge("inventory_warehouses", {})
            if rows is _PROCESS_BRIDGE_DISABLED:
                rows = await self._run_pooled(self._fetch_all_warehouses_sync)
            if not rows or len(rows) >= CATALOG_WAREHOUSES_MAX_ROWS:
                raise Warehouse1CCatalogUnavailableError("Не получен полный справочник складов 1С 3.0")
            self._warehouses_cache = rows
            self._warehouse_until = time.monotonic() + 300

    async def search_warehouses(self, *args, **kwargs):
        await self.ensure_warehouses()
        return await super().search_warehouses(*args, **kwargs)

    async def get_employee_warehouse(self, *args, branch_no=None, **kwargs):
        if branch_no is None:
            await self.ensure_warehouses()
            return await super().get_employee_warehouse(*args, **kwargs)
        entries = await self.project_warehouses(branch_no)
        return await super().get_employee_warehouse(*args, warehouse_entries=entries, **kwargs)

    async def project_warehouses(self, branch_no):
        async with self._warehouse_lock:
            until, entries = self._project_warehouses.get(branch_no, (0, []))
            if time.monotonic() >= until:
                rows = await self._run_process_bridge("inventory_warehouses", {"branch": branch_no})
                if rows is _PROCESS_BRIDGE_DISABLED:
                    rows = await self._run_pooled(self._read_project_warehouses, branch_no)
                if len(rows) >= CATALOG_WAREHOUSES_MAX_ROWS or any(not r[0] for r in rows):
                    raise Warehouse1CCatalogUnavailableError("Неполный справочник складов проекта")
                entries = [{"ref": r[0], "name": r[1]} for r in rows]
                self._project_warehouses[branch_no] = (time.monotonic() + 300, entries)
        return entries

    async def search_nomenclature(self, text="", limit=None, *, routing_user_key=None):
        text = normalize_text(text)
        if len(text) < 2:
            return []
        limit = min(AUTOCOMPLETE_MAX_LIMIT, max(1, int(limit or 20)))
        result = await self._run_process_bridge("inventory_search", {"text": text, "limit": limit})
        if result is _PROCESS_BRIDGE_DISABLED:
            result = await self._run_pooled(self._search_nomenclature_sync, text, limit)
        return result

    async def suggest_nomenclature(self, text="", limit=None, *, routing_user_key=None):
        return {"source_text": text, "tried_query": text,
                "results": await self.search_nomenclature(text, limit)}

    async def project_balances(self, branch, codes):
        rows = await self._run_process_bridge("inventory_project", {"branch": branch, "codes": codes})
        if rows is _PROCESS_BRIDGE_DISABLED:
            rows = await self._run_pooled(self._read_project, branch, codes)
        return rows

    @staticmethod
    def _project_roots(connection, branch):
        from backend.services.inventory_1c_serial import PROJECT_ROOTS

        codes = PROJECT_ROOTS[branch]
        values = connection.NewObject("Массив")
        for code in codes:
            values.Добавить(code)
        groups = connection.NewObject("Query")
        groups.Text = """
ВЫБРАТЬ С.Ссылка КАК Корень, С.Код КАК Код ИЗ Справочник.Склады КАК С
ГДЕ НЕ С.ПометкаУдаления И С.ЭтоГруппа И С.Код В (&Коды)
"""
        groups.SetParameter("Коды", values)
        selection = groups.Execute().Select()
        roots = connection.NewObject("Массив")
        found = []
        while selection.Next():
            roots.Добавить(selection.Корень)
            found.append(normalize_text(selection.Код))
        if sorted(found) != sorted(codes):
            raise Warehouse1CCatalogUnavailableError("Неполный список групп складов 1С 3.0")
        return roots

    @classmethod
    def _read_project_warehouses(cls, connection, branch):
        roots = cls._project_roots(connection, branch)
        query = connection.NewObject("Query")
        query.Text = f"""
ВЫБРАТЬ ПЕРВЫЕ {CATALOG_WAREHOUSES_MAX_ROWS}
    С.Ссылка КАК Склад, С.Наименование КАК Имя
ИЗ Справочник.Склады КАК С
ГДЕ НЕ С.ЭтоГруппа И НЕ С.ПометкаУдаления И С.Ссылка В ИЕРАРХИИ (&Корни)
"""
        query.SetParameter("Корни", roots)
        selection = query.Execute().Select()
        rows = []
        while selection.Next():
            rows.append([ref_uuid(connection, selection.Склад), normalize_text(selection.Имя)])
        return rows

    @classmethod
    def _read_project(cls, connection, branch, codes):
        roots = cls._project_roots(connection, branch)
        values = connection.NewObject("Массив")
        for code in codes:
            values.Добавить(code)
        # Keep individual batches. Grouping by code loses duplicates and serial conflicts.
        query = connection.NewObject("Query")
        query.Text = """
ВЫБРАТЬ ПЕРВЫЕ 5001
    О.Склад КАК Склад, О.Склад.Наименование КАК Имя,
    О.Номенклатура.Код КАК Код, О.СерияНоменклатуры.СерийныйНомер КАК Номер,
    О.КоличествоОстаток КАК ОстатокЕдиниц
ИЗ РегистрНакопления.бит_стр_ПартииТоваровНаСкладах.Остатки КАК О
ГДЕ О.КоличествоОстаток > 0 И О.Склад В ИЕРАРХИИ (&Корни) И НЕ О.Склад.ПометкаУдаления
    И (О.СерияНоменклатуры.СерийныйНомер <> &Пусто ИЛИ О.Номенклатура.Код В (&Коды))
"""
        query.SetParameter("Коды", values)
        query.SetParameter("Пусто", "")
        query.SetParameter("Корни", roots)
        selection = query.Execute().Select()
        rows = []
        while selection.Next():
            ref = ref_uuid(connection, selection.Склад)
            if not ref or len(rows) >= 5000:
                raise Warehouse1CCatalogUnavailableError("Неполные остатки проекта 1С 3.0")
            rows.append({"warehouse_ref": ref, "warehouse_name": normalize_text(selection.Имя),
                         "nomenclature_code": normalize_text(selection.Код),
                         "series_number": normalize_text(selection.Номер),
                         "qty_balance": float(selection.ОстатокЕдиниц)})
        return rows

    @staticmethod
    def _known_codes(connection, codes):
        values = connection.NewObject("Массив")
        for code in codes:
            values.Добавить(code)
        query = connection.NewObject("Query")
        query.Text = """
ВЫБРАТЬ РАЗЛИЧНЫЕ Н.Код КАК Код
ИЗ Справочник.Номенклатура КАК Н
ГДЕ НЕ Н.ПометкаУдаления И Н.Код В (&Коды)
"""
        query.SetParameter("Коды", values)
        selection = query.Execute().Select()
        found = []
        while selection.Next():
            found.append(one_c_text(connection, selection.Код))
        return found

    async def check_inventory_codes(self, codes):
        # Query clean codes, but return the originals as keys for the client.
        wanted = {normalize_text(c): bsbf_part_no(c) for c in codes if normalize_text(c)}
        values = list(dict.fromkeys(code for code in wanted.values() if code))
        if not values:
            return {"available": True, "missing": []}
        rows = await self._run_process_bridge("inventory_codes", {"codes": values})
        if rows is _PROCESS_BRIDGE_DISABLED:
            rows = await self._run_pooled(self._known_codes, values)
        found = {normalize_catalog_text(c) for c in rows}
        return {"available": True, "missing": [raw for raw, code in wanted.items()
                                               if code and normalize_catalog_text(code) not in found]}


bsbf_service = BsbfInventoryService()
