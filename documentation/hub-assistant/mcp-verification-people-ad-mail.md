# Проверка MCP-инструментов HUB Assistant: сотрудники, AD и почта

Дата проверки: 2026-12-09. Проверялись 21 зарегистрированный инструмент через `ai_tool_registry.execute(...)` без LLM. Live-проверки выполнялись только read-only; карточки подтверждения создавались только в изолированном fixture-harness с monkeypatch, production pending-action/AD-write/Exchange-send не использовались. Персональные данные и содержимое писем в отчёт и JSON-артефакты не выгружались — фиксировались статусы, ключи, счётчики и latency.

Harness и evidence: `C:/Temp/auditfix/people_ad_mail/` (`verify_tools.py`, `static_before.json`, `rbac_before.json`, `rbac_after.json`, `live_before.json`, `live_after.json`, `ad_live_before.json`).

## Исправленные дефекты

1. **D2 — утечка composite-секций в `itinvent.user.full_context`**. До исправления fixture с правами только `database.read` возвращал и AD-секцию, и active sessions/inventory enrichment. Теперь секции проверяются тем же `user_can_use_tool` semantics, что и центральный RBAC: `ad.users.read` для AD и `computers.read` для inventory/session enrichment. В результат добавлен truthful `section_access`; без `ad.users.read` LDAP не вызывается, без `computers.read` inventory/session lookup не выполняется. Код: `WEB-itinvent/backend/ai_chat/tools/itinvent.py:2457-2466`, `2484-2485`, `2546`, `2600`, `2684-2696`.
2. **Ошибочная идентификация сотрудника по fuzzy LIKE**. `strict=False` был substring-поиском с `TOP 1`, поэтому одинаковые фамилии/части ФИО могли молча подставить чужого сотрудника; live-запрос по логину `kozlovskii_me` вообще не находился. Теперь exact identity отдельно резолвится по unique `OWNER_LOGIN`, email или unique email local-part, exact display name — strict, fuzzy список автоматически используется только при одном кандидате, несколько кандидатов возвращаются как `status=ambiguous`. Код: `itinvent.py:2207-2279`, `2354-2408`; owner row теперь реально содержит `OWNER_EMAIL`/`OWNER_LOGIN` (`WEB-itinvent/backend/database/equipment_reference_reads.py:74-85`).
3. **D4 — пересечение `itinvent.employee.search` и `itinvent.user.by_name`**. Оба инструмента не удалялись ради compatibility, но контракт разведён: `employee.search` — canonical paginated candidate search для `employee.list_equipment`; `user.by_name` — legacy exact identity resolver. Код/описания: `itinvent.py:1107-1115`, `2291-2301`.
4. **D5 — schema/runtime mismatch в `directory.people.search`**. Пустой запрос раньше проходил schema validation и завершался runtime `ok=false`; теперь отклоняется центральной validation как malformed args (`query` или `department` обязателен). Код: `WEB-itinvent/backend/ai_chat/tools/directory.py:78-90`.
5. **D9 — response-policy текст в описании AD password tool**. Удалена инструкция, диктующая формулировку ответа ассистента; оставлено нейтральное описание structured candidates/choice buttons. Код: `WEB-itinvent/backend/ai_chat/tools/ad.py:73-85`.

## Проверка по инструментам

| tool_id | verdict | evidence / остаточное |
|---|---|---|
| `itinvent.employee.search` | pass после описания | live ok, 5 из 7 по тестовому запросу, pagination keys корректны. `%`/`_` остаются SQL LIKE wildcards внутри пользовательского ввода; параметризация защищает от injection, но escaping wildcard semantics не изменён, т.к. это может быть intentional substring search. |
| `itinvent.employee.list_equipment` | pass частично data-dependent | live ok и корректная форма; для первого найденного owner оборудования не было (`count=0`), это не ошибка инструмента. `compare_1c` ветка live не вызывалась. |
| `itinvent.user.by_name` | fixed/pass | до fix по логину было `count=0`; после fix `exact_match` найден, `match_type=login`, `ambiguous=false`. |
| `itinvent.user.full_context` | fixed/pass | до fix запрос по логину завершался not found, а RBAC fixture показывал утечку AD/sessions при одном `database.read`. После fix live по логину ok, employee найден, 54 equipment rows; у реального пользователя есть `computers.read`, но нет `ad.users.read`: sessions включены, AD отсутствует и LDAP не должен вызываться. Fixture matrix 4/4 корректна. |
| `directory.people.search` | fixed/pass | live ok, возвращает только safe work-directory fields; empty args теперь validation error. |
| `directory.department.get` | pass | live ok, вернул department path/head keys; required query validation работает. |
| `itinvent.audit.dismissed_with_equipment` | pass | live ok, aggregate/composite shape; central exact permission требует `database.read` + `address.book.dismissed.read`. Дни/лимит clamp/validation работают. |
| `ad.user.password_status` | pass | synthetic admin через registry live ok (~2.1s); реальному viewer без `ad_users.read` центральный deny — корректно. D9 description fixed. |
| `ad.users.expiring_soon` | pass | live ok (~3.0s), structured bulk expiry list; реальному viewer deny — корректно. |
| `ad.mailbox.password_status` | pass | live ok (~2.0s); mailbox-specific ambiguity/not-found contract подтверждён unit/live shape. |
| `ad.mailboxes.expiring_soon` | pass | live ok (~2.2s). |
| `ad.user.lockout_status` | pass | live ok (~2.2s), возвращает lockout metadata/GUID без секретов. |
| `ad.action.unlock_draft` | pass fixture-only | viewer без `ad.users.manage` получил deny; admin fixture через monkeypatched `create_pending_action` вернул ok. Настоящая разблокировка не выполнялась. |
| `ad.user.groups` | pass | live ok (~2.0s), groups count/list shape. |
| `ad.user.logon_history` | pass | live ok (~2.0s), `last_logon`, count и password-change metadata shape. |
| `office.mail.search` | pass | live ok (~0.16s), одна запись из 915, pagination/has_more/truncated корректны; malformed limit отклоняется validation. |
| `office.mail.get_message` | pass | live ok (~0.1s) по id из search; body text доступен как заявлено, `body_html` не утёк как HTML string, есть только `body_html_present`/bytes marker; compose quote HTML не обнаружен. |
| `office.mail.contacts.resolve` | pass | live ok (~0.4s), источник `exchange_gal`; local fallback не потребовался. q shorter than 2 отклоняется validation. |
| `office.action.mail_send_draft` | pass fixture-only | positive fixture ok; recipient name без email отклоняется до pending action. Production pending actions не создавались. |
| `office.action.mail_reply_draft` | pass fixture-only | positive fixture ok с mocked original message/card builder; production pending actions не создавались. |
| `office.mailbox.quota_report` | pass | live ok (~0.08s), snapshot/filter/truncation shape корректны. |

## Прогнанные проверки

- `pytest -q tests/test_user_full_context_unit.py` — **7 passed** (включая новую permission matrix).
- `pytest -q tests/test_user_full_context_ad_props.py tests/test_user_full_context_agent_enrichment_props.py` — в составе прогона 9 tests, все passed.
- `pytest -q tests/test_user_full_context_agent_status_props.py tests/test_user_full_context_degradation_props.py tests/test_user_full_context_employee_props.py tests/test_user_full_context_equipment_props.py tests/test_user_full_context_validation_props.py` — **12 passed**.
- `pytest -q tests/test_ad_tools_unit.py tests/test_ad_service_new_functions.py tests/test_ad_password_status.py tests/test_ai_tool_permissions.py tests/test_equipment_reference_read_helpers.py` — **86 passed**.
- `python -m compileall` для изменённых backend/test files — успешно.
- Deterministic live harness — 21/21 инструмент зарегистрирован; read tools прошли в допустимых permission contexts, draft/action tools проверены fixture-only.

## Не проверено / риски

- Не выполнялись реальные unlock/send/reply и создание production pending-action — осознанно, из-за production safety. Dispatcher card execution проверялся только по коду/существующим unit tests, не end-to-end подтверждением.
- `compare_1c=True` в `employee.list_equipment` live не вызывался; нужен отдельный безопасный контур/права интеграции.
- Live latency AD около 2–3 секунд на запрос из-за LDAP; это наблюдение, не regression benchmark.
- `OWNER_LOGIN` теперь выбирается в owner query. Если в какой-либо legacy БД этого столбца нет, запрос будет ошибкой; в текущей production-схеме столбец используется AD sync и live-check прошёл.
- В live-выводе PowerShell русские ошибки местами отображались mojibake из-за кодировки консоли; в JSON/строках это encoding display issue терминала, не дефект tool contract.
