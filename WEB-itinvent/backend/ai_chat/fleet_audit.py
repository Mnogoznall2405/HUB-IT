"""One scoped population for the assistant's fleet summary and the full workbook."""
from __future__ import annotations

import math
import re
import time
from collections import Counter
from datetime import datetime, timezone
from io import BytesIO

from backend.ai_chat.artifact_generator import Workbook, _docx_payload, _style_xlsx_sheet
from backend.services import inventory_health as health
from backend.services.inventory_read import normalize_mac


CPU_RULE = "Ориентир для проверки: Intel Core i3/i5/i7/i9 до 8-го поколения или Ryzen серий 1000/2000."
RAM_RULE = "ОЗУ: меньше 8 ГБ — проверить расширение; от 8 до 16 ГБ — оценить нагрузку. Допуск 0,5 ГБ на резерв ОС."
PRIORITIES = {
    "urgent": "1. Срочно", "replacement": "2. Проверка перед заменой", "upgrade": "3. Модернизация",
    "diagnostics": "4. Диагностика", "refresh": "5. Инвентаризация", "monitor": "6. Наблюдение",
}
METRICS = {
    "legacy_cpu_pc": "Старая линейка CPU", "cpu_unclassified_pc": "Поколение CPU не определено",
    "low_ram_pc": "Мало ОЗУ", "ram_under_target_pc": "ОЗУ от 8 до 16 ГБ (не включая 16)",
    "ram_pressure_pc": "Устойчивая нагрузка ОЗУ", "ram_review_pc": "Проверить расширение ОЗУ (ПК)",
    "ram_unknown_pc": "Нет объёма ОЗУ", "hdd_pc": "Есть HDD", "storage_unknown_pc": "Нет данных о дисках",
    "low_space_pc": "Мало места", "drive_replacement_units": "Диски для проверки перед заменой (шт.)",
    "battery_review_pc": "Проверить батарею", "urgent_pc": "Отказ диска",
    "drive_wear_pc": "Износ диска от 90%", "drive_hot_pc": "Температура диска от 65 °C",
    "drive_warning_pc": "Предупреждение о состоянии диска", "smart_errors_pc": "Неисправленные ошибки SMART",
    "incomplete_pc": "Неполные данные CPU, ОЗУ или дисков в свежем отчёте",
}


def _cpu(model: str) -> tuple[str, bool | None]:
    # Conservative shortlist, not a support matrix, a manufacture date or proof of incompatibility.
    mobile = re.search(r"\bcore(?:\(tm\))?\s+i[3579][ -](1[01])\d{2}g[147]\b", model, re.I)
    if mobile:
        return f"Intel Core {mobile[1]}", False
    match = re.search(r"\bcore(?:\(tm\))?\s+i[3579][ -](\d{4,5})(?:[a-z]{1,3}\d?)?\b", model, re.I)
    if match:
        generation = int(match[1][:-3])
        if 2 <= generation <= 14:
            return f"Intel Core {generation}", generation < 8
    match = re.search(r"\bryzen\s+[3579]\s+([1-9])\d{3}[a-z]{0,3}\b", model, re.I)
    if match:
        return f"Ryzen {match[1]}000", int(match[1]) < 3
    return "Не определено", None


def _text(value):
    return str(value).strip()[:200] if isinstance(value, (int, float, str)) else ""


def _inspect(record, host, now):
    stamp = host.get("last_full_snapshot_at")
    valid = type(stamp) is int and 0 < stamp <= now
    fresh = valid and now - stamp <= health.DAY
    skipped = health._block(health._block(host.get("last_full_collection")).get("collector_skipped"))
    model = "" if "cpu_model" in skipped else _text(host.get("cpu_model"))
    platform, legacy = _cpu(model)
    ram = health._number(host.get("ram_gb"), 65536) or None
    passport = {} if "hardware_passport" in skipped else health._block(host.get("hardware_passport"))
    disks = [] if "storage" in skipped else health._rows(host.get("storage"))
    modules = health._rows(passport.get("ram_modules"))
    capacities = [health._number(m.get("capacity_bytes"), 2**50) for m in modules]
    if capacities and all(capacities) and len(capacities) == passport.get("ram_slots_used"):
        ram = round(sum(capacities) / 2**30, 2)
    specs = [f"{_text(m.get('type')) or '?'} / {_text(m.get('speed_mhz')) or '?'} МГц" for m in modules]
    row = {
        "hostname": _text(record.get("hostname")), "inv_no": _text(record.get("inventory_inv_no")),
        "branch": _text(record.get("branch_name")), "location": _text(record.get("location_name")),
        "snapshot_at": datetime.fromtimestamp(stamp, timezone.utc).isoformat() if valid else None,
        "status": "fresh" if fresh else "stale" if valid else "unknown",
        "cpu": model, "platform": platform, "ram_gb": ram, "modules": "; ".join(specs),
        "slots_used": health._number(passport.get("ram_slots_used"), 128),
        "slots_free": health._number(passport.get("ram_slots_free"), 128),
        "free_gb": None if "ops_health" in skipped else health._number(health._block(host.get("ops_health")).get("system_drive_free_gb")),
        "battery_health_pct": health._number(passport.get("battery_health_percent"), 100),
        "disks": [], "priority": "refresh", "actions": ["Получить полный отчёт агента и повторить анализ"],
    }
    drive_units = 0
    drive_signals = set()
    for disk in disks:
        flags = {item["code"] for item in health.diagnostics({"storage": [disk]}, now)["issues"]}
        drive_signals.update(flags)
        drive_units += bool(flags & {"drive_failure", "drive_wear"})
        extra = health._block(disk.get("extended_info"))
        row["disks"].append({
            "media": _text(disk.get("media_type")), "model": _text(disk.get("model") or disk.get("name")),
            "health": _text(disk.get("health_status")), "wear": health._number(disk.get("wear_out_percentage"), 100),
            "temperature": health._number(disk.get("temperature"), 150),
            "read_errors": health._number(extra.get("read_errors_uncorrected"), 2**53),
            "write_errors": health._number(extra.get("write_errors_uncorrected"), 2**53),
        })
    if not fresh:
        return row, {}
    observations = health.diagnostics({**host, "storage": disks, "hardware_passport": passport,
                                       "ops_health": {} if "ops_health" in skipped else host.get("ops_health")}, now)
    signals = {item["code"]: item["action"] for item in observations["issues"]
               if item["code"].startswith(("drive_", "disk_")) or item["code"] in {"battery_wear", "ram_pressure"}}
    hdd = any(d["media"].upper() == "HDD" for d in row["disks"])
    low = ram is not None and ram < 7.5
    mid = ram is not None and 7.5 <= ram < 15.5
    memory = low or "ram_pressure" in signals
    smart_errors = any(d["read_errors"] or d["write_errors"] for d in row["disks"])
    incomplete = legacy is None or not ram or not disks or any(not d["health"] for d in row["disks"])
    metrics = {
        "legacy_cpu_pc": legacy is True, "cpu_unclassified_pc": legacy is None, "ram_unknown_pc": ram is None,
        "low_ram_pc": low, "ram_under_target_pc": mid, "ram_pressure_pc": "ram_pressure" in signals,
        "ram_review_pc": memory, "hdd_pc": hdd, "storage_unknown_pc": not disks,
        "low_space_pc": bool({"disk_low", "disk_critical"} & signals.keys()),
        "drive_replacement_units": drive_units, "battery_review_pc": "battery_wear" in signals,
        "urgent_pc": "drive_failure" in signals,
        "drive_wear_pc": "drive_wear" in drive_signals, "drive_hot_pc": "drive_hot" in drive_signals,
        "drive_warning_pc": "drive_warning" in drive_signals, "smart_errors_pc": smart_errors,
        "incomplete_pc": incomplete,
    }
    actions = list(signals.values())
    if smart_errors:
        actions.append("Сверить неисправленные ошибки чтения и записи с предыдущими замерами SMART")
    if legacy:
        actions.append("Старая платформа: сверить поддержку ОС и стоимость замены ПК")
    if low:
        actions.append("Мало ОЗУ: проверить слоты, тип и возможность расширения до 16 ГБ")
    elif mid and not memory:
        actions.append("Сверить потребление памяти с нагрузкой рабочего места")
    if hdd:
        actions.append("Проверить роль HDD и интерфейс перед переходом на SSD")
    if incomplete:
        actions.append("Уточнить неполные характеристики оборудования")
    if metrics["urgent_pc"]:
        priority = "urgent"
    elif drive_units or metrics["battery_review_pc"]:
        priority = "replacement"
    elif legacy or memory or hdd:
        priority = "upgrade"
    elif actions:
        priority = "diagnostics"
    else:
        priority = "monitor"
    row.update(priority=priority, actions=actions or ["Продолжить плановое наблюдение"])
    row["reasons"] = [METRICS[key] for key, value in metrics.items() if value]
    row["ram_gap_gb"] = max(0, 16 - math.ceil(ram)) if memory and ram else None
    return row, metrics


def _support_plan(totals, metrics):
    steps = [
        ("Сегодня", "Дежурный инженер", "Проверить резервные копии и отказы дисков",
         metrics["urgent_pc"], "Для каждого отказа есть результат диагностики и решение о замене"),
        ("Первая неделя", "Администратор инвентаризации", "Восстановить сбор полных отчётов",
         totals["needs_refresh"], "У каждого ПК есть свежий отчёт или указана причина недоступности"),
        ("Первая неделя", "Инженер поддержки", "Уточнить характеристики по неполным отчётам",
         metrics["incomplete_pc"], "Проверены модель CPU, объём ОЗУ и состояние дисков; исключения зафиксированы"),
        ("До 14 дней", "Инженер поддержки", "Проверить накопители с высоким износом",
         metrics["drive_wear_pc"], "Проверены SMART и резервная копия; для каждого диска принято решение"),
        ("До 30 дней", "Инженер рабочих мест", "Проверить слоты и подобрать память с учётом нагрузки",
         metrics["ram_review_pc"], "Подтверждены форм-фактор, частота, число модулей и результат повторного замера"),
        ("До 30 дней", "Инженер рабочих мест", "Проверить назначение HDD и состояние накопителей",
         metrics["hdd_pc"], "Выделены системные HDD, проверены интерфейс и перенос данных"),
        ("До 60 дней", "Руководитель поддержки", "Сравнить ремонт и замену устаревших платформ",
         metrics["legacy_cpu_pc"], "Есть обоснование по каждому ПК, проверены совместимость и цены"),
        ("До 90 дней", "Руководитель поддержки", "Ввести регламент профилактики и повторной диагностики",
         totals["visible_pc"], "Сверить журнал чисток и инвентарь, сравнить долю свежих отчётов и повторных обращений с исходной"),
    ]
    return [dict(when=when, owner=owner, action=action, pc=count, check=check)
            for when, owner, action, count, check in steps]


def audit_fleet(hosts, records, now, checkpoint):
    by_key = {(_text(h.get("host_key")) or normalize_mac(h.get("mac_address"))
               or _text(h.get("hostname")).lower()): h for h in hosts if isinstance(h, dict)}
    rows, metrics = [], Counter()
    for key, record in records.items():
        checkpoint()
        row, counts = _inspect(record, by_key.get(key, {}), now)
        rows.append(row)
        metrics.update(counts)
    rows.sort(key=lambda r: (PRIORITIES[r["priority"]], r["branch"], r["hostname"], r["inv_no"]))
    fresh = sum(row["status"] == "fresh" for row in rows)
    totals = {"visible_pc": len(rows), "fresh_reports": fresh, "needs_refresh": len(rows) - fresh,
              "missing_reports": sum(row["status"] == "unknown" for row in rows),
              "stale_reports": sum(row["status"] == "stale" for row in rows)}
    return {
        "generated_at": datetime.fromtimestamp(now, timezone.utc).isoformat(),
        "totals": totals, "fleet": {key: metrics[key] for key in METRICS},
        "rules": [CPU_RULE, RAM_RULE, "Рекомендации по свежим данным за 24 часа, не подтверждённая заявка.",
                  "Группы пересекаются. При отсутствии свежих отчётов оценка потребности невозможна."],
        "support_plan": _support_plan(totals, metrics), "items": rows,
    }


def _sheet(title, header, rows):
    def cell(value):
        if value is None or value == "":
            return "Нет данных"
        if type(value) in (int, float):
            return value
        text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", str(value))
        if len(text) > 32766:
            raise ValueError("Слишком длинное значение в отчёте.")
        return "'" + text if text.lstrip().startswith(("=", "+", "-", "@")) else text

    return {"title": title, "rows": [header, *([cell(v) for v in row] for row in rows)]}


def _workbook(sheets):
    # Portal reports preserve numeric cells for filtering and sums, unlike free-form model tables.
    book = Workbook()
    book.remove(book.active)
    for spec in sheets:
        sheet = book.create_sheet(spec["title"])
        for row in spec["rows"]:
            sheet.append(row)
        _style_xlsx_sheet(sheet)
        sheet.sheet_view.showGridLines = False
        sheet.row_dimensions[1].height = 34
        sheet.print_title_rows = "1:1"
        sheet.sheet_properties.pageSetUpPr.fitToPage = True
        sheet.page_setup.orientation = "landscape"
        sheet.page_setup.fitToWidth = 1
        sheet.page_setup.fitToHeight = 0
        if sheet.title == "План поддержки":
            sheet.column_dimensions["C"].width = 48
            sheet.column_dimensions["E"].width = 65
            for index in range(2, sheet.max_row + 1):
                sheet.row_dimensions[index].height = 60
        elif sheet.max_column == 2:
            sheet.column_dimensions["A"].width = 44
            sheet.column_dimensions["B"].width = 84
    stream = BytesIO()
    book.save(stream)
    return stream.getvalue()


def _current_audit(user, database_id, branch):
    from backend.ai_chat.tools.it_reports import fleet_population

    hosts, records = fleet_population(user, database_id, branch)
    if not records:
        raise ValueError("Нет доступных компьютеров.")
    return audit_fleet(hosts, records, int(time.time()), lambda: None)


def support_document(user, database_id, branch):
    audit = _current_audit(user, database_id, branch)
    totals, metrics = audit["totals"], audit["fleet"]
    coverage = round(100 * totals["fresh_reports"] / totals["visible_pc"], 1)
    sections = [
        {"heading": "Исходная ситуация",
         "body": f"Всего ПК: {totals['visible_pc']}. Свежие отчёты: {totals['fresh_reports']} ({coverage}%). "
                 f"Обновить данные: {totals['needs_refresh']}. "
                 "Неизвестные характеристики не считаются признаком исправности."},
        {"heading": "Приоритеты модернизации",
         "body": (f"По свежим отчётам: старые линейки CPU — {metrics['legacy_cpu_pc']} ПК, "
                  f"мало ОЗУ — {metrics['low_ram_pc']}, устойчивая нагрузка на память — {metrics['ram_pressure_pc']}, "
                  f"установлены HDD — {metrics['hdd_pc']}. Проверить перед заменой: "
                  f"{metrics['drive_replacement_units']} накопителей. Категории ПК пересекаются."
                  if totals["fresh_reports"] else "Сначала обновить инвентаризацию. Нет данных для оценки потребности.")},
        {"heading": "Как организовать поддержку",
         "body": "Завести единый журнал обращений с привязкой к ПК, филиалу и категории сбоя. "
                 "На первой неделе измерить время первого ответа, долю повторных обращений и охват профилактикой. "
                 "Согласовать целевые значения с руководителями филиалов, ежемесячно сравнивать с исходными. "
                 "Для повторяющихся проблем вести инструкции по диагностике и проверке после ремонта."},
        {"heading": "Условия принятия решений",
         "body": f"{CPU_RULE} {RAM_RULE} Перед закупкой сверить совместимость, свободные остатки, резервы и цены. "
                 "Сроки и роли ниже предложены для согласования. Задачи и заявки не созданы."},
    ]
    return _docx_payload({
        "title": "План развития технической поддержки на 90 дней",
        "metadata": {
            "report": True,
            "report_summary": f"HUB Inventory · {database_id} · {branch or 'Все доступные филиалы'} · {audit['generated_at']}",
            "report_sections": sections,
            "report_tables": [{"title": "План работ и контроль результата",
                               "rows": [["Срок и роль", "Работа и объём", "Критерий выполнения"],
                                        *[[f"{s['when']}\n{s['owner']}", f"{s['action']}\nПК: {s['pc']}", s["check"]]
                                          for s in audit["support_plan"]]]}],
        },
    })


def fleet_workbook(user, database_id, branch):
    audit = _current_audit(user, database_id, branch)
    rows = audit["items"]
    totals = audit["totals"]
    summary = [
        ("Источник", "HUB Inventory: последние полные отчёты агентов"), ("База", database_id),
        ("Филиал", branch or "Все доступные"), ("Сформировано", audit["generated_at"]),
        ("Всего видимых ПК", totals["visible_pc"]), ("Свежие за сутки", totals["fresh_reports"]),
        ("Требуют обновления", totals["needs_refresh"]),
        ("Нет полного отчёта или неверная дата", totals["missing_reports"]),
        ("Старше суток", totals["stale_reports"]),
        *[(label, audit["fleet"][key]) for key, label in METRICS.items()],
        *[("Критерий", rule) for rule in audit["rules"]],
        ("Дефицит до 16 ГБ, оценка (ГБ)", sum(p["ram_gap_gb"] for p in rows if p.get("ram_gap_gb") is not None)
         if any(p.get("ram_gap_gb") is not None for p in rows) else "Не рассчитан"),
        ("Ограничения", "Категории пересекаются. Возраст ПК, совместимость с Windows 11 и закупочные цены не установлены."),
        ("План", "Сроки и роли предложены, задачи не назначены. Сверить совместимость, резерв и доступные остатки в 1С."),
    ]
    states = {"fresh": "За сутки", "stale": "Устарело", "unknown": "Нет отчёта"}
    branches = {}
    for pc in rows:
        counts = branches.setdefault(pc["branch"], Counter())
        counts["total"] += 1
        counts[pc["status"]] += 1
        counts[pc["priority"]] += 1
    return _workbook([
        _sheet("Сводка", ["Показатель", "Значение"], summary),
        _sheet("План поддержки", ["Срок", "Ответственная роль", "Действие", "ПК", "Как проверить результат"],
               (step.values() for step in audit["support_plan"])),
        _sheet("Филиалы", ["Филиал", "Всего", "Свежие", "Обновить", *PRIORITIES.values()],
               ((name, c["total"], c["fresh"], c["total"] - c["fresh"], *(c[key] for key in PRIORITIES))
                for name, c in sorted(branches.items()))),
        _sheet("Все ПК", ["ПК", "Инв. номер", "Филиал", "Кабинет", "Отчёт UTC", "Актуальность", "Приоритет",
                         "Рекомендации", "Процессор", "Линейка", "ОЗУ, ГБ", "Модули", "Занято слотов",
                         "Свободно слотов", "Свободно на системном диске, ГБ", "Накопители", "Остаток ёмкости батареи, %",
                         "Основания", "Дефицит ОЗУ до 16 ГБ, оценка (ГБ)"],
               ((p["hostname"], p["inv_no"], p["branch"], p["location"], p["snapshot_at"], states[p["status"]],
                 PRIORITIES[p["priority"]], "\n".join(p["actions"]), p["cpu"], p["platform"], p["ram_gb"],
                 p["modules"], p["slots_used"], p["slots_free"], p["free_gb"],
                 ", ".join(d["media"] or "?" for d in p["disks"]), p["battery_health_pct"],
                 "\n".join(p.get("reasons", [])), p.get("ram_gap_gb")) for p in rows)),
        _sheet("Накопители", ["ПК", "Инв. номер", "Филиал", "Актуальность", "Тип", "Модель", "Состояние", "Износ, %", "°C",
                              "Неисправленные ошибки чтения", "Неисправленные ошибки записи"],
               ((p["hostname"], p["inv_no"], p["branch"], states[p["status"]], d["media"], d["model"],
                 d["health"], d["wear"], d["temperature"], d["read_errors"], d["write_errors"])
                for p in rows for d in p["disks"])),
    ])


def cleaning_workbook(user, database_id, branch, days):
    from backend.ai_chat.tools.itinvent_works import permitted_branches
    from backend.json_db.works import WorksManager

    allowed = permitted_branches(user, database_id)
    if branch:
        allowed = {branch.casefold()} if allowed is None else allowed & {branch.casefold()}
    report = WorksManager(strict_inventory=True).get_pc_cleaning_statistics(
        period_days=days, db_name=database_id, visible_branches=allowed, include_inventory=True, until=datetime.now(),
    )
    if not report["inventory"]:
        raise ValueError("Нет доступных компьютеров.")
    totals = report["totals"]
    return _workbook([
        _sheet("Профилактика", ["Показатель", "Значение"], [
            ("Источник", "Текущий инвентарь ITINVENT и журнал чисток HUB"), ("База", database_id),
            ("Филиал", branch or "Все доступные"), ("Сформировано", report["generated_at"]),
            ("Период, суток", days), ("Начало", report["start_date"]), ("Конец", report["end_date"]),
            ("Всего ПК", totals["total_pc"]), ("Обслужено ПК", totals["cleaned_pc"]),
            ("Осталось проверить", totals["remaining_pc"]), ("Чисток", totals["cleanings_period"]),
            ("Охват, %", totals["coverage_percent"]), ("Нет истории", sum(not p["last_cleaned_at"] for p in report["inventory"])),
            ("Порядок работ", "Сначала проверить давние чистки, отдельно сверить отсутствующие записи с ответственными."),
        ]),
        _sheet("Филиалы", ["Филиал", "Всего ПК", "Обслужено", "Осталось", "Чисток", "Охват, %"],
               ((r["branch"], r["total_pc"], r["cleaned_pc"], r["remaining_pc"], r["cleanings_period"], r["coverage_percent"])
                for r in report["branches"])),
        _sheet("Все ПК", ["Филиал", "Кабинет", "Инв. номер", "ID", "Модель", "Последняя чистка", "Статус"],
               ((p["branch"], p["location"], p["inv_no"], p["equipment_id"], p["model_name"], p["last_cleaned_at"],
                 "Обслужен" if p["cleaned"] else "Запланировать" if p["last_cleaned_at"] else "Сверить историю")
                for p in sorted(report["inventory"], key=lambda p: (p["cleaned"], p["last_cleaned_at"] or "z", p["branch"])))),
    ])
