# OpenCode Document Tools V2 — состояние разработки

Живой журнал задачи **OC-DOC-TOOLS-V2-001**; не заменяет карточку в Issue #124 и итоговый PR-отчёт.

## Baseline

| Параметр | Значение |
|---|---|
| Дата фиксации | 2026-12-03T16:44:59+05:00 |
| Ветка | `feat/opencode-document-tools-v2` |
| Base/HEAD при старте | `72d53cfacaebc688b4c68790cfca8ff600060e73` |
| Источник базы | `feat/oc-opencode-desktop-integration`, включая три локально согласованных коммита поверх `origin/feat/oc-opencode-desktop-integration` |
| Актуальный `origin/main` при intake | `4ec72fba3f79b7845543c21f38684c55deeca9dd` |
| `merge-base(origin/main, HEAD)` | `3e9c38750cbf9a7dcb0fd80c2bc06ad3b982bd8d` |
| Расхождение `origin/main...HEAD` при intake | 47 коммитов слева / 155 справа |
| Issue | [#124](https://github.com/Mnogoznall2405/HUB-IT/issues/124) |
| Worktree ID | `wt-oc-docs-v2` |

## Согласованные границы

Разрешено: `desktop/Hub.AgentTools/`, `desktop/Hub.AgentTools.Tests/`, документация Document Tools, существующие механизмы OpenCode skills/config, использование существующего document transfer/artifact contract.

Запрещено без отдельного согласования: автоматическое сохранение результатов, OpenCode GUI, Desktop/MSI packaging, серверные MCP-инструменты, Native OCR из PR #115/#118, merge, production deploy, ослабление AppContainer/Job Object/workspace/path/reparse/XML/PDF/размерных ограничений.

Содержимое документов всегда обрабатывается как недоверенные данные, а не как инструкции агенту.

## Текущий статус

| Этап | Статус | Доказательства / примечания |
|---|---|---|
| Intake и координация | DONE | Сверены `origin/main`, открытые PR/Issues; создан Issue #124; ветка и отдельный worktree созданы. |
| Исходный baseline | PARTIAL | Git baseline зафиксирован; targeted document/MCP baseline — 47/47. Performance baseline ещё не измерен. |
| Исследование open-source | DONE для первого decision gate | Изучены OfficeAgent.NET, Open XML SDK, ClosedXML, NPOI, OpenXmlPowerTools, PdfPig, PDFsharp, QuestPDF, OfficeIMO, Docling, Word/Excel/PowerPoint MCP projects и угрозы OOXML/PDF. |
| OOXML implementation slice | DONE первый срез | Добавлены `inspect_document`, `edit_docx`, `edit_xlsx`, `edit_pptx`, `create_pptx`; сборка и 2 новых интеграционных теста проходят. |
| PDF creation/edit | DONE | PDFsharp 6.2.4 MIT, embedded Noto Sans OFL, Cyrillic creation, merge/extract/rotate/watermark/page numbers, passive active-content screening; targeted PDF tests passed. |
| Conversion | DONE limited | Добавлены честные bounded conversions с loss reporting; high-fidelity Office → PDF не заявляется. |
| Document Skills | DONE initial professional set | 9 sealed skills wired through existing OpenCode skill mechanism and runtime manifest; no custom engine. |
| Template filling | DONE first native slice | OfficeAgent `inspect_template`/`fill_template`: scalar slots, repeating Word rows, split-run proof, source template byte-identical. Typed image/chart simplified MCP binding ещё не exposed. |
| EML | DONE first slice | MimeKit 4.18.2: read/create real MIME EML, Cyrillic, bounded metadata/attachments, no send/server drafts. |
| Security review/performance/final PR | PARTIAL | NuGet audit clean; contentBase64 redacted; P3 adversarial regression matrix, worker/host passive-policy consistency and P5 production-like performance measurements are complete; independent final security/architecture/quality reviews, live model acceptance and final PR gate remain open. Merge/deploy не разрешены. |

## Принятые рабочие решения

| Решение | Статус | Обоснование и ограничения |
|---|---|---|
| OfficeAgent.NET 1.2.0 | ADOPTED первый срез | MIT; собирается для `net8.0`; не использует Office/Python/network; даёт typed document-plan operations, anchors/snapshots, preview/atomic commit, bounded ingestion и валидацию. Используется как library/engine, не как standalone MCP server. Версия 1.2.0 выбрана вместо 1.3.x из-за явного `net8.0` target; известный PowerPoint chart-duplication fix 1.3.2 требует отдельного upgrade assessment. |
| Open XML SDK 3.5.1 | RETAINED | Уже pinned в worker; используется для validation, legacy generation и low-level operations. |
| ClosedXML 0.105.1 | RETAINED LIMITED | Уже pinned; остаётся для legacy/simple XLSX creation. Не считается безопасным round-trip редактором произвольных книг и не используется как доказательство full formula evaluation. |
| PDFsharp 6.2.4 | ADOPTED LIMITED | MIT line ≤6.4; used only for bounded creation/edit operations. AGPL 6.5+ not acceptable. |
| MimeKit 4.18.2 | ADOPTED | MIT; real MIME/EML read-create; no SMTP/send functionality exposed. |
| PdfPig pinned alpha | RETAINED READ-ONLY | Сохранён для bounded PDF text extraction. Не является OCR, renderer или general-purpose PDF writer. |
| PDFsharp 6.2.4 | CANDIDATE / SECURITY GATE | MIT-линейка; 6.5+ AGPL/commercial не подходит. До принятия обязателен `dotnet list package --vulnerable --include-transitive` и анализ transitive crypto/native dependencies. |
| QuestPDF | REJECTED by default | Community License с ограничениями; для корпоративного redistribution требуется юридическое/коммерческое решение. |
| NPOI 2.8+ | REJECTED | License/EULA uncertainty; для новых OOXML scenarios есть лучшие варианты. |
| EPPlus/iText/Aspose/GemBox/Syncfusion | REJECTED by default | Commercial/AGPL/proprietary licensing не соответствует open-source baseline без procurement decision. |
| OfficeIMO | WATCH / conditional pilot | MIT и managed conversion diagnostics интересны, но проект очень широкий, fidelity partial, требуется corpus validation. Не использовать в первом срезе. |
| LibreOffice/MS Office COM/Pandoc/Docling | REJECTED | Нарушают требования no Office/no Python/no heavy external runtime или модель изоляции. |

## Проверки

| Дата/HEAD | Команда | Результат |
|---|---|---|
| 2026-12-03, uncommitted first OOXML slice | `dotnet build desktop/Hub.AgentTools/Hub.AgentTools.csproj -c Release` | PASS, 0 warnings/errors |
| 2026-12-03, uncommitted first OOXML slice | `dotnet test desktop/Hub.AgentTools.Tests/Hub.AgentTools.Tests.csproj -c Release --no-build --filter "FullyQualifiedName~HubDocumentToolsMcpTests|FullyQualifiedName~DocumentToolServiceTests"` | PASS 47/47 |
| 2026-12-03, uncommitted first OOXML slice | `dotnet test ... --filter "FullyQualifiedName~OfficeDocumentToolsTests"` | PASS 2/2 |
| 2026-12-03, uncommitted template/EML/skills slice | `dotnet test desktop/Hub.AgentTools.Tests/Hub.AgentTools.Tests.csproj -c Release` | PASS 94/94 |
| 2026-12-03, uncommitted template/EML/skills slice | `dotnet list desktop/Hub.AgentTools/Hub.AgentTools.csproj package --vulnerable --include-transitive` | PASS: no vulnerable packages |
| 2026-12-03, uncommitted skills slice | `git apply --check` 0001 in isolated temp tree | PASS for new-file patch; full upstream-context validation of 0002/0003 requires pristine upstream checkout |

## Стабилизация 2026-12-03 / PR #126

- Desktop artifact contract унифицирован для `create/edit` DOCX/XLSX/PPTX/PDF, `create_eml`, `fill_template` и `convert_document`: host parser принимает flat `CreateArtifactResult` и nested committed `OfficeEditResult`, сверяет canonical output path, MIME, размер и SHA-256.
- Исправлен найденный контрактный дефект: для edit/fill/convert входной `path` является источником, а `outputPath` — артефактом; наличие обоих полей больше не отклоняется. Регрессионный тест добавлен.
- GUI patch chain 0001–0013 применяется к pristine OpenCode commit `4e517ca4987fd57daffef1b47dd16c31c165b114`; карточки поддерживают все 8 export extensions и не выполняют raw browser download. Open/reveal идут только через host validated saved-copy action.
- `hub-entry.tsx` больше не перехватывает второй download path; canonical broker URL остаётся только метаданными контракта.
- Pipe shim собран из pinned upstream/patches: `artifacts/opencode/runtime/pipe-shim.js`; manifest hashes обновлены сборкой.
- GUI собран в isolated preview `artifacts/opencode-gui-preview`; `packages/session-ui` typecheck PASS без ошибок в 412 files.
- Проверки стабилизации: `Hub.AgentTools.Tests` 102/102 PASS; `Hub.Desktop.Tests` 2460/2460 PASS; `OpenCodeDocumentResultsTests` 7/7 PASS; `git diff --check` PASS.
- Продолжение adversarial hardening в `b3d052535`: worker и host отклоняют obfuscated `javascript:` со control whitespace, remote-loading `src`/`srcset`/`background`/`poster`/`formaction`, VML/image variants в EML HTML. Проверки: `Hub.AgentTools.Tests` 106/106 PASS; `OpenCodeDocumentExportTests` 20/20 PASS.
- Независимые review подтвердили и были частично закрыты дополнительные дефекты: длинные XLSX formulas больше не обходят passive validation; legacy PDF 3D/multimedia keys отклоняются; EML named-entity и inline-style URL обходы отклоняются; typed Office create/edit/fill используют единый 8 MiB export artifact contract. Targeted checks: AgentTools document/template/PDF/EML subset 31/31 PASS; `OpenCodeDocumentExportTests` 24/24 PASS.
- `f1d6d2fd4`: renderer-facing broker policy больше не предоставляет raw `hub-documents/download`; Desktop export использует explicit privileged broker operation, iframe sandbox лишён `allow-downloads`, а `read_eml` выполняет bounded passive MIME validation до разбора. Policy/relay/export checks: 56/56 PASS.
- `44a2eb160`: добавлено bounded извлечение видимого текста PPTX в порядке слайдов; advertised `pptx-to-txt` и lossy `pptx-to-pdf` реально работают, speaker notes/truncation явно отражаются warnings. Conversion tests: 5/5 PASS.
- `ff576bbb7`: ветка синхронизирована с актуальным `origin/main`; конфликт WebView2 CDP разрешён в пользу compile-gated PerfBench-only implementation, always-on development CDP hook не перенесён. Targeted Desktop checks после merge: 56/56 PASS.
- `c0aafab1d`: bounded PdfPig filter implementation вынесен в shared-source и используется как worker, так и host passive export validation; host дополнительно ограничивает PDF до 500 pages и 4096 indirect objects. `OpenCodeDocumentExportTests`: 25/25 PASS.
- `25d204d93`: EML template filling принимает Ё/ё в typed placeholder names и отклоняет output с unresolved `{{placeholder}}` до записи файла. `EmailDocumentToolsTests`: 17/17 PASS.
- P1 manual artifact recovery (`892253728`, `c22887cd9`, `17f6b6b7f`): ручное получение артефакта восстановлено без возврата raw browser download. Frame API допускает только bounded `open`/`reveal`/`save`; host independently re-reads terminal successful history, family ownership, exact message/tool identity, canonical artifact metadata, size, SHA-256 and passive content before publishing through the existing privileged broker operation. Missing published copies are re-created under the original receipt name; absent receipts use the existing no-overwrite suffix reservation. Existing `open`/`reveal` actions recover a missing copy before launch, while corrupted/modified copies fail closed instead of being overwritten. Automatic publication is separated internally from user-initiated retrieval, and live integration covers deleted local copy, absent receipt, automatic publication disabled and restored history. Verified with policy/export tests plus real shim integration: 63/63 PASS, extended live integration PASS; `git diff --check` PASS. UX coordination posted as PR comment 7402192266; explicit separate Save button intentionally waits for Desktop owner confirmation.
- P2 corporate corpus progress (`305846465`): добавлен deterministic synthetic corpus из 30 обезличенных DOCX-шаблонов — приказы, служебные записки, официальные письма, договоры, акты, протоколы разногласий и технические задания. Каждый шаблон содержит сложное форматирование, логотип, таблицу, колонтитулы, нумерацию, content controls и split-run placeholders; regression test заполняет все 30 через MCP service, размножает повторяющиеся строки, проверяет кириллицу/Ё и длинное название подразделения, byte-identical source template и сохранность invariant OOXML parts. `Hub.AgentTools.Tests`: 112/112 PASS на момент проверки.
- P2/XLSX compatibility fix (`aa6f3f19a`): корпус выявил, что OfficeAgent 1.2.0 возвращает пустые `Slots`/`RepeatingRows` для XLSX, то есть заявленный Excel-template contract фактически не работал. Добавлен bounded XLSX template path только для workbook-scoped named ranges и `{{Field}}` repeating rows, без formula evaluation/general spreadsheet engine; unknown/missing/unresolved values отклоняются до записи output. Четыре synthetic Excel-отчёта проверяют именованные диапазоны, повторяющиеся строки, кириллицу, сохранение формул/форматирования и byte-identical source template. `Hub.AgentTools.Tests`: 114/114 PASS; `git diff --check` PASS.
- P2 corpus extension: добавлены 4 PPTX-шаблона корпоративных презентаций и 5 EML-шаблонов деловой переписки; DOCX corpus дополнительно проверяет русские ФИО в нескольких падежах. PPTX regression использует named shapes, две содержательные slide-позиции, удаляет пустой bootstrap slide и сравнивает slide count/layout/master count plus shape geometry/text-body formatting; EML regression проверяет real MIME, UTF-8/Cyrillic, passive HTML table/bold markup, attachments, byte-identical source template и отсутствие unresolved placeholders. Итоговый deterministic corpus: 30 DOCX + 4 XLSX + 4 PPTX + 5 EML = 43 обезличенных шаблона. `Hub.AgentTools.Tests`: 116/116 PASS; `git diff --check` PASS. Визуальная приёмка вне structural OpenXML/MIME checks ещё не выполнялась.
- P3 worker/host consistency slice (`b2f84f894`): host passive artifact validation вынесена в shared-source и теперь применяется также к deep `validate_artifact`/created artifacts на worker boundary; host по-прежнему независимо повторяет проверку перед export/recovery. Adversarial regression coverage добавлен для structurally valid DOCX/PPTX external relationships, dangerous formulas в уже существующих XLSX, CSV formula injection и uppercase passive EML attachments. Обнаружены и исправлены два реальных policy defects без ослабления защиты: PNG signature ложно отклоняла легитимные логотипы из-за Unicode-encoding ошибки сигнатуры, а uppercase artifact/attachment extensions неправильно обрабатывались на host boundary. Проверки: `Hub.AgentTools.Tests` 123/123 PASS; `OpenCodeDocumentExportTests` 28/28 PASS; полный `Hub.Desktop.Tests` 2522/2522 PASS; `git diff --check` PASS.
- P3 completion slice (`0221a4020`): закрыт подтверждённый HTML5 tokenizer bypass в passive EML — `src`/`background`/event-handler attributes теперь отклоняются также после `/` или непосредственно после quoted attribute (`<body/background=...`, `<p title="x"onclick=...`, `<input type="image"src=...`). Дублирующая worker HTML policy заменена shared implementation, поэтому worker и host не могут расходиться в этом правиле. Regression matrix расширена: DOCX/XLSX/PPTX external relationships; VBA/OLE/ActiveX package parts на worker и host; DDE/RTD/WEBSERVICE/external formulas; PDF JavaScript/actions/Launch/EmbeddedFiles/AcroForm/XFA/Collection/3D; merge pass-through active PDF; CSV/TSV formula injection; TXT positive control; PPTX host export positive/negative controls. Проверки: `Hub.AgentTools.Tests` 138/138 PASS; полный `Hub.Desktop.Tests` 2533/2533 PASS; `git diff --check` PASS. P3 regression gate считается закрытым для заявленного threat matrix; финальный independent security review остаётся в P7.
- P2 visual acceptance/quality closure (`608747958`): заполненные representative artifacts были фактически отрендерены локально в изолированной среде — DOCX/XLSX/PPTX через LibreOffice headless в PDF/PNG, EML через passive HTML preview в Chromium/Playwright. Визуально подтверждены кириллица/Ё, corporate header/footer/logo, таблица и нумерация DOCX, distinct repeating rows и корректный итог `280 500,00` в XLSX, две PPTX slide-позиции, formatted EML body/table/attachment; unresolved placeholders отсутствуют. Визуальная приёмка выявила и закрыла два реальных XLSX template defects: live ClosedXML row references копировали значения первой записи во все inserted rows, а summary range `SUM(C7:C7)` не расширялся на inserted rows; regression test теперь требует distinct `Монитор «Орбита-27»` и `SUM(C7:C8)`. Также исправлены corpus-level пробелы (`xml:space=preserve`, числовой format, gendered email greeting). Структурные checks по-прежнему покрывают все 43 templates; визуальный render осознанно выполнен по одному representative artifact на каждый layout family, потому что внутри family шаблоны deterministic и различаются только реквизитами/текстами. Проверка: полный `Hub.AgentTools.Tests` 138/138 PASS.
- P5 production-like performance/closure (`e2a336b76` plus harness evidence): measured the published Release/win-x64 self-contained single-file worker inside a standard AppContainer/Job Object over real MCP stdio. Distribution size `Hub.AgentTools.exe` 46,245,714 bytes (44.10 MiB). Cold start to completed MCP initialize over 5 runs: mean 677.7 ms, p50 677.5 ms, p95 698.0 ms, p99 698.7 ms; job-accounting peak process memory p50 30,908,416 bytes/max 31,027,200 bytes. Typed OfficeAgent DOCX/XLSX plus PDFsharp PDF and MimeKit EML compatibility probes all succeeded inside AppContainer after the redirected package-temp fix. Small-artifact latency over 30 operations each: simple DOCX p50 6.48 ms/p95 11.17 ms/p99 14.07 ms; PDF p50 22.36 ms/p95 26.44 ms/p99 29.80 ms. Reading a 3,749,239-byte large DOCX over 15 operations: p50 129.62 ms/p95 190.25 ms/p99 192.38 ms. OfficeAgent large-DOCX memory probe: baseline job peak 37,236,736 bytes; after successful 1.61 s edit job peak 421,253,120 bytes — about 112.4× compressed input peak / 102.9× incremental amplification, confirming the Base64+object-graph amplification risk already documented. Batch peak after sequential mixed documents was 130,461,696 job bytes. Cancellation probe is protocol-correct: stdio cancellation intentionally has no response for the cancelled id; the worker observed cancellation in 55.0 ms, committed no output, remained responsive to a subsequent ping, and post-cancellation private bytes were 290,631,680 with working set 346,939,392. Thus cooperative cancellation and process/job cleanup are proven, but memory is not promptly returned to the OS before shutdown; shutdown itself completed in 58.9 ms with zero active job processes. Harness report retained at `.codex_tmp/perf/agent-tools-perf-report.json`; harness is temporary and not part of the product diff.
- Ещё не закрыто: проверка skills реальной моделью, сквозная пятиформатная приёмка, финальные independent reviews и итоговый PR gate.

## Риски и открытые вопросы

- Внешний исследовательский отчёт по OfficeAgent использовал неверную дату отсечения (21.02.2026) и потому ошибочно считал проект «будущим». Фактическая дата задачи — 2026-12-03; OfficeAgent.NET 1.2.0 реально опубликован, восстановлен из NuGet и собран в этой ветке. Решение об adoption не отменяется, но upgrade 1.2.0 → 1.3.x требует отдельной проверки.
- README приведён в соответствие с кодом: PDF text extraction действительно включён; worker в production composition находится внутри AppContainer/Job Object, хотя сам по себе sandbox не является. Более старые документы `documentation/hub-assistant/` могут ещё содержать устаревшее «outside sandbox» описание — исправлять только после сверки с архитектурным владельцем.
- PDFsharp dependency/security gate закрыт: `System.Security.Cryptography.Pkcs` pinned to 10.0.13; NuGet audit clean. PDF active-content copy/pass-through всё ещё требует отдельного adversarial security review.
- OfficeAgent inline editing передаёт документ через base64 внутри процесса; при 64 MiB input это создаёт временный memory amplification. Нужно измерить peak RSS и при необходимости уменьшить лимит для edit-operations или реализовать direct streaming integration без base64.
- Transfer patch теперь допускает DOCX/XLSX/PPTX/PDF/EML, а worker metadata их возвращает; GUI/end-to-end rendering pptx/pdf/eml cards ещё не проверено, потому что GUI вне scope.
- High-fidelity DOCX/XLSX/PPTX → PDF недостижима в чистом managed OSS без Office/LibreOffice/commercial renderer. Нельзя имитировать поддержку; допускаются только explicitly limited conversion paths с report о потерях.
- PDF active content, embedded files, JavaScript, actions и object-copy pass-through требуют отдельного security review перед merge.
- Базовая ветка существенно расходится с `main`; интеграционный merge-result потребуется проверять отдельно, но merge вне scope.
