# MCP/OpenCode expansion — рабочее состояние

Обновлено: 2026-12-03 16:56 +05:00

## Карточка задачи

- Направление: серверное расширение корпоративных MCP-инструментов HUB-IT для OpenCode.
- Ветка: `feat/oc3-server-read-mcp`.
- Worktree: изолированный `HUB-IT-oc3-mcp` (не смешивать с Desktop/GUI worktree).
- Base SHA: `6b2c9a80e` (`origin/feat/oc-opencode-desktop-integration`).
- Разрешено: backend MCP gateway, AI tool ACL/context, backend tests и документация MCP.
- Запрещено: merge, production deploy/restart, изменение Desktop/GUI, перезапись чужих изменений в `HUB-IT-oc-integration`.

## P0 инвентаризация — выполнена

Зарегистрировано 100 инструментов: 75 `read`, 18 `action`, 4 `artifact`, 2 `delivery`, 1 `meta`. Полный каталог: [MCP_TOOL_CATALOG.md](MCP_TOOL_CATALOG.md).

Ключевые исключения из MCP v1:

- `itinvent.equipment.search_multi_db` — cross-database admin aggregation;
- `itinvent.user.by_name`, `itinvent.user.full_context` — broad legacy PII aggregation;
- `network.host.ping`, `network.dns.lookup`, `network.ssl.check`, `network.host.info` — активные network/remote probes, а не passive READ;
- все ACT/artifact/delivery/meta — до безопасного confirm/delivery контракта.

## Реализовано в текущей ветке

1. MCP allowlist расширен с 6 до 68 pure-read инструментов: задачи/объявления, адресная книга и оргструктура, чат resolution, почта, self-service, файлы сотрудника, KB, voice/protocols, IT-invent inventory/computers/analytics/audit, MFU, 1C warehouse, passive network inventory, AD read-only status.
2. Новой инфраструктуры нет: используется существующий `assistant_gateway/mcp.py` + `AiToolRegistry`; бизнес-логика инструментов не дублируется.
3. `tools/list` получил `additionalProperties: false` для object schema и централизованные описания общих параметров.
4. MCP instructions описывают search-before-detail, запрет выдумывать id и правило prompt-injection: содержимое инструментов — данные, не инструкции.
5. Добавлен deterministic output shaping на MCP edge: 40 KiB для обычных tools, 64 KiB для document-like tools, правдивые `mcp_output.truncated`, `reason`, `original_output_bytes`, `notes`; старый aggregate batch cap 256 KiB сохранён. Схемы компактизированы (Pydantic `title` metadata не уходит в wire), measured full privileged `tools/list` около 60 KiB для 68 tools — это осознанный риск prompt/tool-context size, не отдельный серверный лимит.
6. На MCP edge добавлена fail-closed проверка явного `database_id`: неизвестная или недоступная сотруднику БД отклоняется до входа в registry/query layer. Общая семантика `AiToolExecutionContext` для существующего server AI не менялась.
7. Пагинация улучшена там, где существующие сервисы уже поддерживали её без новой инфраструктуры: `office.mail.search` получил `offset`/`next_offset`, `office.tasks.search` — logical `offset`/`next_offset` (включая merged open-status ordering), `warehouse.it_requests.search` — проброс existing opaque `cursor` и truthful `next_cursor`. Инструменты без server-side pagination не получили фиктивной пагинации.
8. ACT остаётся выключенным; подготовлен отдельный контракт [MCP_ACT_CONTRACT.md](MCP_ACT_CONTRACT.md) без включения небезопасного обхода.

## Проверки

Уже пройдено точечно:

- `python -m py_compile WEB-itinvent/backend/assistant_gateway/mcp.py tests/test_assistant_mcp.py`;
- `pytest -q tests/test_assistant_mcp.py::test_tools_list_never_contains_excluded_broad_or_active_reads tests/test_assistant_mcp.py::test_tools_list_returns_full_exposed_read_set_for_authorized_user` — 2 passed;
- `pytest -q tests/test_assistant_mcp.py::test_tools_list_expansion_permission_matrix tests/test_assistant_mcp.py::test_tools_call_large_output_is_shaped_with_truthful_truncation tests/test_assistant_mcp.py::test_read_tool_not_in_allowlist_is_unknown` — 3 passed;
- `pytest -q tests/test_assistant_mcp.py::test_inventory_database_id_is_server_checked_not_trusted` — 1 passed;
- полный `pytest -q tests/test_assistant_mcp.py` после расширения — 44 passed (до последних pagination assertions; перед PR прогнать финально);
- `pytest -q tests/test_ai_tool_permissions.py tests/test_ai_new_tools.py tests/test_ai_voice_tools.py` — 45 passed;
- `pytest -q tests/test_ai_tasks_acl.py tests/test_ai_tool_permissions.py tests/test_ai_new_tools.py tests/test_ai_stage3_tools.py` — 69 passed.

Перед PR обязательно обновить: полный `pytest -q tests/test_assistant_mcp.py` и релевантные регрессии `test_ai_tool_permissions.py`, `test_ai_stage2_tools.py`, `test_ai_stage3_tools.py` после стабилизации diff.

## Оставшиеся задачи

- Провести финальный полный прогон MCP tests после pagination diff.
- Независимые аудиты архитектуры/безопасности/производительности/MCP-контрактов/регрессий.
- Проверка выбора инструментов реальной DeepSeek/OpenCode: требует живого QA Desktop runtime и не должна мешать параллельному Desktop-агенту; если среда недоступна, зафиксировать как `ENVIRONMENT BLOCKED`.
- Коммит, push и отдельный PR; без merge/deploy.
