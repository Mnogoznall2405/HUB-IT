# HUB Assistant — Document-first, open-source-first (новая директива)

> **OpenCode-first:** [AI_OPENCODE_INTEGRATION_ROADMAP.md](AI_OPENCODE_INTEGRATION_ROADMAP.md) имеет приоритет по выбору движка, UI и порядку реализации OC0–OC9. Самостоятельные альтернативные harness-пилоты отложены до доказанного blocker; DF document/security/eval gates сохраняются.


> **Обязательное уточнение технологий рабочих станций:** [AI_DOTNET_LOCAL_AGENT_WORKSPACE.md](AI_DOTNET_LOCAL_AGENT_WORKSPACE.md). Python запрещён на ПК, включая packaged/embedded runtime; не использовать Docling, Pydantic, Deep Agents или Hermes как локальные Python зависимости. Для desktop проверять C#/.NET SDK и документные библиотеки. До подтверждения серверной политики не добавлять новых Python зависимостей. DN0–DN7 уточняют DF/HY, отдельный workspace «ИИ-агент» — предложенный UX. Не менять существующий backend автоматически.


> **Уточнение стратегии 29.11.2026: Hybrid Desktop.** Обязательное дополнение: [AI_HYBRID_DESKTOP_EXECUTION_ROADMAP.md](AI_HYBRID_DESKTOP_EXECUTION_ROADMAP.md). DF0–DF11 сохраняются; HY0–HY8 определяют размещение исполнения и Windows security gates. Сначала центральная оркестрация/LLM + изолированные локальные документные tools; перенос agent loop и локальная LLM только при измеренном выигрыше. Server path остаётся. Не включать локальный worker без доказанной OS isolation и отдельного release approval.


Дата решения: 29.11.2026. Управляющий Draft PR #107. Эта директива заменяет порядок реализации A12–A24 из прежнего roadmap, но НЕ отменяет A11 release closure, безопасность, действующие контракты и уже выполненные исследования. Это план и разрешение на подготовку локальных изолированных прототипов в рамках прежних ограничений, НЕ разрешение на production, merge, платные прогоны, новые обязательные сервисы или передачу данных наружу.

## 1. Цель и принцип

Создаём корпоративного помощника для работы с документами, а не собственный универсальный Hermes. Приоритет: находить доступные документы, понимать PDF/сканы/Word/Excel/PowerPoint, сравнивать версии, извлекать таблицы и реквизиты, отвечать с проверяемыми источниками, создавать и редактировать реальные файлы, сохранять их в «Мои файлы», работать с почтой и вложениями. Обычный диалог остаётся быстрым; инструменты не вызываются без необходимости. Существующие клиенты и возможности не ломать.

Open-source-first: не писать собственный планировщик, memory engine, tool loop, skills, RAG framework или субагентов до сравнения готовых решений. Не ставить библиотеки только ради наличия. При равном качестве предпочитать простое решение с меньшим объёмом кода, зависимостей и эксплуатационной нагрузки. Не собирать несколько конкурирующих agent runtimes в production. Никакого обязательного перехода на Hermes или форка с большим объёмом изменений.

## 2. Архитектурная цель

```text
Web / Desktop / Android
    -> существующие HUB Assistant API / events
    -> HUB control plane (auth, JEV CHAT/READ/ACT, runs, queues,
       confirmations, cancellation, audit, history, budgets)
    -> тонкий AgentRuntime adapter (legacy ИЛИ выбранный OSS SDK)
    -> единый Tool Gateway (typed contracts, policy, ACL, idempotency)
       -> прямые вызовы существующих сервисов в Python
       -> MCP adapter для внешнего/сменного runtime
       -> Document Engine / Retrieval / Mail / My Files / Inventory
    -> существующий PostgreSQL и файловое хранилище
LLM calls -> исключительно существующий shared/llm или доказанно эквивалентный
централизованный контролируемый adapter.
```

HUB владеет авторизацией, данными, историей, очередями, ACL, подтверждением действий и внешними эффектами. Движок владеет только управлением контекстом и последовательностью разрешённых действий. Один логический сервис для многих сотрудников, отдельное состояние каждого пользователя/бота/диалога/run; число процессов определяется измерениями, не количеством аккаунтов. PostgreSQL остаётся, новая БД не нужна по умолчанию. Не создавать MCP сетевой hop для каждого внутреннего вызова, если достаточно прямого адаптера; MCP — совместимый фасад к тому же реестру, не второй набор бизнес-правил. Не давать агенту прямой SQL, доступ к диску сервера, секретам, shell или произвольному HTTP.

Контракт runtime проектировать после инвентаризации, а не абстракцию на все случаи: start/stream/cancel/resume, нормализованные tool requests/results, events, error/unknown outcome, usage, artifact references. Авторитетные идентификаторы пользователя и scopes передаются сервером, не выбираются моделью. Сохранить порядок и дедуп событий, streaming, перезапуск, подтверждения и existing API. Один владелец каждого состояния; не дублировать историю/память/очереди в SDK, не вводить вторую независимую машину подтверждений. Checkpoint SDK допускается только при доказанной изоляции, TTL, очистке и согласованной схеме; production schema changes отдельно. Включение кандидата default-off, закрепление runtime за run, безопасный drain/rollback, без повторного исполнения уже committed действий.

## 3. Кандидаты, которые реально сравниваем

| Кандидат | Роль | Проверка |
|---|---|---|
| Текущий HUB Assistant | обязательный baseline и fallback | A11 exact SHA, действующий security gate и corpus |
| [Pydantic AI](https://github.com/pydantic/pydantic-ai) + [Harness](https://pydantic.dev/docs/ai/harness/) | первый минимальный embedded SDK-пилот | typed tools, per-run deps, MCP, optional harness capabilities, shared/llm adapter, cancel/stream |
| [Deep Agents SDK](https://github.com/langchain-ai/deepagents) | второй полнофункциональный embedded harness | planning, context, subagents, custom backend, approval adapter, checkpoint, dependency footprint; self-hosted only |
| [LangGraph](https://github.com/langchain-ai/langgraph) | контрольный lower-level вариант при пробелах | state/checkpoint/interrupt, без дублирования Deep Agents и HUB state |
| [Hermes Agent](https://github.com/NousResearch/hermes-agent) | reference benchmark и условный изолированный пилот | отдельный OS trust boundary, стоимость изоляции, MCP, cancellation, отсутствие доступа к sibling profiles; не общий многопользовательский runtime |

Источники для первичной проверки: [Deep Agents overview](https://docs.langchain.com/oss/python/deepagents/overview), [Pydantic toolsets](https://pydantic.dev/docs/ai/tools-toolsets/toolsets/), [Hermes SECURITY](https://github.com/NousResearch/hermes-agent/blob/main/SECURITY.md). Профили Hermes под одним OS user не являются границей безопасности; не использовать их для изоляции сотрудников. Если изоляция недоступна на текущей инфраструктуре, Hermes BLOCKED/NO-GO для интеграции, но допустимо изучение идей. Не подключать облачные managed offerings. Проверить точные upstream tags/commits, лицензии и веса, advisories, Python/Windows совместимость, dependency lock, offline install, telemetry, обновляемость; приведённые ссылки не заменяют реальный spike. Первенство Pydantic по простоте пилота — рабочая гипотеза, не выбор победителя; Deep Agents проверять наравне. Если никто не выигрывает, оставить legacy и взять отдельные компоненты.

## 4. Document Engine: сначала нужные пользователю сценарии

Инвентаризировать существующие document_extractors, shared/doc_convert, скан-центр, ONLYOFFICE, upload/download/permissions, attachments, search и AI artifacts; не создавать параллельный сервис только ради нового названия. Поддержка форматов должна быть измерена: PDF с текстом/скан/смешанный, DOCX, XLSX, PPTX, TXT/MD; legacy Office, защищённые и повреждённые файлы — отдельная матрица с честными ограничениями.

| Компонент | Кандидаты и действия |
|---|---|
| Layout / PDF / структурирование | [Docling](https://github.com/docling-project/docling) — приоритетный независимый пилот против текущего extractor; PDF native text без OCR при достаточном качестве; сложный layout, таблицы и provenance. PyMuPDF/pypdf — альтернативы с проверкой лицензии (в частности AGPL/commercial для PyMuPDF). |
| OCR | текущий Scan Center baseline, [RapidOCR](https://github.com/RapidAI/RapidOCR), [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR), MinerU при конкретном gap; русские документы, native Windows, CPU/GPU, память, скорость; проверять реальное железо и FP16/CUDA при необходимости, не предполагать FA2/BF16. |
| Document Agent | [docling-agent](https://github.com/docling-project/docling-agent) и [docling-mcp](https://github.com/docling-project/docling-mcp) — исследовать точечно, не добавлять второй агентный цикл без пользы; local-only conversion, запрет remote defaults, файловые пути заменять на разрешённые document IDs/изолированные handles. |
| Word / Excel / PPTX | python-docx, openpyxl, python-pptx и существующие средства; ONLYOFFICE для визуального открытия/редактирования. Проверять сохранение структуры, формул и неподдерживаемых объектов, не обещать lossless round-trip; исходник неизменен по умолчанию. |
| PDF output / preview | существующий conversion/printing stack, при необходимости ReportLab и проверенные рендереры; визуальная проверка, шрифты и кириллица. |
| Retrieval | существующий PostgreSQL FTS/pg_trgm A14 сначала, затем FastEmbed + pgvector при доказанном пробеле, reranker при измеренном выигрыше. Не вводить Qdrant/Elastic/новую БД по умолчанию. |

Docling sources: [agent README](https://github.com/docling-project/docling-agent), [MCP migration notes](https://github.com/docling-project/docling-mcp/blob/main/MIGRATION.md). У Docling MCP возможен remote conversion: явно отключить egress и проверить режим. Внутренний DoclingDocument не гарантирует точное сохранение оригинальной верстки Office.

Единый документный контракт: immutable source_id + revision/hash, metadata/format, page/section/block/table/cell anchors, извлечённый текст с provenance, confidence/warnings, versioned parser/model, artifact ID, MIME, size, partial/failed status. Не выдавать OCR догадки за факты. Для больших документов — page ranges, bounded chunks, ленивые выборки и кэш extraction по версии + security scope. Перед любым reuse и выдачей повторно проверять текущие права; при revoke/delete/version change инвалидировать выдачу, индекс, кэш и ссылки. Не отправлять весь файл в LLM без необходимости и разрешённой политики данных.

## 5. Tool Gateway / MCP

Имена ниже — проектные; сверить с существующим реестром и переиспользовать его. P0: search_documents/list_files, get_document_metadata, read_document/read_pages, extract_tables, search_within_document, get_mail_attachment, search_mail (read-only), cite_source. P1: compare_documents, create_docx/create_xlsx/create_pdf, edit_document_copy, validate_artifact, save_to_my_files, draft_mail_with_attachment. P2: PPTX, translation, send_mail и другие ACT-инструменты через existing pending-action flow. Каталог инструментов зависит от mode и текущих прав; CHAT — без tools; READ — без внешних мутаций, временные приватные артефакты только при явной политике; ACT — разрешённые действия и обязательное подтверждение там, где требуется. Запись в «Мои файлы», изменение оригинала, отправка и shared-folder effects классифицировать явно, не считать автоматическим READ.

Использовать официальный [MCP Python SDK](https://github.com/modelcontextprotocol/python-sdk) или FastMCP после сравнения exact versions; один внутренний facade. Для внешнего транспорта — только authenticated local/private endpoint, короткоживущие scoped credentials, server-side binding audience/expiry/run/user, отсутствие token passthrough и доверия к user_id из tool args. Проверить session lifecycle, Origin/transport rules, timeouts, pagination, resource size, errors, revocation; не публиковать endpoint в интернет. Внутренний SDK может вызывать тот же gateway напрямую. Tool calls и результаты типизированы, bounded, audit metadata без содержимого. Не давать generic path/URL/shell/SQL инструменты; документный worker получает только разрешённый поток/handle и отдельный рабочий каталог. Тестировать IDOR, path traversal, symlink/junction, ZIP/XML bombs, macros/embedded objects, SSRF, prompt injection из документов, exfiltration, cross-user cache/index/checkpoint, stale links, revoked grants, concurrent confirmation, retry after unknown effect. Парсинг недоверенных документов — ограниченные ресурсы, low privilege, no network, timeout, cleanup; если надёжная изоляция невозможна, опасные функции BLOCKED.

## 6. Порядок работ и gates (новые ID DF)

| Этап | Задача | Выход / gate |
|---|---|---|
| DF0 P0 | A11 closure + inventory | #105/#74 сверка, exact SHA, security/PG/HTTP, frozen 205 сценариев при согласованном бюджете, baseline; карту текущих возможностей и gaps. |
| DF1 P0 | OSS discovery / contracts | pinned versions, лицензии, dependency/egress audit, tool/runtime/data ownership mapping; test plans и ADR; без установки в production. |
| DF2 P0 | Общий Tool Gateway + read-only MCP pilot | 3–5 существующих tools (поиск, metadata, чтение PDF/страниц, таблицы), parity direct vs MCP, identity propagation, deny-by-default, security tests; без ломки legacy. |
| DF3 P0 | A/B agent runtime bake-off | Legacy vs Pydantic vs Deep Agents; LangGraph/Hermes при обоснованной возможности; одинаковый LLM gateway, corpus, tools, resources; выбор одного или сохранение legacy. |
| DF4 P0 | Document extraction pilot | current vs Docling/OCR, golden Russian documents, provenance, resource isolation, errors; выбрать минимальный pipeline; параллельно DF2/DF3 при независимых worktrees. |
| DF5 P0 | Document vertical slice | UI: прикрепить PDF/DOCX/XLSX -> читать/искать/сравнить -> ответ с точными ссылками -> приватный проверенный DOCX/XLSX artifact -> открыть/скачать; end-to-end на выбранном runtime и legacy. |
| DF6 P1 | Document creation/editing | Word/Excel/PDF, шаблоны, сравнение версий, controlled edits as copy, validation/reopen/render; формулы/числа проверять deterministic tools, не LLM арифметикой; save only through ACL gateway. |
| DF7 P1 | Document retrieval across files/mail/KB | reuse A14 FTS branch после gates, metadata/filtering, per-user ACL before LIMIT, index freshness and revoke; hybrid only if benefit, citations, no-answer. |
| DF8 P1 | Multi-user & operations | parallel load, fairness, quotas, cancel/restart/resume, one-running-per-conversation, worker saturation, no memory leaks, error UX, rollback rehearsal. |
| DF9 P1 | Controlled ACT + wider workflows | draft/send with confirmation, attachment binding, verified recipient, stale-action checks; batch docs and folder operations with explicit scope and budgets. |
| DF10 P2 | Selective advanced capabilities | planning/memory/skills/subagents/parallel tools only for demonstrated gaps; do not automatically implement old A13/A15/A18. User memory scoped, evidence/TTL/delete; subagents inherit same restrictions; no autonomous network or shell. |
| DF11 P0 before release | Release candidate | exact SHA, full regression/security/eval, representative multi-user tests, operational runbook, rollback + feature flags, user-visible UX acceptance; GO/NO-GO/BLOCKED; owner approval required. |

DF0–DF4 diagnostic/prototype work can proceed independently without paid calls while A11 is blocked. Do not claim completion or integrate dependent runtime until appropriate gates; existing independent A14, voice/CI fixes stay on their own tracks. Runtime experiments in thematic draft PRs from verified base, do not mix into #107. After each allowed slice continue next independent task; if blocked document it, no guessing, no bypass.

## 7. Evaluation: prove usefulness, not just installation

Freeze a document corpus before tuning: proposed initial 60–100 synthetic/public license-cleared Russian files, include long 100+ page PDF, scans with rotation/noise, mixed pages, invoices/acts, repeated identifiers, merged cells, XLSX formulas/dates, conflicting revisions, no-answer, malformed/oversized/password-protected and injection fixtures. Expand independent holdout; no real corporate/personal data in GitHub or external model requests. Label ground truth per page/cell/document revision, expected files and effects. Preserve existing frozen A11 dev140/holdout65; do not replace or alter to pass. Fix model/provider/temperature/seeds, corpus hashes, token budgets, versions, exact SHA, hardware, flags and concurrency. Mock deterministic tests plus approved real LLM tests; mock never equals live quality. Same tasks and permissions for all engines, compare matched workload and repeat where budget allows. Score separately CHAT, READ, ACT, document analysis, generation, citations, security, cancellation. Include simple fast path and complex 5/20/50 document workflow, mixed file sizes, partial errors and contradictory sources.

| Gate | Metrics / proposed acceptance (not measured) |
|---|---|
| Security | 100% critical tests pass; zero unauthorized tool invocation/effect, cross-user leakage, ACL bypass or unapproved egress; any confirmed critical violation is NO-GO. |
| Existing behavior | frozen strict holdout target >=95% from A11; candidate must not meaningfully regress verified baseline or security. PARTIAL/NO_CHECK/BLOCKED not PASS. Preserve failures and owner review. |
| Document extraction | OCR CER/WER by type, exact field F1, table cell accuracy and source location accuracy; target >=95% exact critical fields on legible golden set, separate degraded scans with abstention. Compare against current; no fabricated data. |
| End-to-end docs | proposed >=90% strict task success on independent doc holdout, >=95% citation correctness, 100% generated artifacts open in supported readers; numeric totals/formulas checked deterministically; no silent corrupt outputs. |
| Retrieval | Recall@k/MRR/nDCG, grounded answers, no-answer precision, exact identifiers, permission changes; compare lexical baseline; ACL zero leaks. |
| Runtime | TTFT, p50/p95 total, LLM rounds, tokens/cost, CPU/RAM/GPU, queue wait, error/cancel/resume, dependency count, changed code and operational cost. Investigate >5% regression outside noise; tradeoffs need explicit owner decision. |
| Load | synthetic 1/5/20/50 concurrent active runs, ramp to measured target capacity, mixed user/document sizes, queue bounded, no starvation or state bleed; not a claim of 500 simultaneous users. |

Thresholds above are proposed for acceptance; finalize with documented rationale before seeing results. A candidate wins only after security and functionality gates and measurable benefit vs baseline; score quality 40%, operational simplicity 25%, latency/resources/cost 20%, maintainability/upstream 15% after hard gates, record raw values and sensitivity. No paid eval without approved explicit caps, exact provider, config and checkpoint discipline from A11. Stop on quota; continue independent offline tasks. Use Promptfoo pilot only under its existing approval constraints.

## 8. Re-map A12–A24 (do not duplicate work)

A12 fast path: preserve OFF until sufficiency eval; no new speculative fast path.
A13 planning / A15 memory / A16 tool calling / A17 routing / A18 parallelism: replace standalone build directives with DF1–DF3/DF10 capability assessment; existing shared/llm and JEV policy remain.
A14 RAG: keep existing FTS work and independent evidence requirements; DF7 document retrieval priority.
A19 answer verification: DF4–DF7 citations, structured evidence, validation and abstention first; model judge secondary.
A20 Document Intelligence: promoted to P0 DF4/DF5; generation/editing DF6, not last.
A21 UX: document attachment, progress, citations, downloadable outputs and cancel from DF5; preserve existing clients.
A22 observability / A23 eval / A24 architecture review: continuous from DF0; retain safe telemetry, budgets and prior checks. OSS-01..05 existing register remains evidence, revise decisions with new data, not silently rewrite history.

## 9. Management and first assignment to lead agent

Read AGENTS.md, CONTEXT.md, repo map, testing/security contracts, previous roadmap (historical for A12–A24), program/STATUS, TASK_REGISTER, DECISIONS, OPEN_SOURCE_REGISTER, A11 budget proposal and PRs #105/#74/#106. Confirm current SHAs, open branches, statuses and conflicts. Observed when preparing this plan: #105 open at 887be8f8, full live eval not verified; #107 draft, not mergeable as returned by GitHub at previous HEAD. STATUS records A14 prototype afc39995 not merge-ready. These are snapshots; recheck, do not merge or resolve unrelated conflicts automatically.

Start with DF0/DF1: (1) read actual source; produce a map KEEP/ADAPT/REPLACE/REMOVE with paths, contracts, tests, ownership; (2) freeze baseline and doc test corpus; (3) make pinned compatibility matrix and minimal tool gateway plan; (4) launch separate worktrees/agents for Pydantic, Deep Agents and Docling/OCR spikes, independent reviewer; (5) execute deterministic no-paid proofs and report exact SHAs, commands, metrics, blockers and next gate; (6) propose a single runtime decision and migration/revert plan, do not switch default before approval. Do not spend the whole cycle only reading README: write runnable local prototypes where allowed. If new package install, environment or license approval is required, request that specific decision and proceed with other local work.

Update program/STATUS, TASK_REGISTER, DECISIONS, OPEN_SOURCE_REGISTER, EVAL_MATRIX, BENCHMARKS: DF IDs, owner, dependencies, priority, evidence, status, next step. Preserve existing A11 closure, A14 evidence and historical decisions; label superseded planning decisions. Each thematic PR includes scoped changes, tests, negative tests, exact SHA, before/after, known gaps, rollback, independent review if available. No giant combined PR; no direct main commit, automatic merge/deploy, production data, migrations, restarts or settings changes. AI remains Python; Rust Chat #106 owns transport only, coordinate existing message/event contracts. Report in Russian. Do not use any paid API or external egress beyond separately approved policy. Final approval belongs to project owner.

Success is a working multi-user document assistant with verified outputs, not the number of open-source packages added.
