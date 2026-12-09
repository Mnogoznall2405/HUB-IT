# Верификация MCP-инструментов: домен IT INVENT EQUIPMENT/CORE

Дата: 2026-12-09. Worktree: `C:/Temp/wt-intel`. Метод: прямой детерминированный
вызов инструментов (без LLM) через `Tool().execute(context=..., args=...)` против
боевого SQL Server ITINVENT **только на чтение**; черновики action-cards и
confirm-path — против изолированной SQLite appdb; mutation-исполнители не
выполнялись против прода (проверены моками и статически).

Матрица кейсов: 129 кейсов до исправлений (`eq_cases_full.json`), 50 ключевых
кейсов после исправлений, RBAC/edge/error-handling включены. Harness:
`C:/Temp/auditfix/eqharness.py` (вне репозитория).

## Инвентарь домена (29 инструментов)

Расхождение с исходной матрицей: в домен входят **9** draft-инструментов, а не 8
(в матрице не учтён `pc_cleaning_draft` либо один из works-драфтов).

1. `itinvent.database.current`
2. `itinvent.equipment.search` 3. `itinvent.equipment.search_universal`
4. `itinvent.equipment.search_multi_db` 5. `itinvent.equipment.get_card`
6. `itinvent.equipment.list_by_branch` 7. `itinvent.equipment.export`
8. `itinvent.equipment.history` 9. `itinvent.equipment.acts`
10. `itinvent.equipment.models_search`
11. `itinvent.consumables.search`
12–17. `itinvent.directory.{branches,types,locations,statuses,vendors,departments}`
18. `itinvent.analytics.summary` 19. `itinvent.entity.resolve`
20. `itinvent.acts.pending` (живёт в `tools/it_reports.py`; читает reminder store
appdb/PostgreSQL, а не SQL Server ITINVENT — это правильно по дизайну: акты,
созданные порталом, хранятся именно там)
21–29. Драфты: `transfer`, `consumable_consume`, `consumable_qty`,
`status_change`, `location_change` (`tools/itinvent.py`); `cartridge_replacement`,
`battery_replacement`, `component_replacement`, `pc_cleaning`
(`tools/itinvent_works.py`).

## Исправленные дефекты

### D1 (критический, подтверждён и исправлен): status/location драфты не подтверждались

**Доказательства до исправления:** `draft.status.valid` создавал карточку с
`action_type="itinvent.action.status_change_draft"` (id инструмента вместо типа
действия), без preview, без `conversation_id`/`status` в ответе; диспетчер
`confirm_action` не имел ветки → «Unsupported action_type» при подтверждении.
Хуже того: драфт создавался для **несуществующего статуса** (`bad-status ok=True`),
**несуществующего оборудования** (`bad-inv ok=True`) и **вообще без цели**
(`location.no-target ok=True`) — пользователь подтверждал бы пустую/битую операцию.

**Исправление:**
- `backend/database/queries.py` — новый writer
  `transfer_equipment_status_by_inv_with_history`: полное зеркало
  `transfer_equipment_location_by_inv_with_history` (UPDLOCK/HOLDLOCK,
  operation_id idempotent replay по неизменяемому ITEMS.ID, строка CI_HISTORY с
  STATUS_NO_OLD/NEW, затем UPDATE ITEMS). До этого в репозитории не было ни одного
  пути смены статуса с записью истории, хотя в проде 3371 из 8515 строк CI_HISTORY —
  именно смены статуса (их писал сам IT-invent клиент).
- `backend/services/equipment_transfer_execution_service.py` — новый
  `execute_equipment_status_change` через общий `run_transfer_command`
  (per-item контракт, retry_inv_nos, инвалидация кэша), зеркало location-transfer.
- `backend/ai_chat/action_cards.py`:
  - константы `ACTION_STATUS_CHANGE="itinvent.status_change"`,
    `ACTION_LOCATION_CHANGE="itinvent.location_change"` + поддержка legacy-типов
    (`itinvent.action.*_draft`) для уже созданных в проде карточек — они остаются
    подтверждаемыми;
  - `build_status_change_draft`/`build_location_change_draft` с полной валидацией
    на этапе драфта: оборудование существует, статус/филиал/локация резолвятся
    строго (по номеру или точному имени, неоднозначность отклоняется),
    `is_location_in_branch` проверяется;
  - preview в том же контуре, что у transfer (title/summary/effects/items/target);
  - исполнители `_execute_status_change`/`_execute_location_change` (маппинг
    new_branch_no→branch_no для service-контракта), `success=false` при частичном
    или полном failure — карточка честно уходит в failed с per-item сообщениями;
  - ветки диспетчера + расширение database_id-gate.
- `backend/ai_chat/tools/itinvent.py`: оба драфт-инструмента переписаны на
  builders (как transfer), удалён ручной INSERT в AppAiPendingAction.

**Верификация после исправления:** валидные драфты создают полноценные карточки
(status pending, preview с резолвнутыми «Сломан»/status_no=3, «Герцена 55/Склад»);
невалидные статус/оборудование/цель отклоняются на этапе драфта (0–1 мс, до записи).
`confirm_action` с мокнутыми исполнителями: новые и **legacy** action_type доходят
до исполнителей, карточка → confirmed, результат записывается. Против прода
исполнение не выполнялось (production safety); SQL-писатель проверен компиляцией
и построчным зеркалированием боевого location-writer'а.

### D5-equipment (подтверждён и исправлен): schema/runtime mismatch у consumable-драфтов

`item_id` и `inv_no` оба optional → вызов без идентификатора проходил валидацию и
падал вводящим в заблуждение «Consumable item was not found». Добавлен
`model_validator` (как в WorksDraftArgs) + описания полей. После исправления —
ошибка валидации на 0 мс до исполнения. Works-драфты уже имели валидатор
(проверено: `no-id` кейсы отклоняются корректно); в `location_change_draft`
добавлен валидатор «нужны и ветка, и локация» + описания инструментов про точные
имена и directory-инструменты.

### Новый дефект EQ-1 (критический, исправлен): consumable-драфт по inv_no не работал никогда

`draft.consumeqty.valid-inv` с существующим `inv_no="157526"` → «Consumable item
was not found». Причина: INV_NO в SQL Server — FLOAT, lookup возвращает
`157526.0`, а `_resolve_consumable_item` сравнивал строки. Исправлено
нормализацией в `action_cards._normalize_inventory_number_text`; после —
ok=True. Класс ошибки затрагивал оба consumable-драфта.

### Новый дефект EQ-2 (исправлен): инвентарные номера «100047.0» в выдаче

Во всех equipment/consumable-выдачах inv_no всплывал как float-строка — модель
копировала бы «100047.0» в downstream-вызовы. Нормализация в
`_normalize_equipment_item`/`_normalize_consumable_item` (`itinvent.py`):
целочисленные float'ы → канонический текст. Нечисловые инвентарные номера
(возможны в других БД) не тронуты.

### Новый дефект EQ-3 (критический, исправлен): `directory.locations` возвращал 120 пустых объектов

Все элементы были `{location_no: null, name: null}`: lookup-ключи нормализатора
не включали реальные колонки `loc_no`/`loc_name`. Та же причина обнуляла
`entity.resolve` для location. Кандидаты ключей расширены в обоих местах; после —
`location_no="139", name="Склад IT Велижанский тр."` резолвится.

### Новый дефект EQ-4 (исправлен): shape `equipment.history`/`equipment.acts`

`items` был **dict** `{item_id, history:[]}`, а count/total считались по ключам
словаря (для несуществующего inv возвращалось count=2!). Теперь `items` — список
событий, `item_id` вынесен отдельно, метаданные честные (negative → count=0).

### Новый дефект EQ-5 (исправлен): `analytics.summary group_by=vendor` — все 2242 строки «Unspecified»

Плоские строки используют ключ `manufacturer`, которого не было среди кандидатов.
После исправления — 56 групп вендоров (Philips 341, HP 200, …).

## Подтверждённо корректное (выборка из 129 кейсов)

- **RBAC**: viewer без database.read/write получает PermissionError на чтении и
  драфтах; `search_multi_db` admin-only; отключённый/неизвестный инструмент —
  корректные ошибки; override `database_id` в single-режиме отклоняется даже для
  admin-контекста без multi_db конфигурации.
- **Валидация**: пустой/длинный query, limit вне границ, неправильные типы —
  ошибки схемы до исполнения. SQL-injection строки безобидны (параметризованные
  запросы, 0 строк).
- **transfer/consume/works драфты**: preview, отклонение ambiguous employee,
  qty=0/overdraft, несуществующего оборудования — всё корректно уже было.
- **Поиск**: inv/serial/префиксы/кириллица; универсальный compound-поиск
  «монитор Первомайская 21» → 91 корректная позиция с query_hints и
  expanded_search_terms; пагинация count vs total корректна.
- **export**: csv/xlsx артефакты, ошибки при пустой выдаче и отключённых
  артефактах корректны.
- Латентность чтений 0–220 мс.

## Известные ограничения (не исправлялись — зафиксированы)

1. **Морфология русского в compound-поиске**: «мониторы на Первомайской 21»
   (склонение) → 0 результатов; «монитор Первомайская 21» работает. Место:
   `_extract_universal_query_hints`/token-match в `itinvent.py`. Нужен
   стемминг/префиксное сопоставление токенов — осознанное изменение поисковой
   семантики, выходит за minimal diff.
2. **`directory.locations branch_no` — no-op для ITINVENT**: в таблице LOCATIONS
   нет колонки филиала, фильтр молча игнорируется (120 строк при любом branch_no).
   В описании инструмента сказано «optionally filtered by branch» — для основной
   БД это вводит в заблуждение; поведение fallback корректное, но стоит
   документировать в описании инструмента или скрывать параметр для таких БД.
3. **Полнота consumables**: lookup ограничен 1000 строками и SQL-фильтрация по
   query отсутствует — фильтрация в Python поверх первой тысячи. В проде
   расходников сейчас меньше тысячи, но порог скрытой неполноты существует и в
   `consumables.search`, и в резолвере драфтов.
4. **`acts.pending`** читает reminder-store appdb/PostgreSQL, а не SQL Server —
   по дизайну, но модель может ожидать иное; в harness-окружении store пуст.
5. `transfer`-executor при частичном failure помечает карточку confirmed
   (нет ключа success) — существующая семантика; для новых status/location
   исполнителей выбрана строгая семантика (success=false при любом failure),
   расхождение осознанное, см. код.

## Верификационные прогоны

- Базовая матрица 129 кейсов: `C:/Temp/auditfix/eq_results_baseline.json`.
- Post-fix матрица 50 кейсов: все ожидаемые переходы подтверждены
  (consumeqty.valid-inv ok, status/location валидация, locations/resolve/history/
  vendor формы).
- confirm_action dispatch (sqlite + моки исполнителей): новые и legacy типы
  доходят до исполнителей, payload-маппинг корректен.
- `pytest tests/test_ai_stage2_tools.py test_ai_stage3_tools.py
  test_ai_new_tools.py test_ai_tool_permissions.py test_ai_equipment_export.py`:
  **84/85 passed**. Единственное падение —
  `test_people_search_requires_query_or_department` — в домене EMPLOYEES:
  параллельный агент добавил model_validator в `PeopleSearchArgs`, а тест
  конструирует невалидные args напрямую. Не относится к этому домену; тест должен
  обновить владелец employees-исправления.
- Transfer/location regression suites:
  `pytest tests/test_transfer_integrity.py tests/test_equipment_locations_api.py
  tests/test_bot_transfer_durability.py tests/test_bot_transfer_operation_idempotency.py`
  — **56/56 passed** (включая существующие идемпотентность/durability контракты,
  на которых построен новый writer статуса).
- Новые регрессионные тесты `tests/test_ai_itinvent_status_location_drafts.py`
  (11/11 passed): резолюция точных имён статуса/филиала/локации, отклонение
  неоднозначных/несуществующих целей, принадлежность локации филиалу,
  нормализация float-инвентарных номеров расходников, payload-контракт
  исполнителей, маршрутизация новых и legacy action types.

## Остаточные риски

1. SQL-писатель статуса не выполнялся против прода; первая боевая смена статуса
   через карточку должна быть проверена на одной позиции с контролем CI_HISTORY.
2. Старые pending-карточки legacy-типа, созданные **без** резолвнутых
   new_status_no/branch_no/location_no в payload, при подтверждении упадут в
   исполнителе с понятной ошибкой (failed, не confirmed) — это безопасный исход,
   но такие карточки стоит считать битыми; в новых драфтах резолюция обязательна.
3. Параллельные агенты правят этот же worktree (employees/computers домены) —
   финальный прогон тестов должен делать оркестратор после слияния всех правок.
