# Верификация MCP-инструментов HUB assistant: Inventory/Computers, MFU, Network, Warehouse/1C

Дата проверки: 2026-12-09  
Область: 19 инструментов `itinvent.computers.*` (4), `mfu.*` (4), `network.*` (8), `warehouse.*` (3).  
Дерево изменений: `C:/Temp/wt-intel`. Production использовался только read-only; изменения не коммитились.

## Итог

Все 19 инструментов зарегистрированы в AI tool registry и после исправлений успешно прошли deterministic read-only positive probes: **19/19 без падений и без неcontrolled exceptions**. Проверка RBAC в центральном registry показала deny-by-default для всех 19 инструментов у пользователя без доменных разрешений; у тестового пользователя с нужными разрешениями все 19 доступны.

Исправлены подтверждённые дефекты D3/D5 и дополнительные дефекты корректности:

1. `network.host.ping` больше не ссылается на несуществующие MCP-инструменты.
2. Схемы инструментов с условно обязательными идентификаторами теперь отклоняют пустой ввод до `execute`.
3. Поиск и открытие компьютера по MAC в формате с `:` или `-` снова работают.
4. `mfu.device.status` и `mfu.pages.monthly` по `ip_address` теперь находят реальный monitor key устройства, а не смотрят в несуществующий legacy key.
5. Несуществующий `inv_no` MFU возвращает controlled `ok=False`, а не пустой успешный ответ.
6. Неоднозначный `branch_query` больше не выбирает произвольный филиал.
7. Несуществующий numeric `branch_id` в socket/ports search возвращает `Branch not found`, а не пустой успешный список.
8. Русский вывод Windows ping теперь даёт `resolved_ip`, а не только reachability/loss/time.

Финальные проверки:

- `pytest -q tests/test_network_tools_unit.py tests/test_network_host_ping.py tests/test_ai_computers_tools.py tests/test_ai_mfu_online_counts.py` — **99 passed**.
- `pytest -q tests/test_warehouse_1c_it_requests.py tests/test_warehouse_1c_process_bridge.py tests/test_warehouse_1c_balances_with_hub.py` — **60 passed**.
- Финальный deterministic harness: **19/19 positive probes успешны**, все 7 ранее пустых conditional-input schema probes теперь отклоняются Pydantic до runtime.
- Дополнительный live probe: MAC `XX-XX-...`, `XX:XX:...` и separator-free форма дают один и тот же найденный компьютер.

Harness и redacted artifact лежат вне репозитория: `C:/Temp/auditfix/harness_infra_warehouse.py`, `C:/Temp/auditfix/infra_warehouse_results.json`. В artifact сохраняются формы ответов, count/keys/latency, но не бизнес-строки с персональными данными.

## Метод

Проверка выполнялась без LLM: прямой import backend-кода, построение `AiToolExecutionContext` для `kozlovskii_me`, вызовы через `ai_tool_registry.execute`. Это проверяет тот же центральный путь валидации и RBAC, что и runtime assistant. WOL draft не исполнялся, потому что даже draft создаёт pending-action запись; для него проверены регистрация, schema validation, dispatcher mapping и pure magic-packet builder.

## Per-tool verdicts

| MCP tool | Verdict | Финальное наблюдение |
|---|---|---|
| `itinvent.computers.search` | PASS, fixed | Поиск по пользователю работает; MAC в любом separator-формате нормализуется перед identity-поиском. Latency около 0.44 c. |
| `itinvent.computers.get` | PASS, fixed | Пустой ввод отклоняется schema validation; explicit MAC проходит visibility check и открывает карточку. Latency около 0.75 c. |
| `itinvent.computers.changes` | PASS | Read-only вызов вернул ограниченную страницу изменений и корректные count/total/truncated. Latency около 0.4 c. |
| `itinvent.computers.software_search` | PASS | Поиск ПО возвращает страницу с count/total/truncated и version/publisher/install_date. Latency около 0.3 c. |
| `mfu.devices.list` | PASS | Возвращает devices plus online/offline/unknown counts из persisted monitor state. Latency около 0.2 c. |
| `mfu.device.status` | PASS, fixed | Пустой ввод отклоняется; IP теперь резолвится в inventory monitor key; SNMP/ping runtime присутствует; community не утекает. |
| `mfu.pages.monthly` | PASS, fixed | Пустой ввод отклоняется; lookup по IP использует тот же resolved device key, monthly summary возвращается. |
| `mfu.devices.low_toner` | PASS | Возвращает low-toner devices и supply details; SNMP secret не присутствует. Latency около 18 мc. |
| `network.socket.search` | PASS, fixed | Пустой branch input отклоняется; ambiguous query controlled error; missing numeric branch controlled `Branch not found`; valid branch возвращает sockets. |
| `network.branch.overview` | PASS, fixed | Пустой branch input отклоняется; ambiguous query controlled error; valid branch overview возвращается за несколько миллисекунд. |
| `network.ports.search` | PASS, fixed | Пустой branch input отклоняется; missing numeric branch controlled error; valid branch возвращает ports. |
| `network.host.ping` | PASS, fixed | Localhost positive probe успешен; Russian Windows parsing покрыт regression test; DNS failure возвращается как controlled unreachable data, а не exception. |
| `network.dns.lookup` | PASS | A lookup успешен, возвращает records/ttl/resolved_in_ms. Invalid lowercase `record_type` отклоняется schema. |
| `network.ssl.check` | PASS | HTTPS positive probe успешен: subject/issuer/dates/days_until_expiry. Invalid port отклоняется schema. |
| `network.host.info` | PASS | Read-only WMI probe вернул OS/RAM/CPU/uptime/disks для локального host. Latency около 1.4 c. |
| `network.action.wol_draft` | PASS code-only | Пустой target отклоняется schema validation; magic packet length 102 байта; confirm dispatcher использует `networks.write`. Draft не создавался из-за production read-only ограничения. |
| `warehouse.balances.search` | PASS | Positive probe вернул balances и total/count/truncated. Latency холодного 1C COM bridge около 25–27 c. |
| `warehouse.it_requests.search` | PASS | Active view вернул страницу заявок, total/count/has_more/cursor. Latency около 2.8 c. |
| `warehouse.it_requests.get` | PASS | Detail по `request_ref`, полученному из search, возвращает positions и ограничение 200 позиций не превышается; warm/cached latency около 8 мc. |

## Подтверждённые дефекты и исправления

### 1. D3 — битые межtool-ссылки в `network.host.ping`

До исправления описание советовало несуществующие `itinvent.user.computer` и `itinvent.equipment.online_status`. LLM мог выбрать несуществующий tool и получить `Unknown tool`.

Исправлено в `WEB-itinvent/backend/ai_chat/tools/network.py:377`: теперь описание направляет в зарегистрированные `itinvent.computers.search` с `field='user'`, а при отсутствии результата — в `itinvent.employee.search` и `itinvent.employee.list_equipment`.

### 2. D5 — conditional-required inputs не валидировались до runtime

До исправления пустой `{}` принимался моделью, а ошибка возникала только внутри `execute`, для всех семи случаев:

- `itinvent.computers.get`
- `mfu.device.status`
- `mfu.pages.monthly`
- `network.socket.search`
- `network.branch.overview`
- `network.ports.search`
- `network.action.wol_draft`

Теперь используются Pydantic `model_validator(mode="after")`:

- `computers.py:272`
- `mfu.py:133`, `mfu.py:152`
- `network.py:107`, `network.py:124`, `network.py:145`, `network.py:996`

Финальный harness подтверждает `rejected_by_schema` для всех семи. Это важно для registry boundary: ошибка попадает в controlled `AiToolValidationError` до запуска доменной логики.

Ограничение: JSON Schema по-прежнему не может естественно выразить “хотя бы один из” без root-level `anyOf`; сознательно выбрана совместимая схема optional-полей + явные descriptions + гарантированная validation до runtime. Добавлять root `anyOf` не стали из-за риска несовместимости с function-calling schema разных LLM providers.

### 3. MAC с разделителями не находил компьютер

Подтверждение до исправления: `computers.search` по полному MAC с `-` или `:` возвращал `total=0`, а separator-free MAC возвращал тот же компьютер с `total=1`. Поэтому `itinvent.computers.get` по MAC тоже возвращал «Компьютер не найден» даже для visible device.

Исправлено:

- `_normalize_mac_search_query` — `computers.py:53`
- identity search — `computers.py:292`
- explicit MAC visibility path — `computers.py:363`

После исправления live probe показывает `total=1` для всех трёх форм: hyphen, colon, compact.

### 4. MFU IP lookup не резолвил inventory monitor key

Monitor rows ключуются как `db_id|ITEMS.ID`. До исправления `mfu.device.status` и `mfu.pages.monthly` при вызове по IP использовали сам IP как device key. Для реального принтера это давало `ping=unknown`, `snmp=unknown`, пустые supplies, хотя вызов по `inv_no` показывал online/SNMP ok.

Исправлено в `mfu.py:164` и подключено в `mfu.py:356`, `mfu.py:423`: IP ищется в inventory exact-match, найденная запись резолвится в normalized monitor key; legacy raw-IP fallback сохранён для старых/manual keys.

Финальный harness: вызов по IP вернул `runtime_ping_status=online`, `runtime_snmp_status=ok`, supplies present.

### 5. Несуществующий MFU inv_no возвращал пустой успех

До исправления controlled error probe возвращал `ok=True` с пустым `runtime` и `device_key=None`. Это было неотличимо от реального устройства, которое пока не опрошено monitor'ом.

Исправлено в `_resolve_device_reference` (`mfu.py:164`): если задан только `inv_no`, но inventory record не найден, возвращается controlled `ok=False` с сообщением `MFU/printer was not found in inventory for the supplied inv_no.`

### 6. Ambiguous branch query выбирал произвольный филиал

`_find_branch_id` использовал `LIKE ... LIMIT 1`. Запросы типа части названия улицы/филиала совпадали с несколькими филиалами, а tool молча выбирал первый по физическому порядку. Это риск показать розетки/порты чужого филиала.

Исправлено в `network.py:53-87`:

- выбираются до 4 кандидатов;
- exact match по name/branch_code имеет приоритет;
- один частичный match допустим;
- несколько matches дают controlled ambiguity error с ids и требованием использовать `branch_id` или exact `branch_code`.

Live probe после исправления: `ok=False`, `Branch query is ambiguous ... Use branch_id or an exact branch_code`.

### 7. Missing numeric branch выглядел как пустой, но успешный список

`network.branch.overview` уже возвращал `Branch not found`, но `network.socket.search` и `network.ports.search` для несуществующего numeric id возвращали `ok=True`, `count=0`. Это не позволяло отличить отсутствие данных от неверного филиала.

Исправлено `_branch_exists` в `network.py:159` и проверками в socket/ports search. Финальный error probe: `ok=False`, `Branch not found`, latency около 1 мс.

### 8. Russian Windows ping не заполнял `resolved_ip`

Код извлекал IP только из английской строки `Pinging ... [ip]`. Для русской локали Windows используется другой текст, хотя IP тоже стоит в квадратных скобках.

Исправлено в `network.py:325` fallback-извлечением bracketed IP. Regression assertion добавлен в `tests/test_network_host_ping.py:177`.

## RBAC и безопасность

- Все 19 инструментов зарегистрированы ровно по ожидаемым ids.
- Для пользователя с пустым effective permission set все 19 вызовов остановлены central `PermissionError` до schema/runtime.
- Для `kozlovskii_me` все 19 разрешены его effective permissions.
- `network.action.wol_draft` по permission map требует `networks.write`, остальные network reads — `networks.read`; MFU — `mfu.read`; computers — `computers.read`; warehouse reads — `warehouse_1c.*read` согласно `tool_permissions.py`.
- SNMP community по-прежнему санитизируется: в runtime shape нет `used_community` или другого community field.
- WOL не выполнялся: verify ограничен static/pure checks, чтобы не создавать production pending action.

## Производительность и operational risks

- PostgreSQL inventory LIKE probes занимают примерно 0.3–0.75 c на query. Это приемлемо для одиночных assistant calls, но несколько подряд lookups могут стать заметными; в slow log видны запросы около 0.65–0.70 c. Оптимизация индексов/поиска не входила в минимальный diff.
- `warehouse.balances.search` через cold 1C COM process bridge занимает около **25–27 c**. Это главный пользовательский latency risk; timeout=90 c достаточен, но UX медленный. `warehouse.it_requests.search` после инициализации занимает около 2.8 c.
- В начале аудита наблюдался intermittent запуск 1C bridge: worker мог завершиться с `0x00000001`, после чего последующие probes успешно работали. В финальном harness падения не воспроизвелись, но риск холодного старта COM worker остаётся.
- `network.host.ping` на несуществующем DNS имени занимает около 5 c из-за Windows ping timeout. Для обычных timeout-sensitive сценариев использовать `count=1`; schema уже ограничивает count до 10.
- `network.host.info` полагается на WMI/CIM и занимает около 1.4 c на localhost; remote access зависит от прав/сети.

## Что сознательно не изменялось

- Не добавлялся root-level `anyOf` в JSON Schema conditional identifiers из-за совместимости tool schemas с LLM providers. Runtime boundary теперь гарантированно отклоняет пустой input до execute.
- Не менялась архитектура 1C process bridge и не ускорялся cold start: это отдельная инфраструктурная задача.
- Не создавались и не подтверждались production WOL pending actions.
- Не исправлялась документационная ссылка матрицы на отсутствующий `documentation/hub-assistant/audit/mcp-inventory-2026-12-08.md`; это вне доменного кода инструментов.

## Изменённые файлы

- `WEB-itinvent/backend/ai_chat/tools/computers.py`
- `WEB-itinvent/backend/ai_chat/tools/mfu.py`
- `WEB-itinvent/backend/ai_chat/tools/network.py`
- `tests/test_ai_computers_tools.py`
- `tests/test_ai_mfu_online_counts.py`
- `tests/test_network_tools_unit.py`
- `tests/test_network_host_ping.py`

Коммиты не выполнялись.
