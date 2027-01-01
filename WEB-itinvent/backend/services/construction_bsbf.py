"""Construction in BSBF. A site is a warehouse tree, its children are project GUIDs."""
from __future__ import annotations

import asyncio
import logging
import threading
from collections import Counter, defaultdict
from datetime import datetime, timedelta
from itertools import count
from time import perf_counter

from backend.services.construction_approvals import approval_summary, load_approvals
from backend.services.construction_management_service import normalize_construction_group_ref
from backend.services.inventory_1c_serial import PROJECT_ROOTS
from backend.services.warehouse_1c_bsbf import bsbf_service
from backend.services.warehouse_1c_construction import (
    CONSTRUCTION_SCAN_MAX, CONSTRUCTION_WINDOW_DAYS, ConstructionSnapshotStore,
    build_construction_snapshot, query_construction_objects,
)
from backend.services.warehouse_1c_construction_requests import page_construction_requests
from backend.services.warehouse_1c_it_requests import (
    REQUEST_DOCUMENT, _execute_rows, _iso_datetime, _ref_uuid, _text, _load_lines,
    _load_assignments, _load_document_events, build_request_view, _summary_from_view,
    IT_REQUEST_EVENT_MAX, _base_event, _make_reference_array,
)
from backend.services.warehouse_1c_service import (
    Warehouse1CQueryError, Warehouse1CValidationError, _PROCESS_BRIDGE_DISABLED,
)

_NAMES = {10: "Вологда", 25: "Сеяха", 29: "Можайск", 33: "Шарапово",
          39: "Космодром Восточный", 40: "Железногорск"}
_ROOTS = {code: (f"bsbf-{branch}", name) for branch, name in _NAMES.items()
          for code in PROJECT_ROOTS[branch]}


def _site(code, folders):
    seen = set()
    while code and code not in seen:
        if code in _ROOTS:
            return _ROOTS[code]
        seen.add(code)
        parent, name = folders.get(code, ("", ""))
        if not parent and name:
            return f"bsbf-root-{code.lower()}", name
        code = parent
    return None


def build_sites(rows, folders, *, window_from=None, history=()):
    # A missing warehouse is resolvable only when the project has exactly one site.
    sites = defaultdict(set)
    links = [*rows, *history]
    for row in links:
        site = _site(row["parent"], folders)
        if site and row["group_ref"]:
            sites[row["group_ref"]].add(site)
    counts = Counter(row["group_ref"] for row in rows)
    projects = defaultdict(dict)
    headers = []
    names = {}
    for index, row in enumerate(links):
        project = row["group_ref"]
        matches = sites[project]
        ref, name = next(iter(matches)) if len(matches) == 1 else ("", "")
        if ref:
            names[ref] = name
            projects[ref][project] = row["group_name"]
        if index < len(rows):
            headers.append({**row, "group_ref": ref, "group_name": name})
    snapshot = build_construction_snapshot(headers, window_from=window_from)
    for ref in sorted(names.keys() - {item["object_ref"] for item in snapshot["items"]}):
        snapshot["items"].append({
            "object_ref": ref, "kind": "project", "name": names[ref], "search_text": names[ref],
            "request_count": 0, "requests_last_30_days": 0, "posted_count": 0,
            "latest_request_at": None, "latest_request_number": "", "recent_requests": [],
            "department_names": [], "warehouse_names": [], "responsible_names": [],
            "team": [], "managed": False, "managed_object_id": None,
        })
    snapshot["summary"]["project_count"] = len(names)
    for card in snapshot["items"]:
        if card["kind"] == "unassigned":
            card["name"] = "Без однозначной площадки или проекта"
            continue
        members = projects[card["object_ref"]]
        card["source_groups"] = [
            {"group_ref": key, "group_name": name, "request_count": counts[key]}
            for key, name in sorted(members.items(), key=lambda pair: pair[1].casefold())
        ]
        card["search_text"] += " " + " ".join(members.values())
    snapshot["summary"]["site_project_count"] = sum(len(v) for v in projects.values())
    return snapshot


def _project_links(c):
    # The annual summary window must never expire a project's work journal.
    old = _execute_rows(c, """
ВЫБРАТЬ РАЗЛИЧНЫЕ З.ЗСГП_Проект КАК Проект1,
    З.ЗСГП_Проект.Наименование КАК ИмяПроекта, З.Склад.Родитель.Код КАК Род
ИЗ Документ.бит_стр_ЗаявкаНаМПЗ КАК З
ГДЕ НЕ З.ПометкаУдаления
""", {})
    history = []
    while old.Next():
        history.append({"group_ref": _ref_uuid(c, old.Проект1),
                        "group_name": str(old.ИмяПроекта or "").strip(), "parent": str(old.Род or "").strip()})
    return history


def load_sites(c, *, projects_only=False):
    selection = _execute_rows(c, """
ВЫБРАТЬ С.Код КАК КодС, С.Наименование КАК ИмяС, С.Родитель.Код КАК Род
ИЗ Справочник.Склады КАК С ГДЕ НЕ С.ПометкаУдаления И С.ЭтоГруппа
""", {})
    folders = {}
    while selection.Next():
        folders[str(selection.КодС).strip()] = (str(selection.Род or "").strip(), str(selection.ИмяС).strip())
    if projects_only:
        return build_sites([], folders, history=_project_links(c))
    start = datetime.combine(datetime.now().date() - timedelta(days=CONSTRUCTION_WINDOW_DAYS), datetime.min.time())
    r = _execute_rows(c, f"""
ВЫБРАТЬ ПЕРВЫЕ {CONSTRUCTION_SCAN_MAX}
    З.Ссылка КАК СсылкаЗаявки, З.ЗСГП_Проект КАК Проект1,
    З.ЗСГП_Проект.Наименование КАК ИмяПроекта, З.Склад.Родитель.Код КАК Род,
    З.ВходящийНомер КАК ВхНомер, З.Номер КАК НомерСистемный,
    З.Дата КАК ДатаЗаявки, З.ДатаВыполнения КАК Срок, З.Проведен КАК Проведена,
    З.Склад КАК Склад, З.ПодразделениеОрганизации КАК Отдел, З.Ответственный КАК Ответственный,
    З.Инициатор КАК Инициатор, З.Организация КАК Организация, З.Поставщик КАК Поставщик,
    З.Комментарий КАК Комментарий, З.ВходящаяДата КАК ВхДата, З.ДатаСозданияДокумента КАК Создан
ИЗ Документ.бит_стр_ЗаявкаНаМПЗ КАК З
ГДЕ НЕ З.ПометкаУдаления И З.Дата >= &ДатаНачала
УПОРЯДОЧИТЬ ПО З.Дата УБЫВ, З.Ссылка
""", {"ДатаНачала": start})
    rows = []
    while r.Next():
        rows.append({
            "request_ref": _ref_uuid(c, r.СсылкаЗаявки),
            "group_ref": _ref_uuid(c, r.Проект1), "group_name": str(r.ИмяПроекта or "").strip(),
            "parent": str(r.Род or "").strip(),
            "request_number": _text(c, r.ВхНомер) or _text(c, r.НомерСистемный),
            "system_number": _text(c, r.НомерСистемный), "date": _iso_datetime(r.ДатаЗаявки),
            "required_date": _iso_datetime(r.Срок), "posted": bool(r.Проведена),
            "warehouse_ref": _ref_uuid(c, r.Склад), "warehouse_name": _text(c, r.Склад),
            "department_name": _text(c, r.Отдел), "responsible_name": _text(c, r.Ответственный),
            "initiator_name": _text(c, r.Инициатор), "organization_name": _text(c, r.Организация),
            "supplier_ref": _ref_uuid(c, r.Поставщик), "supplier_name": _text(c, r.Поставщик),
            "comment": _text(c, r.Комментарий), "incoming_date": _iso_datetime(r.ВхДата),
            "created_at": _iso_datetime(r.Создан),
        })
    snapshot = build_sites(rows, folders, window_from=start.date(), history=_project_links(c))
    snapshot["rows"] = rows
    return snapshot


def _load_bsbf_reserves(connection, references):
    # BSBF stores balances in the item unit. Only 2.0 has БазоваяЕдиницаИзмерения.
    selection = _execute_rows(
        connection,
        f"""
ВЫБРАТЬ ПЕРВЫЕ {IT_REQUEST_EVENT_MAX + 1}
    Р.ЗаявкаНаМПЗ КАК СсылкаЗаявки,
    Р.КлючСтрокиЗаявкиНаМПЗ КАК КлючСтроки,
    Р.Номенклатура КАК Номенклатура,
    Р.Номенклатура.ЕдиницаИзмерения КАК ЕдиницаРезерва,
    ВЫБОР КОГДА МИНИМУМ(Р.КоличествоОстаток) < 0 ТОГДА -1
        ИНАЧЕ СУММА(Р.КоличествоОстаток) КОНЕЦ КАК КоличествоДокумента,
    NULL КАК СсылкаДокумента, NULL КАК НомерДокумента, NULL КАК ДатаДокумента
ИЗ РегистрНакопления.бит_стр_ТоварыВРезервеНаСкладах.Остатки(, ЗаявкаНаМПЗ В (&Заявки)) КАК Р
СГРУППИРОВАТЬ ПО Р.ЗаявкаНаМПЗ, Р.КлючСтрокиЗаявкиНаМПЗ, Р.Номенклатура
""",
        {"Заявки": _make_reference_array(connection, references)},
    )
    rows = []
    while selection.Next():
        if len(rows) >= IT_REQUEST_EVENT_MAX:
            raise RuntimeError("Превышен лимит строк резервов 1С")
        event = _base_event(connection, selection, "reserved")
        event["unit_name"] = _text(connection, selection.ЕдиницаРезерва)
        event["unit_ref"] = _ref_uuid(connection, selection.ЕдиницаРезерва)
        rows.append(event)
    return rows


def read_bsbf(c, payload):
    if "headers" not in payload:
        if payload.get("projects_only") is True:
            started = perf_counter()
            catalog = load_sites(c, projects_only=True)
            return {"items": catalog["items"], "query_ms": (perf_counter() - started) * 1000}
        return load_sites(c)
    headers = payload["headers"]
    references = [bsbf_service._rebuild_document_ref(c, REQUEST_DOCUMENT, row["request_ref"])
                  for row in headers]
    lines = defaultdict(list)
    events = defaultdict(list)
    for line in _load_lines(c, references, bsbf=True):
        lines[line["request_ref"]].append(line)
    for batch in (_load_assignments(c, references, bsbf=True),
                  _load_document_events(c, references, bsbf=True), _load_bsbf_reserves(c, references)):
        for event in batch:
            events[event["request_ref"]].append(event)
    detail = bool(payload.get("detail"))
    approvals = load_approvals(c, references, [r["request_ref"] for r in headers], detail=detail)
    result = []
    for row in headers:
        ref = row["request_ref"]
        view = build_request_view(row, lines[ref], events[ref])
        view.pop("parent", None)
        item = view if detail else _summary_from_view(view)
        item["approval"] = approvals[ref]
        result.append(item)
    return result


def _read(payload):
    try:
        result = bsbf_service._run_process_bridge_sync("construction_bsbf", payload, timeout=95)
        if result is _PROCESS_BRIDGE_DISABLED:
            return asyncio.run(bsbf_service._run_pooled(read_bsbf, payload, timeout=90))
        return result
    except Exception as exc:
        raise Warehouse1CQueryError("Не удалось получить данные строительства из 1С 3.0") from exc


def _load(_):
    data = _read({})
    data["summaries"] = {}
    data["lock"] = threading.Lock()
    return data


def _load_task_catalog(_):
    started = perf_counter()
    catalog = _read({"projects_only": True})
    logging.getLogger(__name__).info(
        "bsbf_task_catalog query_ms=%.1f total_ms=%.1f",
        catalog["query_ms"], (perf_counter() - started) * 1000,
    )
    return catalog


# Keep the lightweight directory isolated from the request and approval cache.
task_catalog = ConstructionSnapshotStore(loader=_load_task_catalog)
portfolio = ConstructionSnapshotStore(loader=_load)
_approval_reads = count(1)


def _task_sites():
    data = portfolio.peek_fresh()
    if data is not None:
        return data
    try:
        data, cache = task_catalog.get(None)
    except Warehouse1CQueryError:
        # A first compact read can fail after the full snapshot has expired.
        _, previous = portfolio.last_success()
        if previous is None:
            raise
        return previous
    if cache["state"] == "stale":
        # Both views describe the same GUIDs. Falling back to an older compact
        # list would undo renames or resurrect a project removed by a full refresh.
        full_at, full = portfolio.last_success()
        compact_at, compact = task_catalog.last_success()
        return full if full_at >= compact_at else compact
    return data


def current_sites(*, projects_only=False):
    data = _task_sites() if projects_only else portfolio.get(None)[0]
    return {i["object_ref"]: i for i in data["items"] if i["kind"] == "project"}


class ConstructionScopeNotFound(LookupError):
    """The requested site or project is not present in the BSBF portfolio."""


def _request_groups(data, site_id, group_refs, whole_site):
    site = next((item for item in data["items"]
                 if item["kind"] == "project" and item["object_ref"] == site_id), None)
    if not site:
        raise ConstructionScopeNotFound("Площадка не найдена")
    if whole_site:
        return site["source_groups"]
    try:
        refs = {normalize_construction_group_ref(ref) for ref in group_refs}
    except ValueError as exc:
        raise Warehouse1CValidationError(str(exc)) from exc
    groups = [group for group in site["source_groups"] if group["group_ref"] in refs]
    if not refs or {group["group_ref"] for group in groups} != refs:
        raise ConstructionScopeNotFound("Направление не найдено в объекте")
    return groups


def _requests(site_id, group_refs, refresh, filters, request_ref=None, whole_site=False):
    # Only the selected snapshot may authorize rows. A previous in-memory
    # version distinguishes a changed site on manual refresh from a bad URL.
    previous = portfolio.peek_fresh() if refresh else None
    data, cache = portfolio.get(None, force_refresh=refresh)
    try:
        groups = _request_groups(data, site_id, group_refs, whole_site)
    except ConstructionScopeNotFound as exc:
        if previous is None or previous is data:
            raise
        _request_groups(previous, site_id, group_refs, whole_site)
        raise Warehouse1CValidationError("Состав площадки изменился. Обновите карточку.") from exc
    owned = {group["group_ref"] for group in groups}
    rows = [r for r in data["rows"] if r["group_ref"] in owned]
    if request_ref is not None:
        row = next((r for r in rows if r["request_ref"] == request_ref.lower()), None)
        if row is None:
            return None
        # Concurrent reads can start within one Windows clock tick.
        sequence = next(_approval_reads)
        detail = _read({"headers": [row], "detail": True})[0]
        approval = detail.get("approval")
        if approval and approval["status"] != "unavailable":
            key = row["request_ref"]
            with data["lock"]:
                current = data["summaries"].get(key)
                versions = data.setdefault("approval_versions", {})
                if sequence > versions.get(key, 0):
                    versions[key] = sequence
                    if current is not None:
                        data["summaries"][key] = {**current, "approval": approval_summary(approval)}
        return detail

    # Cache only within this 1C snapshot. Switching site -> project reuses the same rows.
    with data["lock"]:
        summaries = data["summaries"]
        missing = [row for row in rows if row["request_ref"] not in summaries]
        versions = data.setdefault("approval_versions", {})
        for offset in range(0, len(missing), 16):
            # A detail started before this batch may still be waiting for 1C.
            sequence = next(_approval_reads)
            for view in _read({"headers": missing[offset:offset + 16]}):
                key = view["request_ref"]
                summaries[key] = view
                if view.get("approval", {}).get("status") not in (None, "unavailable"):
                    versions[key] = sequence
        scoped = [summaries[row["request_ref"]] for row in rows]
    return page_construction_requests({
        "id": data["snapshot_id"], "as_of": data["as_of"], "window_from": data["window_from"],
        "truncated": data["scan_truncated"], "source_groups": groups, "summaries": scoped,
    }, cache, **filters)


def project_groups(source_groups, managed):
    """Match HUB settings by project GUID, keeping fresh 1C names and counts."""
    settings = {g["group_ref"]: g for g in managed.get("groups", [])}
    return [{**group,
             "chief_engineer": settings.get(group["group_ref"], {}).get("chief_engineer"),
             "handed_over": settings.get(group["group_ref"], {}).get("handed_over", False)}
            for group in source_groups]


class ConstructionBSBF:
    async def get_construction_objects(self, *, managed_objects, **filters):
        try:
            page = await asyncio.to_thread(query_construction_objects, None, snapshot_store=portfolio, **filters)
        except ValueError as exc:
            raise Warehouse1CValidationError(str(exc)) from exc
        teams = {m["id"]: m for m in managed_objects if m["id"].startswith("bsbf-")}
        for item in page["items"]:
            ref = item["object_ref"]
            if ref in teams:
                item.update(managed=True, managed_object_id=ref, team=teams[ref]["team"],
                            source_groups=project_groups(item["source_groups"], teams[ref]))
        return page

    async def get_construction_object_requests(self, *, site_id, group_refs, refresh, whole_site=False, **filters):
        try:
            return await asyncio.to_thread(_requests, site_id, group_refs, refresh, filters, whole_site=whole_site)
        except ValueError as exc:
            raise Warehouse1CValidationError(str(exc)) from exc

    async def get_construction_object_request_detail(self, *, site_id, group_refs, request_ref, whole_site=False):
        return await asyncio.to_thread(_requests, site_id, group_refs, False, {}, request_ref, whole_site=whole_site)


construction_bsbf = ConstructionBSBF()
