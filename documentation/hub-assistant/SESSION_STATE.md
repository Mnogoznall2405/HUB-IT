
## Состояние на 2026-11-30 (после pivot)

**Этап A: ПРОЙДЕН по сценарию 1.** Stock OpenCode v2.4.2 + deepseek/deepseek-v4.1-flash через assistant gateway: 10/10 сообщений finish=stop, стриминг, cancel, idempotent retry, ноль дублей (evidence: C:\Project\opencode-artifacts\stage-a\exp3). Коммиты: c4230268 (B-09), 0d7b402e (B-11).

**Архитектура: выбрана V3 минимальная mediation (D-16 ACCEPTED).** Матрица: research/architecture-comparison.md в ветке research/opencode-minimal-integration (worktree HUB-IT-oc-minimal, запушена). Ревизия компонентов: research/component-revision.md (16k -> 7-9.4k LOC).

**T-07 v1 ПРИНЯТ (a1642cea).** Следующее: scenario 3 live (opencode.json с remote MCP hub + grant header) и Excel для сценариев 2/4 (порт OC4 Hub.AgentTools).

**Стоимость экспериментов накопленно:** ~$0.38 (stage-a $0.264 + exp3 $0.115), прозрачно зафиксирована в отчётах.

**Следующие шаги (этап B):** 1) приёмка MCP-адаптера; 2) opencode.json с remote MCP hub + проверка scenario 3 live; 3) Excel: портировать OC4 Hub.AgentTools из worktree HUB-IT-oc4-docmcp как локальный MCP для сценариев 2/4; 4) миграция V3 по плану из architecture-comparison.md (config-генерация на сервере, единый policy/projection слой, удаление патчей 0004/0006/0007/0008/0009/0010).


## Провайдер (уточнение 2026-11-30)
**OpenCode Go (изменено 2026-11-30 по ключу владельца).** Ключ oc_sk_... проверен live: deepseek-v4.1-flash в каталоге (id БЕЗ префикса deepseek/), completion ok, требуется заголовок x-opencode-session (shared/llm/client.py уже инъецирует, session_id=grant.jti). Биллинг: allowance-подписка, cost=0 в ответе (list_cost ~1.3e-5 за probe) — на порядки дешевле RouterAI. Ключ сохранён в C:\Project\Image_scan\.env как OPENCODE_GO_API_KEY, вне репозитория. Wiring gateway: base URL https://opencode.ai/zen/go/v1 + ключ + модель deepseek-v4.1-flash — конфигурация, код не нужен (проверить при интеграции). RouterAI остаётся резервом.

## Агенты в работе (2026-11-30)
- 64944d8a V3-миграция (config от сервера, единый validator, удаление патчей, real-модель через Desktop broker)
- 82363a22 MCP: ЗАВЕРШЁН. Scenario-3 PASS live: stock OpenCode сам сделал tools/list+tools/call, обе просроченные задачи в ответе, чужие не утекли. Оговорки: вызов шёл через Code Mode wrapper (нужен rerun с codemode:false для прямого tool call); cost `- 82363a22 MCP: scenario-3 live + план расширения инструментов.15 (первый tool-selection `- 82363a22 MCP: scenario-3 live + план расширения инструментов.12). План расширения: MCP_EXPANSION_PLAN.md
- 4462df98 Документы: ЗАВЕРШЁН. Scenario-2 PASS: OC4 Hub.AgentTools как local stdio MCP без изменений (58/58 tests); tool chain extract_tables/read_document/create_xlsx/validate_artifact — БЕЗ shell/write; input 10 rows -> output 7 rows, дубликаты удалены, файл валиден. OC4 покрывает docx/xlsx read+create; gaps: PDF input fail-closed, нет edit-in-place (by design), нет CSV. RAM пик 125 МБ, 20с end-to-end. Отчёт: opencode-artifacts/stage-b/docs/OC4_SCENARIO2_REPORT.md. NB: RouterAI usage.cost в РУБЛЯХ — пересчитать прошлые оценки стоимости
- 7805966a GUI v3: ЗАВЕРШЁН. e7edd805 в research-ветке (запушен): 5 патчей вместо 10 (-50%), новый employee-lockdown патч (10.7КБ) скрывает palette/slash команды моделей/провайдеров, shell mode, settings pages+search, 7 built-in плагинов (debug/terminal/review/pairing/updater/ssh/wsl) за флагом __HUB_ASSISTANT_EMPLOYEE__. Статическая валидация (git apply --check) passed; runtime QA + сборка — открыты. Вывод: stock config недостаточен для compile-time GUI — нужен 1 маленький патч, enforcement остаётся broker-side

## Интеграционный чек-лист (директива 2026-11-30, после завершения V3-миграции 64944d8a)

Объединить 4 направления в интеграционной ветке. Обязательно:
1. Исключить передачу auth_token через URL и произвольный выбор hubServer в production.
2. Проверить прямые маршруты скрытых настроек, включая plugins (direct URL bypass).
3. Capabilities модели привести в соответствие с DeepSeek V4.1 Flash (reasoning, no vision? проверить по факту).
4. Полная сборка GUI + Desktop.
5. Проверка интерфейса через WebView2 + скриншоты.
6. Совместная проверка: OpenCode Go + корпоративный MCP + локальный документный MCP.
7. Сценарий: просроченные задачи -> Excel-отчёт (объединяет MCP + документы).
8. Независимый аудит безопасности.
9. Диагностическая сборка для согласованного корпоративного ПК (этап D).
10. Перевод upstream на OpenCode Go: base https://opencode.ai/zen/go/v1, модель deepseek-v4.1-flash, ключ OPENCODE_GO_API_KEY из Image_scan/.env сервер-side.
11. Rerun scenario-3 с codemode:false для прямого tool call (чистота приёмки).
12. Пересчёт стоимости: RouterAI usage.cost — рубли.

## Backlog следующего этапа — HUB Assistant Personal (НЕ реализовывать до завершения основной интеграции)

- профиль сотрудника
- специализация по обязанностям
- долговременная память
- регулярные поручения
- напоминания
- проактивные сводки
- персональные Skills

Merge в main / production deploy — запрещены без отдельного разрешения.
- 22753368 OfficeAgent.NET: ЗАВЕРШЕНО, вердикт ADAPT (23845ec0, запушен). Чистый OpenXML без MS Office, но требует .NET 10 (у нас 8; netstandard2.0 core экспериментально собирается). Engine-only внутрь OC4 Hub.AgentTools: не брать upstream MCP как процесс (saveMode=Replace in-place, unauthenticated HTTP, cloud providers SharePoint/GDrive/S3, ingestion limits слабее OC4). Брать Core/Word/+Excel/+PowerPoint как библиотеки, input через OC4 budget validator, запись только output/
- 64944d8a V3-миграция: ЗАВЕРШЕНА И ЗАПУШЕНА (0bffa433..7b5a5364). Нетто -1266 LOC: единый OpenCodeApiPolicy вместо двух валидаторов, shim fail-closed, конфиг полностью серверный stock, GUI-патчи 0004/0006/0007/0008/0009/0010 удалены (остались 0001/0002/0003/0005), mock/diagnostics вычищены. 2365/2365 dotnet, 5/5 process, 4/4 real-модель через ПОЛНЫЙ broker-путь в AppContainer. Cost `- 64944d8a V3-миграция — ВСЕ ЕЩЕ в работе; интеграция 4 направлений по чек-листу выше начинается после него.0007. Долг: mock-transport в AiAgent/opencodeFrameBridge (мёртвый путь), проекции /api/provider|model|agent|event, click-through WebView2
- Отложено в новую сессию: независимый аудит MCP-безопасности, обзор GitHub MCP-каталогов по фильтрам, диагностическая сборка этапа D
