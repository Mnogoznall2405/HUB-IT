# HUB Assistant — Hybrid Desktop execution (HUB Local Agent)

> **OpenCode-first:** [AI_OPENCODE_INTEGRATION_ROADMAP.md](AI_OPENCODE_INTEGRATION_ROADMAP.md) определяет первичный локальный runtime и повторное использование UI. HY0–HY8 сохраняются как security/performance gates; OpenCode pilot с .NET tools — основной путь, legacy server — fallback.


> **Уточнение владельца: Python запрещён.** [AI_DOTNET_LOCAL_AGENT_WORKSPACE.md](AI_DOTNET_LOCAL_AGENT_WORKSPACE.md) имеет приоритет: на рабочих станциях только одобренный .NET/native worker, никакого Python даже в упакованном EXE. PowerShell не инструмент ИИ. HY3 local Docling заменить .NET PDF/OCR/Office bake-off; Python-кандидаты только для разрешённого серверного контура. HY6 включает Microsoft Agent Framework/‌Semantic Kernel. Серверный Python scope требуется подтвердить. Отдельная вкладка «ИИ-агент» — предлагаемое UX решение, переиспользующее существующий backend.


Дата: 29.11.2026. Согласованное направление: проверить гибридную архитектуру, перенеся тяжёлые документные операции на компьютер самого сотрудника. Это дополнение к AI_DOCUMENT_FIRST_OSS_ROADMAP.md (DF0–DF11), имеет приоритет в вопросах размещения исполнения. Не является разрешением на production, платные API, установку обязательных сервисов, ослабление Windows-защиты или обработку реальных данных в прототипах. Движок, sandbox и способ упаковки ещё не выбраны.

## 1. Цель и границы

HUB-IT Desktop становится рабочим пространством со встроенным ИИ; пользователь не устанавливает самостоятельный Hermes и не настраивает Python вручную. Тяжёлые CPU/RAM операции (PDF layout, OCR, таблицы, сравнение, генерация и проверка документов) по возможности выполняет ограниченный локальный worker. Центральный сервер остаётся источником истины для identity, permissions, policy, run/queue state, history, LLM gateway, корпоративных инструментов, подтверждений, сохранённых файлов и аудита. Browser/Android и слабые ПК сохраняют работающий серверный путь.

Различать три ресурса: inference LLM, обработка документов и orchestration. Локальный OCR/Office worker уменьшает только соответствующую серверную нагрузку; не обещать снижение GPU inference или токенов. Сначала измерить реальные узкие места и типовые ПК (OS, CPU, RAM, свободное место, GPU, архитектура, ограничения enterprise deployment), сравнить по профилям. При слабых ПК корректно отказаться от локального пути. Локальные LLM — отдельный поздний эксперимент, не обязательная зависимость и не автоустановка моделей.

## 2. Предлагаемая архитектура

```text
                  HUB-IT Server / FastAPI
        identity / ACL / policy / runs / queue / audit
             shared/llm / agent runtime / Tool Gateway
                        |
       authorized job / bounded result / cancel / lease
                        |
                  HUB-IT Desktop
            UI + trusted desktop broker
                        |
           restricted IPC + per-job capabilities
                        |
            Local Document Worker (sandbox)
          PDF / OCR / tables / DOCX / XLSX
                        |
                per-job workspace only
```

Не давать worker весь пользовательский токен, refresh token, DB/LLM credentials, глобальный MCP-каталог, произвольные пути или сетевой доступ. Desktop broker — минимальный доверенный mediator, а не второй агентный сервер. Серверный gateway проверяет права независимо от клиента. Local worker выполняет строго типизированную чистую операцию с ограниченными входами и возвращает данные/артефакты, не отправляет почту и не изменяет корпоративные объекты. Не использовать ПК сотрудника для задач другого сотрудника, даже при простое. Один runtime на run, один владелец каждого состояния; не создавать отдельную историю и очередь с конфликтующим authoritative state.

Этап 1: orchestration и LLM на сервере, локально только документные tools. Этап 2 (conditional): сравнить перенос agent loop на тот же ПК через отдельный ограниченный runtime + server-mediated LLM/tool calls. Hermes только как reference для идей локального агента; Pydantic AI/Deep Agents/legacy оцениваются по DF3, не тащить весь personal agent bundle. Если удалённая orchestration дешева, оставить её на сервере. Этап 3 (optional): локальная модель через доказанно пригодный runtime, только разрешённые модели/профили и классификация данных. Ни один этап не обязан переходить к следующему без измеренного выигрыша.

## 3. Сначала инвентаризация реального desktop

Проверить репозиторий: фактический стек desktop (Electron/WebView/native/WPF или комбинация), process model, packaging/installer/update, IPC, auth/session lifecycle, HTTPS transport и existing file handling. Не принимать ранее обсуждавшиеся варианты за реализованные. Отдельно проверить Windows 10/11 и реально поддерживаемые организацией версии/архитектуры; исследовать совместимость Python wheels, OCR/native deps, подпись, офлайн-дистрибуцию и обновления без прав администратора. Использовать текущий installer, не добавлять Docker/WSL, системный daemon/service, открытый inbound port или новую обязательную БД. Не запускать тяжёлый Python внутри UI/renderer thread. Кандидат — packaged отдельный процесс, broker на существующем desktop native layer. Если фактический стек не позволяет secure integration, показать blocker и варианты.

Если Electron: verify sandbox/contextIsolation, nodeIntegration=false для renderer, validated IPC sender/origin, узкий preload API; не выдавать универсальный spawn/readFile/execute. Для WebView/WPF — аналогично проверять origin/message schema и native bridge. Не предоставлять внешнему веб-контенту доступ к privileged bridge. Выбор зависит от фактического исходника.

## 4. Threat model и обязательная изоляция

Клиент/локальный компьютер не является доверенным серверным security boundary. Учитывать malicious files, prompt injection, скомпрометированный renderer, недобросовестного сотрудника, подмену результата/lease, shared PC, revoked session, DLL/plugin supply chain, попытку exfiltration. Сервер не должен доверять локальному вычислению как доказательству корректности или безопасности: валидировать схемы, размер, hash/version привязку и права; критические факты/действия требуют отдельной проверки. Локальная изоляция защищает данные и устройство от самого агента, но не гарантирует защиту от администратора/малвари хоста.

Default deny. Разрешить только выбранный файл/корпоративный document handle и явно выделенный workspace; read-only input, отдельный output; canonical paths, защита от NTFS reparse points/symlinks/hardlinks, ADS/UNC, path traversal и TOCTOU, по возможности handle-based I/O. Запретить arbitrary shell/PowerShell/CMD, exec/code interpreter, Python eval, subprocess кроме фиксированных проверенных компонентов, произвольные MCP/Skills/plugins, автозагрузку весов/кода, доступ к профилю, реестру, буферу, устройствам, чужим файлам, credentials и сетевым ресурсам. Запретить elevation, auto-start без решения, remote desktop control. Никаких свободных file paths/URL/commands от LLM. Office macros, external links, active content и ZIP/XML bombs — deny/bounded; parser no network. Локальные файлы только после явного выбора пользователем; корпоративные файлы по серверной ACL, classification/device policy, revision и короткоживущему scoped разрешению. Локальные файлы и извлечённый текст не отправлять на сервер или к модели без разрешённой политики и понятного UX; локальный-only режим не обещать, пока весь путь не проверен.

Windows sandbox spike: AppContainer/lowbox либо доказанно эквивалентная комбинация ограниченных токенов, отдельного ACL workspace и OS-enforced network deny; Job Objects для CPU/RAM/process tree/lifetime, не считать Job Object или отдельный обычный процесс security sandbox. Не менять глобальный firewall и endpoint protection автоматически. Показать реальный deny чтения user profile/credential files, escape из workspace, spawn shell, outbound network, другого пользователя, broker abuse; тестировать на Windows, а не выдавать Linux mock за доказательство. Если выбранные OCR/native dependencies не работают в sandbox, менять packaging/engine или блокировать функцию, не расширять permissions ради удобства. Для OCR GPU отдельно проверить границы доступа и memory budget, default CPU.

Broker/worker IPC: закрытый local named pipe или inherited handles, ACL + peer identity, per-job nonce, versioned schema, bounded payload, no generic method invocation, timeout and process-tree kill. Worker без shared secrets, доверие к подписи/версии worker до запуска; в release подписанные binaries/update manifest, anti-downgrade policy, SBOM, dependency hashes, rollback и kill switch. Логировать только metadata без содержимого документов, токенов и локальных путей. Temp cleanup on success/failure/logout/crash/restart; workspace ACL, TTL, bounded quota, без обещания secure erase на SSD. Проверить crash dumps, persistent caches и telemetry.

## 5. Серверный протокол и жизненный цикл

Сначала изучить существующий authenticated connection и AI run/events, использовать его при пригодности, не создавать второй постоянный канал без необходимости. Если нужен отдельный API, проектные contracts: capability advertisement, claim/lease, heartbeat, result, cancel; клиент инициирует соединение, без inbound listener. Привязка device/session/user/conversation/run/job/tool/version/source hash/policy epoch; expiry, nonce, attempt/fencing token, idempotency key. Доверять только серверному identity; device capabilities заявлены клиентом и не подтверждают авторизацию. Сервер не отправляет задачи чужого пользователя, не принимает stale lease/replay/forged run/result, повторно проверяет ACL/kill switch непосредственно перед предоставлением данных и выдачей/сохранением результата.

Job lifecycle proposed: QUEUED -> LEASED -> RUNNING -> SUCCEEDED/FAILED/CANCELLED/EXPIRED; lease timeout and recovery use existing queue invariants; one active run per conversation retained. Heartbeat bounded, progress/events ordered/deduped. Pure document computation retry допустим с новым attempt ID и fencing; external side effects only through server confirmation/idempotency and unknown-outcome handling, never blindly retry. Source revision changes invalidate stale results. Offline/close/sleep/logout/account switch: cancel/revoke local job, cleanup, no new work; during disconnect worker stops within bounded policy deadline, no upload under old user. Resume only from server-owned state with fresh ACL and permission, not a local untrusted checkpoint. Emergency disable revokes future leases and cancellation propagates; do not promise instantaneous kill while PC offline or undo of completed effects.

## 6. Режимы и политика выбора

| Mode | Policy |
|---|---|
| Server | Current path for web/Android/unsupported desktop, bounded queue; no dependence on desktop online. |
| Hybrid (primary candidate) | Server orchestration, local document tools on same user's registered session/device, explicit availability and data policy. |
| Local orchestration (experiment only) | Restricted local runtime, central LLM and corporate gateway, identical safety and audit; no broad tools. |

No silent fallback to uploading a selected local file or a sensitive document to cloud/server. Only authorized corporate document and permitted destination, user sees where processing happens; ask permission for a materially different data path or fail closed. Fallback only if safe, capacity exists and no duplicate effect, otherwise queue/cancel/error. No unattended cross-device dispatch; no remote wake. Local preference opt-in pilot; centrally controllable per group/user/device, version, capabilities, classification, local-only/server-only restrictions, emergency disable. Default disabled until release approval. Device and process quotas, one local document worker/job initially; tune after benchmark. Avoid overcommit, heavy model resident RAM, idle CPU/GPU usage. Pause/cancel when device cannot meet memory/disk/thermal policies. Provide explicit status: local/server processing, progress, cancel, unsupported/slow device, safe fallback. Do not invent exact hardware thresholds until measurements.

## 7. Local document MVP

1. Open a synthetic PDF from a user-selected file in desktop; broker hands only bounded read handle/copy to isolated worker. Worker extracts text/pages and tables via existing extractor vs Docling candidates (DF4); returns structured data with page/cell/source hash anchors.
2. Repeat with scanned PDF using approved local OCR; skip OCR for usable native text. Test Cyrillic, mixed pages, rotations, invoices, large PDF, malformed/password-protected. No real company data.
3. Server uses current model gateway (mock first) only with permitted extracted data, produces grounded analysis; user sees citations. Generate DOCX/XLSX in worker via existing libraries or chosen OSS, preserve originals; verify deterministic formulas/numbers, reopen/format/render.
4. Save artifact via normal HUB-IT API with current ACL and action policy; no worker direct writes to server storage or database. Same user can open/download; other user cannot. Never trust arbitrary client-produced executable/active content.
5. Next add approved corporate file download/handles, mailbox attachments through existing gateway. Folder selection is explicit bounded scope, no recursive scanning entire profile/disks. Local tool definitions mirror server contracts; document implementation reusable on server, not forked.

## 8. Execution plan (HY series tied to DF)

| ID | Priority / dependency | Deliverable |
|---|---|---|
| HY0 | P0 now, DF0/1 | Inventory desktop stack, server profiles and client classes; threat model, KEEP/ADAPT map, test manifest, ADR; no production modifications. |
| HY1 | P0, HY0 | Windows packaging + isolation spike: minimal broker/worker, deny filesystem/network/shell, IPC abuse tests, resource limits/cancel/cleanup; proof on supported Windows. Failure = BLOCKED for real local execution. |
| HY2 | P0, HY0/1, DF2 | Common typed document tool interface and server/desktop adapter, identity, lease/fencing, ACL parity, deterministic mock harness; no second queue/business logic. |
| HY3 | P0, HY1/2, DF4 | Local Docling/OCR/Office extraction/generation A/B on Windows; choose smallest dependency stack and offline packaging. |
| HY4 | P0, HY2/3, DF5 | Desktop E2E synthetic PDF -> OCR/table -> answer/citations -> DOCX/XLSX -> download; progress/cancel; server-only legacy fallback parity. |
| HY5 | P1, HY4, DF8 | Concurrent distinct users/devices, sleep/logout/reconnect, revoked rights, tampered outputs, worker crash, quota, no cross-user jobs, signed update design, admin policy. |
| HY6 | P1, HY4/5, DF3 | Compare local agent loop Pydantic/Deep Agents vs central/legacy only if orchestration load warrants. No full Hermes bundle by default; measure incremental benefit. |
| HY7 | P2, separate gate | Optional local LLM (llama.cpp/ONNX or existing), approved model license and hardware, data locality, output quality, no automatic model download. |
| HY8 | P0 before release, DF11 | Security review + Windows integration/load/release gate, feature flag default-off, pilot opt-in, rollback and owner decision. |

HY0/1 can begin immediately with independent offline tests while A11 remains blocked. HY1 real Windows evidence may be unavailable in cloud coding session: label BLOCKED, build reproducible Windows harness and document command, continue independent work. Never claim Linux/mocks prove Windows sandbox. Do not merge experimental code into main or change production. Separate thematic draft PRs from verified base, coordinate desktop changes and DF plan. A11 security/quality closure and A14 evidence remain mandatory; no bypass.

## 9. Measurements and decision

Same synthetic documents, same parser/model/config/quality and task mix on current server vs hybrid: PDF 1/20/100+ pages, scans, tables, Office; representative low/medium/high desktop classes and concurrent users. Measure server CPU time/RSS/peak RAM/queue p50/p95/throughput and network bytes, desktop CPU/RSS/disk/battery or thermal where applicable, cold startup/model load, UI responsiveness, errors/cancel/recovery, total latency, output quality/citations, installer size/update time. Distinguish shared LLM load. Sample cold/warm runs, exact SHA, versions, hardware, flags, corpus hash and repetitions, test multi-user security and fair scheduling. Proposed initial performance goal (not established SLA): >=30% reduction in server CPU time for document-heavy matched workload without quality regression and with bounded desktop impact; finalize threshold and PC limits before tests. Compare simpler central worker optimization if hybrid overhead outweighs savings. No fabricated numbers. Hard gate: zero confirmed unauthorized read/write/network/tool invocation, no cross-user leak, no unsigned worker use in release; 100% critical negative tests pass; existing A11/DF quality gate retained. Report NO-GO if isolation cannot be guaranteed or deployment/support costs outweigh savings.

## 10. First instruction to lead agent

Read current DF roadmap and this document, AGENTS.md and actual desktop/backend source. First deliver HY0 architecture inventory plus reproducible HY1 sandbox smoke plan and test harness. In parallel DF0/1, assign separate worktrees to Windows broker/isolation, document pipeline and server contracts; independent security review. Prefer running real Windows tests; use only synthetic data and mocked LLM, no paid calls. Do not blindly implement full local agent/skills, add unrestricted Python or silently expand permissions. After HY1 gate proceed to HY2/HY3, then HY4; if blocker, report it and continue independent work. Maintain STATUS/TASK_REGISTER/DECISIONS/OPEN_SOURCE_REGISTER/EVAL_MATRIX/BENCHMARKS with HY IDs and exact evidence. No automatic merge/deploy. Every phase needs a clear owner, scoped PR, results, limitations, next step and rollback. User approval at feature activation, new external dependencies/services requiring approval, and production changes.
