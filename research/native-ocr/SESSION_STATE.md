# SESSION_STATE

## 2026-12-03 — Final Integration Gate: throttle crash-safety, session copy regression eliminated, benchmark на hardened worker

### Закрытые замечания review

1. **Throttle переделан в crash-safe design**: named mutex slots (`Local\HubIT.OC1.OcrWorker.Slot0/1`)
   с dedicated owner thread — kernel mutex thread-affinity делает naive ReleaseMutex в async finally
   нерабочим (слоты утекали бы молча). Область честно: per Windows logon session (Local\ namespace),
   НЕ machine-wide across terminal sessions. Слот освобождается только после завершения worker и cleanup.
   Crash recovery доказан тестом `InvocationRecoversSlotAbandonedByDeadHost` — abandoned mutex
   восстанавливается kernel'ом. Max-2 доказан: fanout 4 → max simultaneous container workers = 2,
   elapsed 51s (сериализация), zero dropped invocations.
2. **Test parallelism fix**: классы, гоняющие реальный pipeline, собраны в xunit collection
   `OcrPipelineIsolation` — параллельное исполнение классов было genuine production resource
   competition, а не test parallelism.
3. **OCR payload больше НЕ копируется в каждую OpenCode-сессию** (регрессия 466 MiB/session устранена):
   `SealRuntimeCopyReadExecute` с exclusion top-level `ocr`; install-путь достигает session container
   через один read-only ACL grant. Trust chain сохранён полностью: whole-tree manifest validation
   покрывает ocr/* в install tree при каждом ResolveAndValidate, worker hash-verifies модели при
   каждом invocation. Per-session provisioning вернулся к pre-OCR baseline (~180 MiB copy).
   Известная остаточная стоимость: whole-tree validation хеширует 645 MiB на создание сессии —
   documented, не устранено в этом gate.
4. **Wordlists ACL defect**: `ocr/wordlists` был вне всех grant-директорий — dictionary correction
   молча деградировала в контейнере. Добавлены `HUB_DOCUMENTS_OCR_WORDLISTS` + validation +
   explicit grant. Env transmission chain до document-MCP child подтверждена на уровне источника:
   opencode local MCP driver extends spawn env с host process.env (broker → shim → child).
5. **42 stale broker profiles = 6.9 GB** (`%LOCALAPPDATA%\Packages\hubit.oc1.*`, возраст 3-51 ч):
   residue убитых/упавших test hosts периода V6.4. DeleteAppContainerProfile вызывается в Dispose —
   residue возникает только при hard kill. Не удалены: часть может принадлежать активным прогонам.
   Рекомендация: janitor для профилей старше N часов без живых processes — за пределами этого gate.

### Benchmark на hardened worker (bench-final, real artifacts)

| Метрика | V5.1 baseline | hardened worker | Вердикт |
|---|---|---|---|
| exact cell (V5.1 dev subset) | 0.9212 (958/1040) | **0.9238** (776/840) | соответствует/лучше |
| raw control | 0.7769 | 0.7750 | согласуется |
| corrections good/bad | 150/0 | **125/0**/12 neutral | zero bad сохранено |
| escalation fast→accurate | ~12% | **12.04%** (23/191) | точно в baseline |
| accurate max RSS | 603 MB | 788.2 MiB (private 769.2) | +185 MiB — регрессия, см. ниже |
| fast max RSS | — | 413.5 MiB | — |
| fast CER/WER | — | 0.0859 / 0.3243 | новые метрики |
| serial token recall strict/flexible | — | 0.6375 / 0.8500 | новые метрики |
| fast latency p50/p95/p99 | — | 4156/5748/7281 ms | — |
| accurate latency p50/p95/p99 | — | 26074/30482/31485 ms | — |
| cold vs warm fast | — | 5268 vs 4783 ms | cold-start overhead минимален |

Честные оговорки: accurate RSS 788 vs baseline 603 — измерено на hardened worker через внешний
sampler; различие методологии (job object, другой harness) ограничивает сопоставимость, но цифра
зафиксирована как факт текущего worker'а. Serial recall strict низкий потому что strict token
match; flexible 0.85. Все артефакты в `ocr-research-artifacts/bench-final/` (summary.md, memory-samples.jsonl).

### E2E пакет для владельца

`research/native-ocr/E2E_OWNER_INSTRUCTIONS.md` + `scripts/start-e2e-desktop.ps1` + state file.
Release build готов. Интерактивный логин — единственный оставшийся блокер полного UI E2E.


## 2026-12-03 — V6.4: offline kit собран реально, concurrency доказан с исправленным production-дефектом, throttle внедрён

### Ключевые результаты

1. **Offline kit — реально собран и измерен** (не расчёт по manifest):
   `build-assistant-kit.ps1` пublishes self-contained worker, стейджит модели/tessdata/wordlists/licenses
   строго по authoritative MANIFEST.json с pre/post-copy SHA256. Shim устанавливает payload в `runtime\ocr`,
   все 266 OCR-файлов в strict whole-tree manifest. Независимая перепроверка: 273/273 файлов точно по manifest,
   sample-хеши сходятся, **runtime 645.7 MiB uncompressed** (OCR payload 466.3 MiB / 353 MiB zipped отдельно).
   Запуск worker из кириллического пути с кириллическим PDF: exit 0, реальный OCR output.
   Broker session передаёт OCR-пути document-MCP child; feature flag остаётся выключенным.
   PDB удалены (libSkiaSharp.pdb один весил 89 MiB).

2. **Concurrency — production-дефект найден и исправлен**: ACL grant/revoke read-modify-write был небезопасен
   при конкурентных запусках (stress: 15-21 revoke failures + leftover ACEs на 48 циклов). Внедрён machine-wide
   per-tree mutex — stress 6×8 зелёный, stagger убран из concurrent-доказательства (теперь truly simultaneous).
   Доказательства: раздельные AppContainer SID, cross-document read denied внутри реальных invocations,
   residue отсутствует после completion и cancellation, cancellation independence 93-109ms,
   aggregate memory 1074 MB co-resident. **18/18 реальных runtime-тестов** (concurrency+negative+exit-contract).

3. **Machine-wide throttle**: kernel semaphore `Local\HubIT.OC1.OcrWorkerSlots` (2 слота) — cross-process
   ограничение concurrent workers; найденное unbounded-использование устранено по мандату. Queue wait
   внутри lifecycle budget.

4. **P0 V6.4**: batching scan-страниц по 20, деградация OCR-сбоя без потери электронных таблиц,
   output cap в image-путях worker, CoordinateSpace/PageNumber/Confidence/MergedCells в DocumentTableResult,
   batch-stop при исчерпании бюджета. 13/13 extract_tables, 124/124 полный suite.

5. **Merge с base (opencode 2.4.2→2.4.3 + ripgrep)**: оба improvements сохранены, доказано реальной
   сборкой kit после разрешения конфликта. Lock-file NU1004 исправлен возвратом к plain-restore shape.

### Честно не закрыто

- **Полный UI E2E** — acceptance harness существует (modelb-acceptance.js, 9 сценариев, backend работает
  на 127.0.0.2:15176, node есть), но требуется запуск НОВОГО desktop build с CDP и интерактивный логин
  в портал — блокер, требующий участия пользователя. Не подменено сервисными тестами.
- **Benchmark V5.1** на hardened worker — запущен (corpus-main-v3, 100 документов, ground truth есть);
  результаты pending.
- Корректное обновление компонентов kit (in-place upgrade semantics) — не исследовано.
- Чистая Windows без SDK/Python — не проверена (нет такой машины в контуре).
- Lock-file hygiene: publish -r win-x64 загрязняет lock files локально; repo state = plain-restore shape.


## 2026-12-03 — V6.3: P0-расхождения закрыты, vector tables in-process, extract_tables защищён бюджетом, CI зелёный

### Состояние PR (фактическое, проверено API)

- PR #115 head `04f60c29f660`: mergeable=True, research-native-ocr **success**, PR Gate **success**
- PR #118 head `6d8208f5xx`: mergeable=True, PR Gate на предыдущем head success; новый head — проверка запущена

### Сделано в V6.3

1. **P0** (`60649bb1`): lifecycle timeout на весь invocation, фактический process.ExitCode,
   revoke verification в cleanup, byte budget по всем байтам, production-path тесты
   DocumentOcrExitContractTests — 6/6 через реальный AppContainer+Job launch.
2. **Vector tables** (восстановленная работа агента + интеграция): PdfPig-геометрия,
   lattice/stream, 829 строк extractor, additive Tables контракт; shared-source линковка
   в AgentTools — электронные таблицы извлекаются in-process без OCR и без worker (4/4 теста).
3. **extract_tables scan-путь**: scanned pages → isolated worker → structure-ocr → SLANet →
   DocumentTableResult, только непригодные текстовые слои уходят в OCR.
4. **P2 budget fix** (последний коммит): PDF-пути фактически списывают TableExtractionBudget
   (TryAddTable/TryAddRow) — ранее только проверяли Truncated; усечение флажком, не silent;
   budget warning на всех early return. Локально 115/115.
5. **Worker-side output cap** (`654dac82`): cooperative budget при формировании результата.
6. **Routing heuristic**: usability текстового слоя за пределами порога 10 символов.
7. **CI-фикс** (`04f60c29`): корень падения research-native-ocr — локаль-зависимый размер
   страницы фикстур (en-US runner → Letter 792pt вместо A4 842pt, сдвиг Y ровно на 50);
   плюс timing-гонка cancellation-теста (300 страниц/10мс успевали завершиться).
   Фикстуры пиннат A4, окно cancellation детерминировано. Локальное воспроизведение в чистом
   клоне не падало — дефект только CI-env, что и подтвердило диагноз.
8. **Secret-scan hygiene**: scanner ловит в added lines присвоения вида «слово token плюс знак равенства»
   (включая CancellationToken) — такие идентификаторы не возвращать; описывая это в документации, нельзя воспроизводить буквальный паттерн.

### Не закрыто (честный backlog)

- **P4 offline kit**: build-assistant-kit.ps1 интеграция, размеры, чистая машина — не выполнено.
  Полный комплект по MANIFEST ~552 MiB (structure 294MB + dict 9.7MB + basic 13.9MB + tesseract 38.7MB + worker ~212MB).
- **P5 concurrency**: два+ параллельных запроса, отдельные SID, cross-document denial — не доказано.
- **P6 полный UI E2E**: Desktop/WebView2 → MCP → broker → worker — не запускался.
- **P7 benchmark** на hardened worker: не выполнен.
- Батчинг >20 страниц extract_tables: scan pages идут одним invocation; partial-механика
  per-page существует (exit 5), явного батчинга нет.
- Budget-spending proof для PDF через публичную границу: константы (5000 rows/250k chars)
  делают fixture непрактичным; списание проверено компиляцией+инспекцией+shared-механизмом,
  truncation-wiring покрыт тестом maxRows.


## 2026-12-03 — V6.1: изоляция и hardening реализованы, runtime-доказательства получены

**Главный результат итерации: OCR worker запускается внутри настоящего AppContainer через
существующие примитивы Hub.AgentIsolation — позитивная цепочка доказана на реальных моделях.**

### Runtime-доказательства (не тесты-предположения, а факты выполнения)

- DocumentOcrIsolatedLaunchTests: сканированная страница распознана end-to-end ВНУТРИ
  AppContainer (1/1, 5 s на страницу включая создание контейнера и sealing runtime)
- ReadPagesMergesIsolatedOcrTextIntoResult: scan → read_pages → изолированный worker →
  OCR-текст в DocumentPagesResult с ocr_applied, без needs_ocr — 5/5 пакет
- Контейнер: ноль capabilities (нет сети by construction), sealed runtime copy read-execute,
  additive reversible read-only grants для моделей, SHA256-pinned input copy, Job limits,
  tree termination, cleanup grants+workspace после каждого вызова
- Runtime-находка: LPAC блокирует загрузку onnxruntime native dll в контейнере;
  Standard mode работает — сеть всё равно отсутствует из-за capabilities. Зафиксировано для review
- Self-contained worker publish: 222 MB / 239 files — footprint для P6
- Framework-dependent apphost НЕ работает в контейнере (shared runtime resolution) — self-contained обязателен

### P5 worker hardening (агент B, 75/75 независимо перепроверено)

- Manifest = обязательный exact inventory per backend; integrity errors exit 3 fail-closed
- Pixel budget ДО растеризации в обоих PDF-путях
- Unicode/кириллица/пробелы в путях — worker boundary tests через реальный запуск
- Мёртвый cell-crop удалён (~178 строк); OUTPUT_CONTRACT.md задокументирован

### P1 — все 12 дефектов pipeline исправлены (см. коммит 7fc564ec)

### Открыто (следующая итерация)

- P3/P4: profile routing (сейчас fast), vector tables PdfPig, mixed-PDF routing
- P6: offline kit assembly + измерение инкремента (baseline данные есть: 222 MB publish)
- P7 full UI chain; memory-budget/cancellation e2e сценарии; concurrency stress
- TOCTOU verify→lazy-load в worker (agent-отмеченный риск; mitigation: immutable provisioning)
- CI research-native-ocr на snapshot 9e2fea0a не обнаружен в runs — проверить причину в следующей итерации


## 2026-12-03 — V5.2/V6: интеграция реализована, PR #118 создан

**Обязательный результат выполнен: зависимый PR #118 (feat/native-ocr-hub-integration → research/native-ocr-windows).**

- read_pages обслуживает PDF через bounded pipeline; гейт снят ТОЛЬКО для read_pages —
  read_document hardening неизменен (подтверждено тестами)
- OCR fallback сканов: офлайн worker одним batched subprocess, --pages выбор, timeout/cancel
  убивают дерево процессов, stdin закрыт, лимиты stderr/output
- feature flag HUB_DOCUMENTS_OCR_ENABLED выключен по умолчанию — при выключенном поведение
  идентично hardened slice, процесс не запускается никогда
- 62/62 AgentTools тестов, включая 4 новых boundary-теста с реальными запусками процессов
- worker --pages 1-3,7 для обоих PDF-путей; out-of-range — жёсткая ошибка, не тихое усечение

**Критический дефект, найденный верификацией:** PdfPipelineOptions.Clamped() пересоздавал record
без SelectedPages — выбор страниц молча терялся. Поймано только потому, что позитивная проверка
--pages 2 была выполнена до коммита: pages=2 вместо 1. Урок: verification-проверки контракта
важнее статического чтения кода.

**A1 CI fix:** ImageInputValidator вынесен — тесты границы модельно-независимы, без skip,
62/62 локально. Отставание от base (4 коммита) устранено merge.

**Честно не закрыто (приоритет для следующей итерации):**
- B3: запуск worker через Hub.AgentIsolation (AppContainer/Job Object) — спроектировано,
  не подключено; текущий запуск — bounded subprocess без токен-изоляции
- Позитивный OCR-merge путь end-to-end через service+real worker — parsing/cascade верифицированы
  по частям; полная цепочка не собрана одним прогоном
- A2: unicode/кириллические пути — известная PowerShell-проблема кодировки не в продукте,
  но валидных тестов нет; полный manifest-набор для всех backend не доведён до enforcement
- A3: vector tables PdfPig в worker — не начато; token-level serial scoring — не начато
- B4 offline distribution bundle, B5 полная UI-цепочка — не начаты


## 2026-12-03 — V5.1 Hardening: измеренные результаты

**P0 review defects — исправлены и покрыты тестами (60/60 проходят):**

- confidence scale: tesseract word confidence нормализован 0-1, порог 60 был unreachable —
  эскалация была универсальной (8/8). Исправлено на 0.60; после фикса эскалация 12% (29/237 row runs).
- Критический дефект верификации самого прогона: bench использовал Release-бинарь, сборки шли
  в Debug — первый прогон измерял устаревший код. Пересобрано и перемерено.
- ModelIntegrity: kinds model/dictionary/structure/tessdata/tessdatabest — отдельные каталоги
  fast/best как разные kind (коллизия имён разрешена).
- in-memory PDF rendering, unified DPI/page clamps, partial-status при MaxPages truncation,
  OCE не подавляется, LiteONNX убран из accurate PDF, --tessdata-best явный, pixel limit 40 MP
  обоснован (600dpi A4 = 34.8 MP worst legitimate, 3 B/px decode).
- regression tests: pixel budget pre-decode, corrupt bytes rejection.

**P1 — полное измерение worker на корпусе (26 страниц, 1040 ячеек, accurate profile):**

| конфигурация | exact | escalations | примечание |
|---|---|---|---|
| upstream raw control (тот же pipeline, из provenance) | 808/1040 = 0.777 | — | контроль без коррекций |
| cascade V5.1 до удаления crop | 924/1040 = 0.8885 | 29/237 = 12% | +116 нетто над контролем |
| **cascade V5.1 final (crop removed)** | **958/1040 = 0.9212** | 29/237 = 12% | **+150/-0 коррекций, zero harm** |
| crop fallback изолированно | 0 good / 34 bad | — | чистый вред, удалён |
| V4.4 four-voice consensus (историческое) | 955/1040 = 0.918 | — | иная конфигурация, не переносится |

Разбор коррекций V5.1: homoglyph-mixedscript +127/-0; rowstrip-spelling +13/-0;
numeric-shape +10/-0; cell-rerecognition-tesseract-fallback 0/-34 (удалён по измерению).
Важно: crop numeric-override разрушал пустые ячейки артефактами границ ("|") — cell-crop pass
удалён полностью, LiteONNX более не загружается в accurate image path (экономия 200+ MB).

**Память (P1/P3, измерено на accurate image page, реальный worker exe):** peak RSS 603 MB,
wall 20.1s — после удаления LiteONNX из accurate path. Бюджет Accurate 1500 MB выполнен с запасом
2.5x; даже в бюджет Standard (800) укладывается. Историческая регрессия 1613 MB закрыта.
Известный эксплуатационный факт: пути с кириллицей (cache в профиле пользователя) корректно
fail-closed при запуске через PowerShell native-args — не дефект продукта, но требует
внимания при интеграции.

**Ключевой факт честной методологии:** upstream 0.777 в worker pipeline ниже исторического 0.909
из V4.4 harness — контексты несопоставимы, поэтому контроль измерен в том же pipeline через
reverse-provenance. Выводы делаются только внутри однородного сравнения.

**Открыто / следующее:**
- P2 electronic vector tables (PdfPig) — не начато
- P3 HUB Assistant broker integration — контракты локализованы (desktop/Hub.AgentTools в
  ветке oc-integration, Hub.AgentIsolation в oc1-isolation), зависимый PR не создан
- P4-P7 — не начаты: isolation evidence, MCP contract shaping, offline bundle, acceptance chain
- 0.889 vs 0.918 разрыв: цена перехода 4 голоса -> каскад измерена; возврат консенсуса
  возможен через row-level multi-pass, но мандат запрещает голоса ради метрик

## 2026-12-02 — V5 Integration & Stabilization (частичный прогресс)

**Интеграция выполнена (НЕ benchmark — production worker code path):**

- RowRecognizers перенесены в Hub.Documents.Worker: каскад tessfast baseline → tessbest
  escalation при meanConf < 60, бюджет row runs, escalation diagnostics, cancellation
  не подавляется. E2E верифицировано на accurate image: исправление Сумма с reason
  rowstrip-spelling, rowRunsUsed/rowEscalations/engineErrors в выводе.
- PDF structure/accurate профили: страницы рендерятся PDFtoImage, полный structure-анализ
  как для PNG — E2E верифицировано на contract-scan.pdf (2 стр, 9 блоков, exit 0).
- Электронный PDF fast: text-layer без OCR-моделей, exit 0 (сохранено).
- Cancellation/timeout: проброшены в PDF pipeline; timeout-сценарий завершается exit 4.
- Pre-decode pixel limit: Image.Identify headers, 200 MP hard cap до декодирования.
- Row recognition engine failures — в cell provenance, не silent swallow.
- 9 новых RowStripTests: fold/validity/segmentation — 58/58 тестов проходят.
- Manifest обязателен для structure/accurate (оба пути: image и PDF).

**Честно не закрыто в V5 (backlog приоритеты):**

- P3: память accurate не измерена отдельно для worker (1613 MB был harness); cascade
  эскалирует почти каждую строку — threshold 60 требует калибровки по данным
- P4: electronic vector tables (PdfPig lattice) — feasibility доказана в V4.3, реализация нет
- P5: broker/AppContainer интеграция — требует отдельного PR с зависимостью от #115
- P6: token-level serial scoring, corrupt jsonl emission fix (surrogate pairs)
- P7 acceptance покрыт частично: scenarios 1,2,5,9,11 verified; 3,4,6,7,8,10,12 + MCP нет
- Согласие PSM6/PSM7 одного движка не считается независимым подтверждением (по мандату)


## 2026-12-02 — V4.4 Row-Level Recognition (измеренный вердикт)

**Полный корпус 26 страниц / 1040 ячеек, симуляция над данными RowStripBench:**

| стратегия | exact | дельта |
|---|---:|---:|
| upstream corrected baseline | 945/1040 = 0.909 | — |
| rowstrip tb6 raw без selection | 578/1040 = 0.556 | -367 — сырой rowstrip непригоден напрямую |
| naive agreement voting | 857/1040 = 0.824 | -88 — подтверждённо катастрофично, отвергнуто |
| validity-only selection | 955/1040 = 0.918 | +10 |
| **type-aware + unanimity** | **971/1040 = 0.934** | **+26 нетто, ноль регрессий** |
| oracle ceiling | 1020/1040 = 0.981 | +75 — запас для будущих итераций |

Архитектура (evidence-ranked): полноширинные row strips из оригинального разрешения,
распознавание целиком tessdata fast/best x PSM 6/7, геометрическая сегментация слов по
x-overlap с границами колонок. Selection: колоночный type-inference, fold-agreement с
max-validity spelling, консенсус-override только при type-fit и не худшей validity,
unanimity-override для независимого кросс-движкового согласия. Overrides остаются
assumptions; agreements повышают corrections до confirmed.

Негативные результаты (не повторять): изолированные cell crops всех вариантов (V4.3),
white-padding, naive confidence comparison, naive agreement voting.

Серийные токены в truth корпуса: 494 (token-level recall — мандатная метрика, вайринг
в процессе). Остаточные классы ошибок: split-consensus digit confusion, garbage strips
на noise/skew страницах, bracket-артефакты линий таблицы (частично фильтруются validity).

Интеграция: DocumentStructureAnalyzer.RowRecognizers — production code path.

**Интеграционная верификация strict eval-structure (production pipeline, 4 tesseract voices):**
corrected positional P/R/F1 0.918 (955/1040 exact) против baseline 0.909 — верифицированное
улучшение +10 нетто ячеек, coverage 1.000, dim accuracy 26/26. Разрыв с симуляцией 0.934
объясним: интеграция использует 4 голоса tesseract без liteonnx-rowstrip 5-го голоса —
unanimity требует >=3 согласных, меньше голосов = меньше возможностей консенсуса.
Память 1613 MB peak (row recognition добавляет стоимость), p50 21.3s — профиль accurate,
не fast. 1 corrupt jsonl line — harness emission bug (surrogate pair), не pipeline.

## 2026-12-01 — восстановление исследования

- Создана публичная регистрация задачи: GitHub Issue #114.
- Ветка `research/native-ocr-windows`, base SHA `cacd595228363096a4ecc6f8da2c457344c333be`.
- Worktree использует sparse checkout: `research`, `.project`, `documentation/hub-assistant`.
- Свободное место после очистки неиспользуемых локальных LLM: около 22,4 ГБ.
- Активные пересечения: PR #107 (HUB Assistant), #112/#113 (OpenCode GUI/native titlebar) не редактируют `research/native-ocr`; конфликта путей нет.
- Важное расхождение: branch base содержит документы HUB Assistant, но не содержит позднее перенесённый `Hub.AgentTools`; интеграционный контракт фиксируем по архитектурным документам, не как по готовому коду в этой базе.

## Следующий шаг

Создать benchmark harness и генератор синтетического corpus, затем выполнить baseline Tesseract + Windows.Media.Ocr.

## Текущие ограничения

- Тестовая машина — Windows Server 2022, не типовой офисный клиент.
- Модели, corpus и benchmark output не коммитятся.
- Production и интеграционная ветка не изменяются.

## 2026-12-01 — harness и первые runtime-факты

- Создан и успешно собран `bench/OcrBench` (.NET 8 Windows): генератор синтетического corpus, Tesseract CLI runner, Windows.Media.Ocr runner, scorer CER/WER/expected fields.
- Создан `bench/RapidOcrBench` (.NET 8) и `bench/PaddleSharpBench` (.NET 8).
- Основной corpus: 100 синтетических страниц, deterministic seed 12345, 80 DEV / 20 HOLDOUT, категории memo/order/act/invoice/mixed/smallprint/two-column/rotated, DPI 150/200/300/600. Изображения и сырые результаты вне git.
- Smoke на 2 чистых 200dpi страницах (не итоговая метрика): Tesseract CER 0.029/WER 0.015/mean 1273 ms; Windows.Media.Ocr CER 0.049/WER 0.076/mean 150 ms; PaddleSharp CyrillicV5 CER 0.061/WER 0.056/mean 3872 ms. Smoke corpus имел ошибку expected-amount для order, исправлено до генерации основного corpus.
- Windows.Media.Ocr unpackaged .NET 8 console успешно работает на Windows Server 2022 при installed OCR capabilities ru-RU/en-US. Это не доказывает поддержку Windows 10/11 клиентов и AppContainer.
- RapidOCRSharpOnnx 1.4.0 + официальная `cyrillic_PP-OCRv5_mobile_rec` воспроизводимо падает `Index was outside the bounds of the array`: embedded dictionaries содержат только PP-OCRv6-sized словари (18708/6904), а v5 cyrillic model dictionary имеет 850 entries; custom dictionary API не обнаружен. Это blocking integration defect, не проблема сети/запуска.
- PaddleSharp 3.3.1 `LocalFullModels.CyrillicV5` реально работает offline на .NET 8/win64 и возвращает текст, координаты и confidence; smoke показал хороший русский текст, но путаницу `HB`→`НВ` в серийном номере и высокую стоимость CPU/time при 4 threads.

Полный последовательный benchmark 100 страниц запущен; результаты будут внесены отдельно после завершения.

## 2026-12-01 — RapidOCR lightweight path investigation

User priority: speed + small distribution. Findings:

- `RapidOCRSharpOnnx` 1.4.0 cannot do Cyrillic as shipped (v6-only dictionaries, no Cyrillic chars, IndexOutOfRange with official cyrillic v5 rec). Patch would require forking postprocessing, not just dictionary replacement — v6 uses CTC+NRTR multi-head decoder differing from v5.
- Discovered alternative official implementation `RapidOCRLib` 0.9.5 (same RapidOCRCSharp repo): configurable DetPath/ClsPath/RecPath — accepts arbitrary PP-OCR ONNX models including cyrillic v5. BUT it depends on Emgu.CV 4.12 (GPL v3/commercial dual license — incompatible with closed-source corporate distribution without paid license) and Emgu.CV.runtime.windows is large (~150+ MB), defeating the size requirement.
- Conclusion: the only truly lightweight (~30 MB) legal path is a thin custom ONNX adapter: Microsoft.ML.OnnxRuntime native (~12 MB win-x64) + PP-OCRv5 mobile cyrillic models (~14 MB) + SkiaSharp/image decode, implementing standard DB-det postprocess + CTC decode. This is a thin inference adapter over ready models, not a custom OCR engine. Alternative: check whether RapidOCRLib is a thin wrapper over Emgu only for image loading — if so, a small fork replacing Emgu.CV with SkiaSharp resolves both license and size.
- Next steps: (1) inspect RapidOCRLib source to estimate fork effort for Emgu→SkiaSharp replacement; (2) spike thin ONNX adapter if fork is messy; (3) validate Windows.Media.Ocr on client Windows 10/11 SKU as zero-size primary; (4) orientation correction experiment affects all engines.

- RapidOCRLib 0.9.5 probe with cyrillic PP-OCRv5: builds on net8.0, API is OcrLite with DetPath/ClsPath/RecPath/KeyDicPath + DetectAsync. Runtime FAILS in DbNet.GetTextBoxes (NullReferenceException) — the lib was written for older v2/v3-era det models and does not handle PP-OCRv5 det output. Confirms: no ready C# RapidOCR package runs cyrillic PP-OCRv5 today. The lightweight path requires a thin custom ONNX adapter (onnxruntime + standard DB postprocess + CTC decode, ~300-500 lines, no Emgu dependency) — this is the next experiment.


## 2026-12-01 — LiteOnnxBench: thin custom ONNX adapter WORKS

Built `bench/LiteOnnxBench`: Microsoft.ML.OnnxRuntime 1.24.4 + System.Drawing (GDI+, zero extra size) + manual bilinear/connected-components/CTC. No OpenCV/Emgu. ~460 lines.

**Deployment size x64: runtime 15.1 MB + models 13.3 MB = ~28.4 MB total** (vs PaddleSharp ~500 MB, Tesseract >100 MB, Windows OCR 0 MB).

Key implementation facts: rec input needs (x/255-0.5)/0.5 normalization despite inference.yml omitting it; BGR channel order; det imagenet normalization; cyrillic dict (850 chars) has NO space character.

100-page results (t4, maxside 960): **p50 648ms, p95 846ms, 93.5 pages/min, zero errors** — 6.6x faster than PaddleSharp MKL. RSS 660 MB (needs leak/plateau investigation). Accuracy: overall CER 0.326 / WER 0.871 — dominated by missing/false spaces, NOT character errors. Smoke visual check: perfect Cyrillic+Latin incl serial `SN-HB-260000/10`. Plain CER 0.221 (spaces ~15% of chars dominate); tables 0.232; orientation 90/180 fails like all engines (0.972). number 0.74 / date 0.89 / amount 0.82 / serial 0.25 — serial hurt by false space insertion inside digit groups (`SN-.../1 0`).

Space recovery is THE open problem: fixed-width gap threshold cannot separate letter/word gaps in proportional fonts (verified 0.18 splits letters, 0.42 misses spaces). Proper fixes to try: adaptive per-line threshold from gap distribution, word-level detection granularity, or post-CTC language-model resegmentation. Next iteration should also try: orientation stage, memory plateau analysis, det box unclip quality on tables.

## 2026-12-01 — homoglyph root cause + fix, liteonnx v3

ROOT CAUSE of serial failures identified: NOT spaces — the cyrillic rec model outputs Cyrillic homoglyphs (Н/В) for visually-identical Latin letters (H/B), same disease as PaddleSharp. This is inherent to the cyrillic-trained model. Fixed with context-aware postprocessing: tokens containing both digits and ASCII letters get homoglyphs normalized to Latin. Result on 100 pages: serial accuracy 0.25 -> 0.63. Remaining serial failures: spacing noise inside digit groups and occasional detection splits.

liteonnx v3 final: cer 0.333 / wer 0.866 (both dominated by the space problem, not character quality), p50 661ms, 91.4 ppm, 0 errors, serial 0.63, number 0.74, date 0.89, amount 0.83. Space-gap thresholds: fixed values fail both ways (0.18 splits letters, 0.42 misses spaces); median-adaptive also fails — distributions genuinely overlap in proportional fonts. Next candidates: word-level detection granularity (split crops at natural gaps, join with spaces), or lightweight language-model respacing, or training-free CTC timestep-gap analysis.

Engineering conclusion: the lightweight neural path is PROVEN viable (28 MB, 91 ppm, correct Cyrillic+Latin). Production-critical exact fields are recoverable via field-aware postprocessing. The space problem is a readability/search issue, not a character-accuracy issue — acceptable for LLM consumption in many scenarios, but needs solving for searchable PDF use.

## 2026-12-01 — PDF pipeline works + timestep spacing breakthrough

PdfPipelineBench built: PdfPig (text-layer detect/extract) + PDFtoImage/PDFium (render 200dpi) + LiteOnnx OCR for scan pages. End-to-end proof: text PDF = 1 ms/page perfect extraction; scan PDF = ~1 s/page OCR. Text-layer-first architecture confirmed as the biggest win: most printed contracts never need OCR.

SPACE PROBLEM breakthrough: CTC timestep-gap analysis (median emission-step diff x1.7) instead of pixel projection. v4 full-100 results: cer 0.304 / wer 0.797 (from 0.333/0.866), number 0.92 (from 0.74), date 0.91, amount 0.83, serial 0.74 (from 0.63), p50 649 ms, 0 errors. med*1.4 over-splits wide chars; med*1.7 conservative but effective. Still imperfect — proper fix would be word-level decoding or LM respacing.

zavora-ai/mcp-pdf assessed: pure Rust single binary 17 MB, zero system deps, 57 tools, local-first — architecturally fits constraints (unlike all Python MCPs). BUT: 3 stars/very immature, extraction-focused (explicitly no OCR/Tesseract — scans not covered), Cyrillic extraction quality of pdf_oxide unverified, license/maintenance audit pending. Possible role: text-layer/structure/PDF-manipulation layer complementing liteonnx for scans. Needs spike: Cyrillic contract text extraction test before any reliance.

## 2026-12-01 — dictionary respacing breakthrough (v5)

WordRespacer: DP word segmentation against frequency dictionaries (ru 393k wordforms + en 50k, FrequencyWords corpus pruned at count>=5). NEVER alters characters — only inserts spaces; digit-containing tokens never split; known dictionary words never split. Calibration: unknown word cost 10+1.8/char, dict cost -ln(c/total) capped at 11, boundary penalty 1.0. RawText preserved separately from corrected Text per user requirement.

v5 full-100 results vs v4: cer 0.284 (was 0.304), WER 0.626 (was 0.797), p50 645ms unchanged, num 0.92 / date 0.91 / amount 0.83 / serial 0.74 — critical fields unchanged (respacer is safe by construction). Remaining WER concentrated in: orientation pages (still garbage), two-column reading order, residual glued cases (single-letter pieces blocked by design, typos), punctuation-adjacent tokens.

Hub.AgentTools contract analysis recorded in MCP_INTEGRATION.md: read_pages is a fail-closed stub awaiting bounded PDF integration — exact fit for our pipeline.

## 2026-12-01 — orientation correction (v6/v7)

Lazy orientation probing: normal recognition first; only if dictionary-validity score < 0.28 (few real words = probably rotated), probe 90/180/270 via Bitmap.RotateFlip and keep best-scoring orientation, early-exit at validity >= 0.5. Straight pages unaffected, rotated pages pay up to 4x but recover completely.

Error analysis showed: plain text 0.82-0.93 charsim after respacing; residual error mass = tables (25pp, 0.54-0.60), two-column (10pp, 0.31), skewed scans (10pp, 0.35), hard rotations (8pp, ~0.00 before fix).

v6 (probe threshold 0.45): num 1.0, date 1.0, amount 0.88, serial 0.80, cer 0.225 — but p50 1097ms (too many pages probed). v7 (threshold 0.28): num 0.99, date 0.99, amount 0.88, serial 0.80, cer 0.234, wer 0.598, p50 816ms, 57 ppm. Adopted v7 config. Speed recovery vs quality is threshold-tunable; production choice needs per-category validation on real scans. Next: two-column reading order, table structure, skew (small-angle) deskew — skew is NOT covered by 90-degree rotations.

## 2026-12-01 — speed scaling + parallel recognition (v9-v12)

v9 parallel crop recognition (rec intra-op 1 thread, crops parallel; det keeps threads): 659ms, same quality (deterministic per crop).
v8 column-ordering lesson: naive vertical-gap column split destroys tables (cells look like columns). Guard added: split only when median box width > 45% of column width (prose-like). Tables keep row order. Two-column pages still unsolved — root cause is detection merging text across the column gutter into single wide boxes; layout post-processing cannot split them. Needs detection-level or crop-splitting solution.
v10 det maxSide 768 (from 960): STRICT WIN — 586ms/78ppm, num 1.0, date 1.0, serial 0.88 (up from 0.80!). Smaller det input reduces box fragmentation.
v11 det 640: 499ms/101ppm, cer 0.222 — but serial 0.69 (unacceptable for inventory docs). 768 adopted as default (runtime-tunable via --maxside).
v12 parallel orientation probes: 555ms/79ppm, num 1.0, date 1.0, amount 0.85, serial 0.88, cer 0.227, wer 0.595.
Remaining quality mass: tables (25pp charsim 0.54-0.60) biggest, two-column (10pp 0.31), skew (10pp 0.35). Next: table structure diagnosis, skew deskew, memory arena tuning (RSS plateau ~660MB unverified).

## 2026-12-01 — row assembly + crop padding (v13/v14)

Root causes found in table diagnosis: (1) cells of the same visual row emitted as separate lines — rows broken; (2) tight DB boxes clip edge glyphs (leading digit lost: 15568 -> 5568). Fixes: AssembleRows joins same-row boxes with spaces (row if vertical-center within 0.55*height); crop padding horizontal only 3px/1px vertical (proportional padding REGRESSED — neighboring cells bleed into crops: num dropped to 0.96, serial 0.81 in v13).
v14 final: cer 0.228, wer 0.588, p50 544ms, 81ppm, num 1.0, date 1.0, amount 0.87, serial 0.82. Per-category charsim vs v12: act-table +0.036 (0.685), order +0.032, mixed-tech +0.024, two-column +0.037. Serial exact-match noisy (few instances per page). Next: skew deskew (rotated category still 0.35 — small angles not covered by 90-degree probes), two-column detection merging, memory arena.


## 2026-12-01 — two-column fixed (v18): CER 0.177

Column root cause finally identified by inspecting raw boxes: detector does NOT merge columns — boxes are cleanly separated, but coverage-based gutter detection was defeated by spanning titles. Fix: left-edge histogram analysis (titles are single votes), separator at end of empty left-edge band, assignment by box left edge. v18: cer 0.177 (from 0.21), wer 0.55, 611ms/93.5ppm, num 1.0, date 1.0, amount 0.88, serial 0.85. SplitAtGutters (v17) neutral but harmless — kept for merged-cell cases. Remaining weak: rotated/skew 0.22 (needs proper deskew), invoice-table 0.53, smallprint 0.67.



## 2026-12-01 — margin-protected probing (v19): best overall

Parallel probe selection accepted any strictly-better rotation — noise flipped straight low-validity pages (memo 0.9 -> 0.83 regression in v16). Fix: rotation accepted only when score beats rotation-0 by +0.15 margin. v19: cer 0.170, wer 0.545, 571ms/99.8ppm, num 1.0, date 1.0, amount 0.90, serial 0.85 — best on every metric simultaneously. Session progress v3->v19: cer 0.333->0.170, wer 0.866->0.545, num 0.74->1.0, date 0.89->1.0, serial 0.63->0.85, speed 661->571ms. Remaining: invoice-table 0.53, rotated/skew 0.25, smallprint 0.67, two-column 0.46 (improved but imperfect — interleaving inside rows).



## 2026-12-01 — CRITICAL: GDI+ race silently killed 13% of pages (v21 fix)

Parallel orientation probes cloned Bitmap concurrently — GDI+ throws "Object is currently in use elsewhere", 13/100 pages returned EMPTY with exitcode -1. Metrics were paradoxically flattered: empty output penalizes less in edit-distance than imperfect text. Fix: clones created sequentially before parallel probing. v21: 0 empty pages; per-category strict improvement everywhere: order 0.789->0.932, smallprint 0.673->0.812, rotated 0.220->0.346, two-column 0.458->0.578, memo 0.831->0.900, invoice-table 0.564->0.607, mixed-tech 0.940. num 1.0, date 1.0. Speed 80ppm — true cost of probing now visible (was hidden by crashes). Aggregate cer/wer incomparable across the fix due to the empty-page distortion. LESSON: track error count + per-category charsims, not just aggregate CER/WER.



## 2026-12-01 — Deskew properly fixed: rotated 0.346 -> 0.910, CER 0.106 (v22)

Root causes of the earlier deskew regression, both fixed: (1) estimator reads inverted sign — validated on synthetic rotations of known angles, correction must apply the estimate itself, not its negation; (2) nearest-neighbor rotation destroyed thin strokes — replaced with bilinear + Parallel.For over rows. Re-enabled at threshold |angle| >= 0.8 deg. v22 full bench: cer=0.106 wer=0.473 p50=581ms ppm=77 num=1.0 date=1.0 amount=0.99 serial=0.83. Categories: rotated 0.910, mixed-tech 0.940, order 0.932, memo 0.900, smallprint 0.810, act-table 0.750, invoice-table 0.607, two-column 0.581. Weakest remaining: two-column and invoice-table.



## 2026-12-01 — v24: CER 0.098, WER 0.392, 80 ppm. Boundary spaces + en-90k dictionary

1. en.txt replaced: 50k -> 89,762 words from Norvig count_1w (threshold 120k occurrences) — "interleaved" etc now covered.
2. Insertion-only boundary spaces in RespaceLine: alpha<->digit transitions and letter-punct-letter. CRITICAL refinement after measured regression: the split requires the letter-run to be a known dictionary word of length >= 3, otherwise product codes get destroyed (CF252A -> CF 252 A measured at -0.10 on invoice pages). With the guard: tables recovered to best-ever act-table 0.762, invoice-table 0.614.
3. Distribution footprint measured honestly: framework-dependent publish 15.8 MB (onnxruntime.dll 14.2 dominates) + models 13.9 MB + wordlists 9.7 MB raw (gzip ratio 0.30 -> ~3 MB compressed) = ~32-39 MB incremental on the existing .NET 8 Hub.AgentTools process. The 89.7 MB self-contained number is irrelevant — runtime is shared with the host.
4. MEMORY PROBLEM: peak working set 2.65 GB during benchmark — unacceptable. Suspects: onnxruntime arena, per-row tensor allocations in parallel recognition, rotation probe clones. Must fix before integration.
Categories v24: mixed-tech 0.964, order 0.948, rotated 0.931, memo 0.922, smallprint 0.797, act-table 0.762, invoice-table 0.614, two-column 0.604.



## 2026-12-01 — Memory investigation + partial fix (v25/v26)

Root cause chain established by measurement: (1) pure onnxruntime inference is innocent — 1500 fixed-shape runs flat at 70 MB, variable shapes stable at 92 MB; (2) the bloat is MANAGED memory — GC.GetGCMemoryInfo shows committed tracks live; .NET GC accumulates garbage to multi-GB when system RAM is plentiful before collecting; LOH fragmentation prevents decommit; (3) GCHeapHardLimit 640MB causes genuine OOM under 4x parallel — in-flight allocations per concurrent page are real. Fixes applied: zero-copy tensor decode (probs/logits ToArray copies eliminated — up to 3.3 MB/page and 0.5 MB/row of LOH churn), custom ArrayPools for page-size arrays (Shared pool drops >1MB arrays!), thread-local grow-only row buffers, row parallelism capped at 3, pool arrays-per-bucket capped at 3. Result under aggressive harness (4 parallel page-tasks x 20 pages): peak halved 3.0->1.55 GB and plateaued. Production profile (sequential pages) ~500-900 MB steady. NOT fully solved but bounded; remaining lever: page-level concurrency limits in the host.
ALSO FIXED: nondeterministic orientation probing — ConcurrentBag order decided winner by timing; now deterministic max-score probe. Explains v24 vs v25 accuracy drift (cer 0.098 vs 0.104) — 49/100 pages differed run-to-run on rotation margin decisions.
PDF_LIBS.md: verdict recorded — PDFsharp 6.2.4 (MIT, pin exact version) for create/merge/split/rotate/forms/watermark; qpdf optional repair CLI; MuPDF/iText AGPL rejected.



## 2026-12-01 — v26 checkpoint + per-page PDF decision logic

v26 full bench (deterministic probing): cer=0.104 wer=0.406 p50=649ms ppm=72.7 num=1.0 date=1.0 amount=0.98 serial=0.82. DEV charsim 0.810 / HOLDOUT 0.770 — generalization confirmed. Categories: mixed-tech 0.965, order 0.948, rotated 0.930, memo 0.922, smallprint 0.797, act-table 0.699, two-column 0.605, invoice-table 0.558. NOTE: v24 cer=0.098 was measured with nondeterministic probing — favorable noise; deterministic reproducible baseline is ~0.10.

PdfPipelineBench: per-page decision matrix implemented and validated end-to-end. Text PDF pages extract in 0-2ms (never OCRed), scans OCRed. Decision inputs: nativeChars, dictionary-validity of native layer (damaged-layer detection), image-coverage fraction. Methods: text-layer / ocr / text-layer+ocr (electronic text + scanned tables). Metadata per page: page number, source, validity, coverage, warnings, OCR line coordinates in render dpi.

REMAINING priorities: (1) invoice-table 0.558 — structural table recognition; (2) two-column 0.605 — residual interleaving; (3) speed vs memory tradeoff of row-parallelism cap (72ppm now vs 80 before); (4) Hub.AgentTools adapter — the integration deliverable; (5) OfficeAgent.NET runtime tests; (6) weak-CPU / cold-start measurements.



## 2026-12-01 — homoglyph model-codes + len2 revert (v27/v28)

1. FixSerialHomoglyphs extended: tokens where ALL letters are uppercase-homoglyph-set members + digits convert to latin (CF251A restored; KABEL-251 with non-homoglyph letters untouched — verified by direct harness test). Limitation: OCR sometimes emits cyrillic chars OUTSIDE the homoglyph set for latin codes — unconvertible without risky guessing.
2. len-2 dictionary boundary splits — MEASURED REGRESSION on tables (act-table -0.012, invoice -0.010): autocorrection divergence from ground-truth typography. Reverted to len>=3.


## Stage 1 — benchmark methodology repaired (V2 hardening program)

Scorer defects fixed in bench/OcrBench/Program.cs:
- corpus is the denominator: every corpus page scored, missing/error/duplicate rows counted as failures (before: silently absent);
- failures included in quality metrics (CER/WER=1);
- substring matching replaced with exact whitespace-flexible sequence match with digit boundaries — 19272 inside 3192721 is a miss, fragmented «19272, 00» is a hit;
- pages without an expected field excluded from denominator, reported as pagesWithField coverage;
- precision/recall/F1 per field type with consistent digit-boundary candidate counting;
- splits: dev/validation/holdout reported separately.

Honest re-measurement of v28 results (same OCR output, corrected scoring):
- numbers recall 0.996, dates recall 1.0, amounts recall 0.947, serials recall 0.85;
- CER 0.104 / WER 0.406 unchanged (edit-distance metrics were already honest);
- dev cer 0.101, validation cer 0.103, holdout cer 0.112 — no holdout overfitting gap in CER terms;
- old 'accuracy' numbers (1.00/1.00/0.98/0.82) were substring-inflated; serials real recall 0.85 confirms.
- precision values are candidate-density dependent (numeric-heavy docs) and mainly informational; recall is the accuracy signal.


## Stage 2 partial — PDF pipeline hardening (in progress)

Fixed:
- temp-file collisions: per-run GUID dir (pdfpipe-<guid>), verified cleanup before=0/after=0;
- guaranteed cleanup: try/finally recursive delete on exceptions/cancellation;
- Base64 copy eliminated: PDFtoImage byte[] overload — halves transient PDF memory;
- orientation tie-break deterministic: rotation index, equal scores resolve to smallest rotation;
- coordinate metadata: pageWidthPt/pageHeightPt/pageRotation/coordScale emitted for inverse mapping.

Remaining honestly open:
- OCR coordinates still in processed-image space — engine-internal orientation/deskew transform not yet exposed for full inverse mapping;
- scan-region OCR is still full-page, not region-clipped;
- corrupted/short text-layer handling exists (dictionary-validity) but needs adversarial tests.


## Stage 2 completed core + Stage 3 started — limits

Inverse coordinate transforms: OcrPageTransform (orientation/skew/dims) + InverseMap;
PdfPipeline emits xPdf/yPdf in PDF points bottom-left origin — verified in-bounds on A4.
Stage 3 limits: PDF <=100MB, pages hard cap 500, pixel-bomb guard (100MP/600MB RGB),
int-overflow-safe buffer sizing. Corrupted PDF: clean error, temp cleanup verified on exception.


## Stage 3 continued — pool sanitization + global inference limit

Pooled byte/float buffers zeroed on Return (sensitive document content never lingers
in reused memory). Global SemaphoreSlim(4) bounds concurrent native ONNX inferences
across all nested parallel loops (probes x rows x pages). Correctness verified:
identical output chars before/after. Memory impact of global limit NOT yet measured —
needs sequential 40-page harness run.


## Stage 3 memory breakthrough — measured decomposition (sequential 100 pages)

Direct-dll measurement methodology (previous dotnet-run measured the launcher, not the app):
- baseline (arena on, no page GC): peak 2799 MB, monotonic growth 500→2600 — NO plateau;
- per-page aggressive GC (OCR_PAGE_GC=1): peak 2131, floor ~650-700, managed retained flat 235 MB;
- arena disabled (OCR_DISABLE_ARENA=1) + page GC: floor ~350-370 MB SUSTAINED, peak spikes from probing pages;
- speed cost of arena-off: p50 781→830 ms (+6%), p95 1353→1411 (+4%).

Conclusions: (1) onnxruntime CPU arena is the native memory floor — retains every warmed shape
forever; disabling it halves memory for +6% time; (2) managed side is flat 235 MB (pools +
thread-local grow-only buffers); (3) per-page full compacting GC is a legitimate batch-worker
pattern (~10-30 ms vs ~800 ms/page). Target 300-500 MB sequential ACHIEVED in arena-off+GC config.

Bug found by measurement: 9 rotated pages failed with GDI+ «Parameter is not valid» — transform
patch read disposed clone dimensions; fixed (computed from rotation index), verified errors=0/100.


## Stage 4 progress — v30 measured improvements

- punctuation spacing (letter-comma-letter glue): WER 0.407→0.362, CER 0.101→0.097;
- homoglyph segment restoration + Ф→F mapping: CF251A/CF254A verified fully Latin in output
  (was Cyrillic СФ); segment approach restores model codes inside glued tokens while КАБЕЛЬ-251
  stays untouched (Б/Л/Ь break segments);
- serials recall unchanged 0.85 — residual misses are rotated/smallprint recognition quality
  (digit dropout, absent lines), NOT postprocessing; needs accuracy work not regex;
- errors=0/100 across full corpus (disposed-bitmap fix verified);
- defaults flipped: arena OFF + per-page GC are now default (memory-safe worker config),
  OCR_ENABLE_ARENA=1 / OCR_PAGE_GC=0 opt out.


## Stage 4 — adaptive detection resolution (v33, best result)

Evidence chain: ms1280 helped tables (+0.13/+0.20) but hurt memo/order (-0.08) via giant glued
tokens; root cause one: respacer 60-char bail — raised to 200 (WER 0.362→0.324 even at ms768);
root cause two: tables need detection resolution plain docs do not. Calibration: table pages
produce 43-45 lines/page vs 9-13 plain — clean density separation. Adaptive: detect at 768,
re-detect at 1280 only when ReadingOrder count >= 25.

v33 measured (100 pages, corrected methodology):
- CER 0.087, WER 0.323 — best ever; numbers 1.0, dates 1.0, amounts 0.988, serials 0.85;
- act-table 0.62→0.75, invoice-table 0.57→0.76; memo/order/rotated/smallprint EXACTLY flat (+0.000);
- speed p50 731 ms (faster than v30 baseline), p95 1777 (tables pay double detection);
- dev/validation CER 0.085/0.086 — no split overfitting.

Architectural finding for stage 5: no read_pages or document-tool contract exists anywhere in
the integration lineage — adapter is greenfield, must follow OpenCodePipeBroker patterns;
Hub.AgentIsolation already provides AgentIsolationLimits (memory/process/time) + AppContainer
+ WindowsJobObject — the worker must fit these contracts rather than invent new ones.


## Stage 4 — structural table extraction implemented

ExtractTable: visual row grouping + x-start clustering (support>=25% rows) + nearest-column
cell assignment with coordinate binding. Verified on dev-003 invoice: 13x8 grid, row cells
properly aligned [1, Кабель, CF251A, cable-1, 2, 1286,00, 2572,00]. Non-table pages correctly
return null (memo/order/smallprint/two-column/rotated). Known noise: stray single-char cells
in spurious columns, model codes span column boundary — refinement pending.


## Stage 5 started — Hub.Documents.Ocr library extracted

src/Hub.Documents.Ocr: net8.0 classlib (OnnxRuntime 1.24.4, System.Drawing.Common 8.0.10 —
same pinned versions as bench). LiteOcrEngine, OcrLineRecord, OcrPageTransform, WordRespacer,
TableExtractor/TableGrid/TableCell moved out of bench harness. Both benches (LiteOnnxBench,
PdfPipelineBench) reference the library as consumers — no duplication. Verified: library-powered
bench recognizes 6/6 pages identical output. Remaining: Hub.Documents.Pdf extraction,
Hub.Documents.Worker skeleton fitted to Hub.AgentIsolation contracts, tests project.


## Stage 5 continued — Hub.Documents.Pdf + Hub.Documents.Worker

Hub.Documents.Pdf: PdfDocumentProcessor with PdfPipelineOptions — decision matrix, hard limits
(100MB/500 pages/pixel-bomb), per-call GUID temp dir, eager evaluation (no lazy-yield cleanup
hazard), inverse-mapped PDF-point coordinates, table extraction. No PdfSharp dependency in the
library (PdfPig+PDFtoImage only); PDFsharp 6.2.4 MIT pinned only for test generation.

Hub.Documents.Worker: single-invocation batch exe (--pdf/--image --models --out), exit codes
2/3/4 for args/limits/failure, document text strictly untrusted data. Verified end-to-end:
scan PDF 2 pages, PDF-point coordinates match reference (xPdf 205.22, yPdf 790.61).
Fits Hub.AgentIsolation IsolatedProcess+AgentIsolationLimits model — no new broker/MCP needed.


## Stage 6 partial — tests, manifest, extraction validation

Hub.Documents.Tests: 8/8 xunit tests pass — inverse coordinate transforms (identity, 90/180/270
round-trip vs GDI+ forward mapping, skew inverse) and table extraction (prose=null, grid cells
with coordinate binding, few-lines=null). One test-self bug found and fixed during TDD cycle.
MANIFEST.json: SHA256 for all 8 model/dictionary files + license audit (OnnxRuntime MIT,
PdfPig/PDFtoImage Apache/MIT, PDFsharpCore note — last MIT original is 6.2.4).
Extraction validation: v34 full benchmark through library = byte-identical metrics to v33
(CER 0.087, WER 0.323, all recalls equal) — refactoring regression-free.


## Stage 3 final memory measurement (default config: arena-off + page-GC)

Sequential 40 pages: sustained floor ~288-292 MB (within 300-500 target), peak spike 713 MB
on orientation-probing pages (4 parallel clones). Peak spikes remain above target — candidate
mitigations: sequential probing under memory pressure, clone-free rotation. Documented honestly.
Absolute paths eliminated from bench runners (gen-test --images parameter).


## Stage 6 partial — Windows CI

research-native-ocr.yml: windows-latest, dotnet 8, locked-mode restore, build all four
Hub.Documents projects, xunit test run. Scoped to research/native-ocr paths only —
does not interfere with any production pipeline.


## Stage 5/6 final artifacts

ADAPTER_DESIGN.md: read_pages contract design within Hub.AgentIsolation patterns — verified
greenfield (no existing document contracts), single-invocation worker protocol, isolation
profile, backward compatibility, open questions. NOT implemented, no production wiring.
Cold start: ~2.8 s end-to-end per document invocation (dotnet host + model init + 1 page).
Adversarial tests: 13/13 xunit pass — oversized/corrupted/truncated PDF rejection, temp
cleanup after failure, cancellation, all validated model-free in CI-compatible form.


## V3.0 batch 1 — review-driven corrections

ADAPTER_DESIGN corrected: read_pages EXISTS in base branch (Hub.AgentTools/Documents) with
workspace authorization, BoundedPdfFilterProvider, fail-closed needs_ocr warning. CCITT scans
structurally rejected in-proc — isolated worker is the designed OCR path. No new MCP.
Defects fixed with tests: mixed-PDF duplication (scan-region OCR, 9 dup lines dropped verified
end-to-end), RawText/CorrectedText plumbed to worker output, size check before ReadAllBytes and
model load, hard limits clamped against caller/CLI bypass (6 ceilings), cancellation test now
valid-document + exact OperationCanceledException, four-corner inverse mapping incl 90/270 w/h
swap + PDF page rotation to user space (3 geometry tests), SHA256 manifest verification before
load (5 integrity tests), rotation clones try/finally disposal, per-page error isolation with
IsPartial marking + worker exit code 5 for partial results. PdfPipelineBench rewritten thin
over production library — duplication eliminated. Tests 25/25 pass.


## V3.1 memory investigation — elimination experiments (threads=1, 40 pages corpus-main)

Peaks 570-607 MB persist with EACH of these disabled independently: orientation probing
(593), adaptive 1280 detection (607), row parallelism 1 (571). Sequential probing +
double-copy removal gave 696->596. Conclusion: peak is structural to base pipeline —
hypothesis now native heap retention (freed memory stays committed, no trimming without
memory pressure) vs transient concurrency. endWs measurement will discriminate.
Verified wins regardless: in-memory rendering (temp PNG eliminated, output identical
570/501 chars), lazy engine factory (text-only PDF 877 ms vs 2800 ms cold — models never
load for electronic documents), row parallelism configurable HUB_OCR_ROWPAR.


## V3.1 memory root cause and state

ROOT CAUSE FOUND: detection pooled arrays (16+ MB/page, x2 adaptive) were never returned
to the pool — empty finally — pure LOH churn inflating managed heap to ~250 MB (memdiag
instrumentation evidence: gc=247 at peak probe). Fixed with proper returns in finally.
Pool buckets tightened 2->1, early return of dead resize buffer.
RESULTS (threads=1, 40 pages corpus-main, peak WS): baseline-after-fixes 615 -> 564 -> 559.
Program-wide peak trajectory: 2799 -> ~560 MB (5x). 500 MB target NOT fully met — residual
peak is structural: ONNX session baseline ~200 MB + per-page concurrent working set +
native inference transients. GCConserveMemory=9: endWs 188 vs 542 — major resting-state
win, no peak effect; recommended worker environment. Accuracy regression-free: 40/40
pages byte-identical to pre-change baseline. Recommendation: Job Object limit 768 MB-1 GB
until tiled detection or smaller-model investigation happens.


## 2026-03-13 session 3 — V3.2 table metrics + soak verification

### Cell-level table metrics (new infrastructure)

Corpus generator now emits structured ground truth per table page: tableRows
(rows x cols cell matrix) + tableColumnFractions (width fractions used for drawing).
Analyzer table-metrics.py computes: cell exact recall, fragment-tolerant best-CER,
row coherence (>=80% cells in one extracted row), x-based column assignment
(upright pages only).

HONEST BASELINE on corpus-main-v3 (100 pages, 26 table pages, 962 truth cells),
results v34:
- cell exact recall: 0.723
- cell mean best-CER: 0.062 fragment-tolerant (content quality GOOD)
- row coherence: 0.707
- column assignment x-based: 0.338 (STRUCTURAL WEAKNESS)

Root cause identified by inspection: item-name text with internal spaces
('CF251A / cable-1') fragments into 3-4 separate 'columns' (c1,c2,c4), inflating
the grid to 8 cols vs 5 truth — numeric columns shift right and column-index
matching collapses. Numeric values themselves extract correctly (visible in raw
cells: qty/price/amount consistently at c5/c6/c7). Non-table header lines also
enter the grid rows (r1/r2 are document header, not table). Fix direction:
gap-consistency column detection (structural gaps repeat across rows, intra-cell
gaps do not) or word-level reassembly inside wide columns.

### Soak tests (worker process, soak-100.pdf = 100 scan pages, 5.9 MB)

- single worker: peak 791 MB, second-half growth -2 MB (NO monotonic growth),
  113 s elapsed
- 3 parallel workers: peaks 716/771/766 MB each, second-half growth
  -117/-98/-184 MB (memory SHRINKS over time — no leak), 155 s each
- PDF pipeline peak (~790) exceeds bench peak (~560) by ~230 MB: PDF rendering
  adds in-memory image buffers per page
- capacity planning data point: 3 concurrent workers ~2.3 GB combined peak

### Commits

- 62569aae local -> 326c4b43 remote snapshot: cell-level ground truth in generator


## Unified re-scoring of ALL versions (fixed scorer, corpus-main-v3)

Mandate item: previous versions re-evaluated with the corrected scorer
(subset-population fix, empty=fail, exact field matching). Full table in
artifacts rescore/rescore-table.json. Key trajectory:

| version | coverage | CER | WER | num | date | amt | ser | errors |
|---|---|---|---|---|---|---|---|---|
| v2 | 0.96 | 0.325 | 0.864 | 0.82 | 0.91 | 0.90 | 0.26 | 0 |
| v6 | 1.00 | 0.225 | 0.593 | 0.85 | 1.00 | 0.95 | 0.80 | 0 |
| v15 | 0.88 | 0.331 | 0.635 | 0.75 | 0.88 | 0.86 | 0.72 | 12 (!) |
| v21 | 1.00 | 0.177 | 0.525 | 1.00 | 1.00 | 0.92 | 0.83 | 0 |
| v24 | 1.00 | 0.098 | 0.392 | 1.00 | 1.00 | 0.97 | 0.84 | 0 |
| v28 | 1.00 | 0.104 | 0.406 | 1.00 | 1.00 | 0.95 | 0.85 | 0 |
| v33 | 1.00 | 0.087 | 0.323 | 1.00 | 1.00 | 0.99 | 0.85 | 0 |
| v34 | 1.00 | 0.087 | 0.323 | 1.00 | 1.00 | 0.99 | 0.85 | 0 |

Exposed by fixed scorer: v15-v20 had 12-13 page ERRORS with coverage 0.87-0.88 —
failures the old methodology hid. Coverage 1.0 with zero errors only since v21.
Program-wide honest progression: CER 0.325->0.087 (3.7x), WER 0.864->0.323,
numbers 0.82->1.00, serials 0.26->0.85 (plateau since v28).

## V4.1 hybrid implementation (HEAD 7573b532, snapshot e3c9651e)

Hub.Documents.Structure library implemented on net8: DocumentStructureAnalyzer
wrapping vendored EasyOcrSharp PP-StructureV3 (layout + SLANet + reading order),
TableHtmlMatrix parser, HomoglyphCorrector (mirrors validated python reference —
mixed-script tokens unified toward latin).

End-to-end verification on 26 corpus table pages (net8, StructVerify harness):
- dim accuracy: 26/26 (Hub v34 own algorithm: 0/26)
- raw cell positional exact: 0.740; homoglyph-corrected: 0.838
- p50 5.7s, p95 9.3s per page (structure analysis, no cell re-recognition yet)
- peak working set 6.0GB over sequential 26-page run; memory profile analysis:
  pages of same dpi stay flat (no leak), peaks driven by max dpi (600dpi pages
  push 4.6GB -> 6.3GB). Mitigation path: cap analysis dpi, native arenas retain
  memory by design. Not a per-page leak.
- 9 automatic tests (homoglyph corrector, matrix parser) all passing.

Vendored upstream: research/native-ocr/ext/EasyOcrSharp at upstream 6d32e705
with net8 patches (System.Threading.Lock shim, OrderedDictionary exclusion,
GetMiniBox overload fix), provenance in ext/EasyOcrSharp/PROVENANCE.md.

Open items for hybrid completion:
- cell re-recognition via Hub pipeline (corrected 0.838 -> target higher using
  Hub recognizer on cell crops with dictionary correction)
- dpi capping experiment for memory
- offline verification with network blocked, license audit per-file finalization
- Tesseract structural comparison, PaddleSharp TableRecognizer benchmark

## V4.1 numeric cell correction (HEAD 6034f2b6)

Error taxonomy of the 168 residual cell errors measured: numeric_shape 23%,
numeric_other 19%, text_residual 48%, len_mismatch 11%. Implemented
NumericCellCorrector (column-aware digit-shape substitution, all-or-nothing
mapping to protect genuine text). Verified end-to-end: corrected positional
exact 0.838 -> 0.875 (+38 cells = exactly the predicted numeric_shape class).
13/13 automatic tests passing. Distribution measured: structure-critical models
151.7 MB (PP-DocLayoutV3 123.9 dominates, minification target), incremental
cost over existing OCR distribution ~131 MB, onnxruntime native 33.4 MB.
Offline enforcement verified both directions (works with pre-provisioned cache,
OfflineModelMissingException with empty cache — zero network path possible).

## V4.3 — Multi-engine OCR & document integration (in progress)

### P0 — scoring methodology fixed (commit 5bc9d613)
eval-structure.py v2: manifest-driven expected set, missing pages/tables/cells cost recall,
extra cells cost precision, duplicates/corrupted JSONL fail the run, coverage + positional
P/R/F1. Validated both directions (half-pages → coverage 0.5/recall drop; truncation/extras
penalized; corruption exit 1). Baselines recomputed — V4.2 conclusions hold on complete runs.

### P5 partial — TableHtmlMatrix rewrite (commit cb436e7d)
HTML entities (named+numeric), colspan/rowspan occupancy-grid expansion with span metadata
(ParseDetailed), multiline whitespace collapsing. 48/48 tests.
Cell coordinates always populate when upstream provides them (commit ae6361ab) —
independent of re-recognition; cellbounds-matrix-mismatch/cellbounds-missing explicit warnings.

### P1 — Tesseract backend (commit ae6361ab)
Hub.Documents.Ocr.Tesseract: in-process native API (TesseractOCR 5.5.5), PSM 3/4/6/7/8/11/13,
TSV word positions. tessdata-fast + tessdata-best provisioned offline (rus+eng both).
Decisive cell-engine comparison experiment running (26 pages × variants matrix):
- preliminary single-page evidence: tight crops lose first glyphs cross-engine («Картридж»→«ртридж»)
  — SLANet CellBounds cut inside text geometrically; white-padding refuted as fix;
  rowstrip recognition reads full text correctly (context matters)
- tess-best cyrillicizes latin codes («CF251A»→«СЕ251А») — homoglyph layer mandatory for judging
- corpus fact: ZERO pure serial cells — serials live inside composite cells (156/1040);
  serial recall must be measured token-level

### P6 — worker profiles (commit 15c9770d)
--profile fast/standard/structure/accurate/auto in Hub.Documents.Worker; backward-compatible
default. accurate = structure + adaptive cell re-recognition (liteonnx primary, tesseract
fallback) with hard budget (--maxcellruns) and --timeout cancellation. Verified end-to-end:
40/40 cells with coordinates, budget honored. PDF-structure path = documented gap
(PdfDocumentProcessor doesn't expose renders).

### Open for V4.3 continuation
- P2 selection logic — pending celleng experiment data
- P4 vector table extraction (PdfPig lines/rects) — camelot test PDFs available in ext-engines
- P7 broker/AppContainer integration — cross-repo (HUB-IT-main), research-repo scope documented
- P8 full release evidence matrix

### P1/P2 measured verdict (final, full data — 962 cells, 15 engine×psm×crop variants)

| finding | numbers |
|---|---|
| upstream accuracy | 0.901 (867/962) |
| best crop variant (lite-padded) | 0.604 — all crops far below upstream |
| oracle union ceiling | 26/42 short + 32/53 long wrong cells fixable in principle |
| agreement-override regression | would BREAK 131/322 correct short cells («Цена»→«на», «8»→«3») |
| verdict | cell-crop re-OCR REFUTED as override source — degradation is systematic edge-clip, agreement is never a validity signal |
| the path forward | rowstrip evidence: same pixels read correctly in full-row context — architecture: recognize rows, segment geometrically via TSV word x-coordinates |

Conservative mechanism measured end-to-end: corrected positional **0.909** (0.906 baseline, +3 cells,
zero regression), 8 corrections upgraded assumption→confirmed, peak memory **968 MB**, dim 26/26,
coverage 1.000 strict methodology.

Residual error taxonomy (95 cells): 42 short — «№»→«N» systematic (fixable by header-context rule or
rowstrip re-OCR), digit confusions; 53 long — mixed-script «Cyмма» corrector-direction class (needs
dictionary-aware direction), serial F/E confusion, spurious insertions.

### V4.4 backlog (evidence-ranked)
1. rowstrip re-OCR + TSV geometric segmentation — the measured path to upstream-wrong cell recovery
2. «№» header-context rule (systematic class, ~15 cells corpus-wide)
3. dictionary-aware homoglyph direction («Cyмма»→«Сумма» class — wordlists exist in Hub)
4. P4 lattice extraction implementation — PdfPig feasibility proven (agstat 11×34 grid, foo 7×7)
5. PDF-structure worker path (render exposure in PdfDocumentProcessor)
6. P7 broker/AppContainer — cross-repo with HUB-IT-main

