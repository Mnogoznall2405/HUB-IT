# HUB Assistant — .NET Local Agent + отдельное рабочее пространство

> **Новое решение владельца: OpenCode-first.** [AI_OPENCODE_INTEGRATION_ROADMAP.md](AI_OPENCODE_INTEGRATION_ROADMAP.md) — основная директива по runtime и UI. .NET остаётся для broker/document tools; DN3 самостоятельный .NET agent runtime отложен, сначала OpenCode. Python prohibition и остальные DN gates сохраняются.


Дата: 29.11.2026. Дополнение к AI_DOCUMENT_FIRST_OSS_ROADMAP.md и AI_HYBRID_DESKTOP_EXECUTION_ROADMAP.md. Настоящая директива имеет приоритет в части технологий рабочих станций, размещения agent runtime и UX. DF0–DF11, HY0–HY8 и A11 release closure сохраняются. PR #107 — документационный штаб, не разрешение на production/merge.

## 1. Обязательное ограничение организации

Владелец сообщил: Python запрещён в организации. На рабочих станциях НЕ устанавливать и НЕ запускать Python, CPython, embedded Python, PyInstaller/Nuitka/аналогичные упаковки Python-приложений, Python sidecar, скрипты, WSL/Docker для обхода политики. Не считать упаковку интерпретатора в EXE разрешённой. Не обходить WDAC/AppLocker/антивирус, не изменять ExecutionPolicy и не запрашивать elevation. PowerShell — только опционально для одобренных администратором фиксированных процедур диагностики/установки, если это разрешено политикой; НЕ tool для LLM и НЕ основной runtime. До подтверждения области запрета не добавлять новых Python runtime/deps даже на сервере. Текущий FastAPI/backend и действующие Python-сервисы сохранить без миграции; отдельный вопрос владельцу/ИБ: разрешён ли существующий Python на сервере, какие .NET версии, подписанные EXE/DLL, OCR/model weights и sandbox разрешены. Если запрет распространяется на сервер, отдельное ADR и проект миграции после решения владельца, не переписывать HUB-IT автоматически. Разрешённость .NET не предполагать только из наличия существующего клиента.

## 2. Что именно строим

Готовый agent runtime выбирает из общего каталога типизированных tools и вызывает их, получает результаты, решает следующий шаг. Не пишем заново универсальный agent harness, но сохраняем наши уникальные бизнес-правила. MCP — стандартный фасад к серверным инструментам и при необходимости к локальным; для внутрипроцессных вызовов .NET достаточно прямого typed adapter, не создавать второй каталог и обязательный сетевой hop. Модель не выбирает произвольный адрес, устройство или путь: доверенный dispatcher решает место исполнения по policy, capability, source locality, ACL и доступности. Каталог выдаётся из текущих прав; каждый вызов повторно проверяется. Модель и runtime не являются security boundary.

```text
HUB-IT Desktop: вкладка ИИ-агент
   -> existing authenticated HUB Assistant control plane
   -> runtime (central first; embedded .NET candidate in isolated pilot)
   -> shared typed Tool Gateway
       -> local broker -> sandboxed HubAgent worker (.NET)
          selected file, PDF/OCR/Office/table/calc, artifact
       -> server tools / MCP -> files/mail/KB/inventory/employees
   -> model via server shared/llm gateway
Server owns identity, history, run lease, confirmations, audit and effects.
```

Первый вертикальный срез: существующий серверный runtime + .NET worker. Параллельно оценить полноценный встроенный .NET agent loop (целевой кандидат для Desktop, а не обязательный переход): один run локально выбирает tools, вызывает server LLM gateway, вызывает локальные typed tools через broker и корпоративный gateway через server-mediated authenticated channel. Broker не передаёт worker/runtime bearer/refresh/LLM credentials. Не выдавать sandbox произвольную сеть, generic HTTP, shell или файловый доступ. При локальном runtime model/tool calls брокер маршрутизирует только фиксированные операции к разрешённым endpoint. Сервер выдаёт scoped run/tool lease, проверяет JEV CHAT/READ/ACT ceilings, identity, подтверждения, budget, cancellation, idempotency, revoke и kill switch. Сохраняет авторитетные events/checkpoints/history, не доверяет claims или plan клиентского runtime. Никакого одновременного запуска двух runtime для одного run; retry только pure operations с fencing, no unknown-effect repeat. Если локальный loop не показывает выгоды/надёжности, оставить центральный. Web и Android используют серверный путь. Закрытие desktop/logout/sleep: отмена/пауза по policy, не обещать продолжение без ПК. Не запускать задачи чужих пользователей на ПК сотрудника. Нет silent data egress/fallback.

## 3. Сравнение готового .NET стека (кандидаты, не выбранные зависимости)

| Область | Upstream / что проверять |
| --- | --- |
| Agent runtime | [Microsoft Agent Framework](https://github.com/microsoft/agent-framework) (C# SDK); [Semantic Kernel](https://github.com/microsoft/semantic-kernel) как контрольная альтернатива; текущий HUB runtime baseline. Проверить релизную зрелость, custom model gateway, typed tools, streaming, cancellation, checkpoints, action confirmation, per-run budgets, tool result bounds, no-network worker integration; не использовать оба runtime одновременно. |
| Model abstraction | [Microsoft.Extensions.AI](https://github.com/dotnet/extensions) — при необходимости IChatClient adapter к существующему server gateway; без прямых провайдерских ключей и обхода shared/llm. |
| MCP | [C# SDK](https://github.com/modelcontextprotocol/csharp-sdk); совместимость с серверным tool schema, structured content, auth transport, cancellation, no arbitrary server install/discovery. |
| PDF | [PdfPig](https://github.com/UglyToad/PdfPig) для текста/layout; PDFium через проверенный .NET/native binding для raster, p95 memory, licensing, native dependencies. PDF rendering != extraction; таблицы отдельно. |
| Office | [Open XML SDK](https://github.com/dotnet/Open-XML-SDK), [ClosedXML](https://github.com/ClosedXML/ClosedXML) для XLSX при доказанном выигрыше; [PDFsharp](https://github.com/empira/PDFsharp) для генерации PDF при необходимости; existing ONLYOFFICE для preview/edit. Проверить форматирование, shared strings, merged cells, formulas, dates, styles, revision copies. Не обещать полноценный Word layout renderer или Excel calculation engine от Open XML SDK; запрет макросов и external link execution. |
| OCR / layout / tables | [ONNX Runtime](https://github.com/microsoft/onnxruntime) C# + лицензированные совместимые ONNX weights, Tesseract native/.NET binding как кандидат, Windows OCR API если разрешён и достаточен. Сравнить русские сканы и сложные таблицы с existing extractor/Docling server-side baseline (только если разрешён). Проверить preprocessing, orientation, table structure, source anchors, native DLLs, CPU memory; не обещать прямой эквивалент Docling. |
| Optional local LLM | LLamaSharp/llama.cpp/ONNX Runtime only HY7, separate approval, model distribution/licence/hardware; не скачивать автоматически. |

Проверить pinned versions/tags, target frameworks, поддерживаемые Windows, x64/ARM только если реально поддерживаются, enterprise policies, signed installer, license/SBOM, CVE, telemetry/egress, offline packaging. Не выполнять install scripts из GitHub вслепую. Допускаются одобренные native DLLs, не скрытые Python runtimes. Проверять published artifacts (dependencies, process tree, file manifests, native libraries); доказать чистую установку/запуск на разрешённой Windows без Python/администратора/PowerShell worker. Если политика или среда не допускает библиотеку, BLOCKED и альтернатива, не обходить. Не добавлять отдельный системный daemon без согласования.

## 4. Инструменты и маршрутизация

Названия проектные, сопоставить с существующим реестром и убрать дубликаты. Не создавать tool на каждое мелкое действие без доказанной необходимости. Каталог содержит name/schema, risk/read-write class, allowed modes, scopes, source/destination data policy, availability, execution location (local/server/either), bounded payload, timeout, cancellation, artifact type, idempotency, audit metadata. Tool args не содержат авторитетный user_id или произвольные paths/URLs.

| Tool | Основной исполнитель | Условие |
| --- | --- | --- |
| read_document / read_pages / extract_tables | local .NET (server alternative) | selected local handle / server-authorized doc revision |
| ocr_document | local .NET (server alternative) | bounded pages, OCR confidence, explicit data policy |
| compare_documents / calculate_table | local .NET | deterministic comparison and calculations; no arbitrary code |
| create_docx / create_xlsx / create_pdf | local .NET (server alternative) | output in private workspace, verify/reopen, immutable input |
| edit_document_copy | local .NET | no original overwrite, explicit revision, format warnings |
| search_documents / search_mail / search_inventory / search_knowledge | server | current ACL, filter before LIMIT, no broad service credentials |
| get_file / get_mail_attachment | server -> local scoped stream | short lease, revision/hash, authorized same-user device |
| save_file / draft_mail / send_mail | server | ACT and confirmation where required, attachment binding, verified recipient, fresh ACL/idempotency |

Пример E2E: «Найди накладные в моей почте, сравни с инвентарём, создай Excel расхождений и служебную записку». Runtime calls search_mail -> get_attachment (server) -> OCR/extract_tables (local) -> inventory query (server) -> deterministic compare/create_xlsx/create_docx (local) -> validate and user-visible artifacts -> save via server with action policy. Реальные действия/эффекты только после соответствующего разрешения. Если нет доступа к письму или документу — честный отказ/частичный результат, не обходить ACL. Не посылать локальные файлы/текст в LLM без разрешённой политики и явного уведомления. Даже если runtime находится на ПК, inference централизованной модели остаётся серверным расходом.

## 5. Отдельная вкладка «ИИ-агент» — предлагаемое UX решение

Добавить отдельный основной раздел/route (предлагаемое пользовательское название «ИИ-агент», внутри бренд HUB Assistant). Это рабочее пространство для задач и документов, а не второй независимый AI backend. Существующий обычный чат, встроенный бот и ссылки/история не ломаются; переиспользовать общие conversation/run APIs, state, message rendering, auth, settings, artifact preview, подтверждения. Сначала проверить актуальный UI и navigation conventions, доступность Desktop/Web/Android. Desktop — полноценный hybrid; Web/Android — тот же workspace с server mode и честной доступностью tools. Не обещать функции недоступные на конкретном клиенте. Раздел скрыт/disabled по feature flag и permissions до пилота.

Предлагаемая компоновка desktop: компактная левая панель истории задач/поиска/новой задачи (collapsible); центральная переписка + composer с прикреплением файлов/выбором из «Моих файлов»; справа collapsible contextual panel документов/результатов/источников/шагов. На узком окне и мобильном — адаптивная drawer/sheet вместо трёх колонок. Не перегружать интерфейс. Начать с работающего вертикального среза, а не большой декоративной переделки. Существующий design system, темы, keyboard navigation, focus, zoom 125/150/200%, accessibility, long filenames и Cyrillic. У пользователя два понятных режима: «Чат» (без инструментов) и «Задача агента» (разрешённые tools; сервер отдельно применяет READ/ACT). Не подменять подтверждение переключателем режима. Для выполнения показывать «На этом компьютере» / «На сервере» / «Комбинированно» и почему доступность изменилась; UI не утверждает локальную конфиденциальность, если извлечённый текст уходит в модель. При загрузке явно разделять локальный выбранный файл и корпоративный файл.

Показывать состояние: очередь, подготовка, чтение PDF/страницы, распознавание, сравнение, генерация, проверка, ожидание подтверждения, завершение/частичный результат/ошибка/отмена. Только подтверждённые server events и безопасные краткие сводки tool calls; не показывать скрытые рассуждения, секреты, сырые трассы или чужие данные. Кнопки отмены, безопасного повтора, открытия источников (file revision/page/cell), предпросмотра, скачивания/сохранения и открытия в текущем ONLYOFFICE. Панель approvals с точным действием, адресатом, файлом, scope, последствиями. Без автоматического сохранения/отправки при отсутствии разрешения. Поддержать disconnected/slow/unsupported ПК, отсутствие прав, отмену, logout, stale/partial artifact, safe fallback. UI должен быть usable при отсутствии локального worker; не показывать fake progress.

Admin UI — после MVP: разрешённые tools, режимы, группы/пользователи/устройства, версии, resource limits, classification/egress, emergency kill switch, безопасные агрегированные метрики без содержимого. Не давать администратору автоматически читать приватную историю/файлы всех пользователей.

## 6. Порядок реализации и acceptance (DN track связан с HY/DF)

| ID | Задача и gate |
| --- | --- |
| DN0 / HY0, DF1 | Подтвердить scope Python prohibition / .NET allowlist / desktop architecture. Inventory: existing UI/routes/backend, current tools/ACL, packaging, Windows policies and client hardware. Map KEEP/ADAPT/REPLACE/REMOVE with actual files/tests. No changes to production. |
| DN1 / HY1 | Minimal .NET broker/worker, isolated workspace, resource limits, verified signed deployment approach, restricted IPC; real Windows deny tests (profile/files/network/shell, renderer abuse, cross-user, kill/crash/cleanup). Fail closed if policy/OS isolation unproven. |
| DN2 / DF2, HY2 | Tool contract and server/desktop adapter, read-only MCP pilot, permission-aware tool selection, identity/lease/fencing, explicit locality, cancel/revoke; deterministic tests. |
| DN3 / DF3, HY6 | Minimal .NET runtime bake-off Microsoft Agent Framework vs Semantic Kernel vs current central runtime. Use same LLM (mock first), same tool schema, tasks and policy; check model adapter, round limits, cancel, events, failures, checkpoints, tool authorization. Evaluate central vs local orchestration overhead and packaging; not unconditional replacement. |
| DN4 / DF4, HY3 | .NET PDF/OCR/Office bake-off using same document corpus as DF. Compare layout/table accuracy, CER/WER, field/cell accuracy, provenance, resource use against existing authorized baseline. .NET-only endpoint dependencies, no Python hidden runtime. |
| DN5 / DF5, HY4 | Build working vertical slice (synthetic local PDF + server tool + generated DOCX/XLSX) with existing server runtime and .NET worker; add feature-flagged separate «ИИ-агент» workspace reusing current UI/API. Demonstrate real output, cancellation, approval, ACL denial and safe fallback. Only after DN1 security gate. |
| DN6 / DF6–DF9, HY5 | Expand document editing/comparison, file search, mail/inventory integration, citations, UX improvements, admin policies, multi-user/device regression, install/update, offline/reconnect. |
| DN7 / DF11, HY8 | Independent review, exact SHA Windows integration, performance/quality/security gates, UI screenshots at representative widths/themes, accessibility, deployment approval, rollback. HY7 local models remain separate optional. |

DN0/1/3/4 mock and research can start in parallel with A11 closure; separate worktrees/PRs. If real Windows environment or permission not available, mark proof BLOCKED, prepare repeatable Windows harness and continue non-dependent work; do not claim Linux tests establish Windows isolation. No paid APIs without prior budget. Do not fork/replace the backend or build another AI chat database. Keep #107 documentation-only; code in small thematic draft PRs.

Acceptance:
- Zero confirmed critical unauthorized read/write/network/tool invocation, cross-user leakage, policy bypass or unapproved data egress. 100% critical negative tests pass on real target Windows. Clean approved workstation has no Python dependency. No shell/elevation in agent.
- Existing CHAT/READ/ACT, A11 frozen eval, authorization, history, run/queue and existing clients unchanged except verified fixes; independent holdout thresholds in DF. No loss of safety when switching runtime.
- Real synthetic document workflow succeeds from UI, outputs open in supported readers, citations link to correct page/cell/revision; no unsupported format falsely reported successful. Artifacts remain user scoped; no silent mutations.
- Matched server vs hybrid benchmarks and same LLM/quality; measure server/desktop CPU/RAM, network, startup/package size, responsiveness, latency, throughput, resource contention, rollback. Retain provisional HY goal >=30% server CPU reduction on document-heavy workload (not measured), do not equate to LLM inference savings. Report if benefit insufficient.
- UI screenshot/regression coverage for wide/compact/mobile, themes, 125/150/200% zoom, keyboard, loading/error/partial/cancel/approval/denied/unsupported-worker states. Compare actual existing interface, minimize duplicate components. Naming «ИИ-агент» and layout are proposed product decisions, validate with owner before broad rollout.

## 7. First task to lead agent

Read #107 and all current roadmaps including this one, existing AGENTS.md/CONTEXT.md and actual sources; recheck current SHAs, branches and other PRs. Establish DN0/HY0 baseline and policy questions. Assign independent agents/worktrees if available: .NET agent SDK, Windows worker security/packaging, document libraries, server tool contract and UX. Produce an actionable compatibility matrix with source evidence; prototype and test minimal typed tools using synthetic input. Begin allowed implementation after the relevant gates, not just documentation. If policy unclear, prepare no-install designs/tests and seek specific approval, continue other independent work. Report factual paths, exact SHA, reproduction commands, PASS/FAIL/BLOCKED, CPU/RAM/latency/quality, screenshots, open questions, next step and rollback. Update program registries. No automatic merge/deploy, production data, migrations, new mandatory services/DB, unapproved network or paid LLM. Preserve prior A11 blockers and evidence.
