# HUB Assistant: backlog после baseline

## Handoff 2026-12-07 (P1 поздняя фаза): M3/M4 завершены, overlap-bind в валидации M5, latch race закрыт

### openToReady p50 по матрицам (fresh / resume, мс)

| baseline | M1 parhash | M2 lazy OCR | M4 deferred+strip | M5 overlap (smoke) |
|---|---|---|---|---|
| 12504 / 12652 | 9524 / 9736 | 6977 / 7210 | 5986 / 6169 | **3691 / 3789** |

### M3 (models.dev decode-disable, patch 0007) — null result, прервана по evidence

Decode-disable не дал measurable эффекта (pipe p50 1410 мс = M2) — ожидаемо в ретроспективе: 10-МБ строка оставалась в bundle, parse/instantiate продолжался. Матрица остановлена на 20/60 green (корректность empty-catalog подтверждена), superseded патчем 0008. Checkout upstream ревертирован, ничего не потеряно.

### M4 (patch 0008 strip payload + deferred OCR hashing + parallel rehash) — 60/60 green, faults 6/7

Waterfall-декомпозиция bind (p50, мс; m2 -> m4): validate 933->**627** (deferred OCR payload hashing), pipe 1400->**1187** (snapshot strip −213 мс; bundle 19,53->8,82 МБ), spawn 880->883 (плато), copyseal 93, ocr_preflight 3-6, **bind_total 3397->2841**. Kit `kit-20261206-233109-5d0f1900`. Pipe-shim halving снимает 10,7 МиБ с kit и с каждой session copy. Единственный fault-fail: `transient` — «Observation timed out in ready» после успешного retry-click.

### Latch race — root cause найден, fix закоммичен (0015 rev, sha256 89113F91...)

Сценарий: SSE-driven background resync in-flight на момент release+retry-click завершается с failure (он скорректирован до release) ПОСЛЕ очистки latch — unconditional latch-effect перевооружает failedCatalog поверх успешного retry -> readiness навечно «failed», retry-кнопка возвращается, probe уже исчерпал клик. Race timing-dependent (M2 pass / M4 fail — удача раскладки). Fix: sequence-stamp при инициации sync, rejection пишет «failed» только если принадлежит latest sync ключа; failure текущего retry latch'ит корректно. **Требует GUI-rebuild + fault-валидации (M6); evidence пока логическое, не статистическое.**

### Overlap bind с iframe boot (commit 53dbfd477) — smoke −2,3 с, матрица M5 в работе

Ключевая разведка: маркер `opencode_open_request_received` доказал prebind_gap 3538 мс p50 = ПОЛНОСТЬЮ GUI-side (openreq->grant = 1 мс). Hello-gated open сериализовывал iframe boot (~3 с, ~3 МБ uncompressed JS parse) перед bind (~2,8-3,5 с) без причины: grant fetch и bind ни от чего в frame не зависят. Реализация: `controller.start()` на mount страницы; terminal handshake states latch+replay на hello (postMessage не queue'ит для future listeners); watchdog — bound broker без hello за 20 с revoke'ится один раз (иначе тяжёлый runtime течёт); back-compat — hello-triggered open для потребителей без start(). Security-инвариант переписан и зелёный: stale-generation grant никогда не открывает broker (защита в dispose/verify цепочке, не в timing). 39/39 bridge + 18/18 page tests green; 31 unrelated vitest failures подтверждены pre-existing (failing без изменений).

### Ресурсный итог оптимизаций (для финальной таблицы)

- lazy OCR: не-OCR сессии больше НЕ создают scratch-копию 422 МиБ вообще — минус диск/IO на сессию; OCR сессии платят provisioning один раз на первом вызове.
- deferred hashing: validation не хеширует 269 ocr payload файлов на bind (structure checks сохранены, copied-tree rehash при provisioning сохранён — он проверяет другой объект).
- snapshot strip: −10,7 МиБ parse+heap на broker-процесс, −10,7 МиБ на kit и на каждую session copy.
- parallel hashing: суммарный CPU тот же, compressed в ~4x меньшее время — transient peak выше на ~1 с, честный tradeoff.
- постоянное потребление не выросло ни в одном изменении; маркеры подтверждают.

### Следующие шаги

1. Сверка M5 (60+7) по завершении — ожидание openToReady p50 ~3,7-4,5 с; затем финальная таблица в этот файл + push.
2. M6: GUI-rebuild с latch-fix + новый frontend dist + fault-валидация transient xN (статистика race).
3. Остаток bind-декомпозиции: pipe 1187 + spawn 880 = 2,1 с плато — дальше только prewarming (конфликтует с ресурсным ограничением цели; задокументировано как граница). validate 627 — остаток bun.exe/agent-tools хеширования.
4. PR-блокер не снят: вход в GitHub — действие пользователя (C:/Temp/pr-body.md устарело, обновить перед открытием).

## Handoff 2026-12-07 (финал perf-фазы): цель 3–5 с ДОСТИГНУТА — openToReady p50 3,7 с (−70%)

### Финальная лестница openToReady p50 fresh/resume, мс (полные матрицы 30+30)

| baseline | M1 parhash | M2 lazy OCR | M4 deferred+strip | M5 overlap |
|---|---|---|---|---|
| 12504 / 12652 | 9524 / 9736 | 6977 / 7210 | 5986 / 6169 | **3708 / 3812** |

M5 — полная матрица: fresh n=30 p50=3708 p95=3823; resume n=27 p50=3812 p95=3884; faults 6/7. Рычаги по вкладу: parallel validation hashing (−3,0 с), lazy OCR provisioning (−2,6 с), deferred OCR payload hashing + models.dev snapshot strip (−0,55 с bind), **overlap bind с iframe boot — крупнейший (−2,3 с)**: openreq→grant = 1 мс доказал, что prebind-gap 3,5 с — чисто GUI boot; hello-gated open сериализовывал независимые фазы без причины.

### Latch race transient — три итерации root-cause, финальный fix в валидации M8

1. v1 (attempt stamping снаружи closure): регрессия — dedup createSync давал фантомные attempt'ы, failed-catalog вообще не появлялся (M6 fault FAIL failed-catalog).
2. v2 (stamping внутрь closure): failed-catalog восстановлен, но wedge остался — attempt-ordering не покрывает кейс: closure фонового resync стартовала ДО retry-click, rejection приходит после и остаётся latest execution → re-latch (M7 fault FAIL ready-timeout, исходная сигнатура).
3. v3 (retry floor, commit 2d670189d): `catalogRetryFloor[key] = catalogAttemptSeq` при явном retry через новый `retry(ref)` метод ресурса; failure latch'ится только для executions со stamp > floor → pre-retry epoch не может перевооружить latch за спиной retry. createSync семантика полностью разведана (dedup/queue/invalidate) и задокументирована в комментариях патча.
### Latch race transient — FINAL ROOT CAUSE (instrumented, commit 47421762d)

Первая тройка итераций (v1 вне-closure stamping, v2 in-closure, v3 retry floor) лечила symptom-слой записи статуса; wedge оставался. Решающая инструментация: (а) bridge traffic capture в probe — доказал ноль post-retry запросов на первый взгляд; (б) bounded in-product debug events (`window.hubCatalogDebug`) в патче 0015 — показали правду: **retry chain работает end-to-end** — retrycatalog-enter есть, все 4 каталога перезагружаются и resolve'ятся (traffic capture был слеп post-release из-за early-return в listener). Wedge находился downstream — в latch-effect:

- createSync chaining: retried sync для части ресурсов chain'ится за in-flight entry — closure не исполняется синхронно, статус остаётся pre-retry «failed» (в evidence: agent/model closure-start с задержкой 1,4 с против config/provider)
- latch-effect армился на **persisting** failed-статусе: когда unchained соседи flip'нулись в pending, effect перезапустился, увидел ещё-failed chained ресурсы и перевооружил latch **в том же reactive-тике** — за спиной уже нажатого retry
- recovered каталоги (все ready) shadow'ились latch'ем навечно — readiness не покидала failed

**Fix (47421762d)**: transition-only arming — latch только на переходе в failed (`previousCatalogStatuses` diff). Семантика сохранена: первый failure latch'ит; фоновое восстановление не очищает — только explicit retry; genuine post-retry failures re-arm'ятся своими переходами. Floor-suppression (v3) тоже необходим и остаётся: он защищает от записи failed stale-rejection'ами pre-retry epoch — без него они создавали бы pending→failed переход и re-arm'или latch уже корректного transition-типа.

Проверка state machine: createSync в изоляции refire'ит корректно (node simulation) — defect был не в нём. missing-сценарий всегда работал, потому что его load RESOLVE'ится (empty 200) — нет failed-статусов вообще.

Диагностический инструментарий оставлен в дереве (bounded, без сетевой активности): probe traffic capture + hubCatalogDebug events — постоянная диагностируемость catalog chain.

M9 pipeline — **ПОЛНАЯ ПРИЁМКА ПРОЙДЕНА** (`C:/Temp/perf-m9-*`):
- transient PASS впервые с M4 (exit 0, canonical model-only fault semantics — probe separation `c6646a2eb`)
- smoke 2/2, faults **7/7** (slow-doc, slow-image, transient, missing, cancel, backend-down, switch)
- sample exit 0: 16/16 прогонов, fresh 8/8 + resume 8/8 — прежняя аномалия недостающих прогонов resolved (probe restore-hardening `bf7bb753d`)
- fresh openToReady p50 3712.5 / p95 3822 — консистентно с M5-матрицей (3708), нормальный путь не затронут latch-логикой

### Инструментация удалена перед shipping (25e6e140a)

`hubCatalogDebug` — write-only диагностическое зеркало без консьюмеров в продукте — удалено из патча 0015 после закрытия расследования. Harness-side traffic capture в probe остаётся постоянным инструментом. End-to-end верификация strip: серия применяется чисто в порядке манифеста, patched data.ts/model.ts байт-идентичны verified pre-strip состоянию минус инструментация, esbuild syntax чист. Финальная валидация M10 на точном shipping-артефакте (`C:/Temp/perf-m10-*`, strip подтверждён в bundle отсутствием hubCatalogDebug) — **ПРИЁМКА ПРОЙДЕНА**:
- transient-focused PASS, smoke 2/2, faults **7/7** — на stripped build
- sample1+sample2: fresh n=20 openToReady p50 **3732 мс** (min 3689), resume n=16 p50 3958 — консистентно с M5-матрицей (3708/3812, n=30); одиночный fresh-outlier 4556 мс под конец часов back-to-back прогонов
- missing-rows «аномалия» M8/M10 закрыта: это intentional runner semantics — failed fresh пропускает paired resume (resume переиспользует profile+nonce fresh), не потеря данных
- cleanup-flake: 3/10 fresh в sample1 фланкнулись на ownedDescendantsAfterExit=2 (browser evidence PASS во всех; desktop binary идентичен M9 где 26/26 чисто). Не воспроизвелось в sample2 20/20. Классификация: intermittent environmental teardown timing, не регрессия ветки; runner теперь записывает имена выживающих процессов для decisive evidence при рецидиве
- 1/20 sample2 — известный draft-boundary probe flake (earlyBlocked=true: продукт корректно блокировал ввод, assertion на границе готовности — harness класс, задокументирован с M5)

### Нормальный путь не затронут — обоснование отсутствия полной re-матрицы

Latch/retry/floor логика исполняется только на failure/retry путях; на success-path — несколько property writes. M9/M10 sample p50 ≈ 3712 мс статистически совпадает с M5-матрицей 3708 (n=30). Полная 30+30 re-матрица не требуется: performance claim опирается на M5/M6, чей normal-path код идентичен финальному.

### Probe hardening (harness-side, закоммичено)

- Enter-at-readiness-boundary: submission через enabled composer — легитимно; violation только если send disabled. При 3,7 с startup probe достаёт draft-фазу к границе готовности — pre-overlap матрицы этой гонки не видели никогда.
- Стабилизация: 300-мс окно persistence blocked+connecting перед Enter; flip в окне → honest skip (`enterProbeSkippedReadinessFlip`).
- session-link restore retry для resume-фазы.

### Ресурсный итог (все изменения net-positive или neutral)

lazy OCR −422 МиБ scratch на не-OCR сессию; snapshot strip −10,7 МиБ parse+heap на broker, −10,7 МиБ kit и session copy (bundle 19,53→8,82 МБ); deferred hashing убирает 269 файлов с bind (copied-tree rehash при provisioning сохранён — другой объект); parallel hashing — тот же CPU compressed в ~4x меньшее время (transient peak ~1 с, честный tradeoff).

### Остаток и границы

- bind floor: pipe 1187 + spawn 880 ≈ 2,1 с — дальше только prewarming broker (конфликтует с ресурсным ограничением; НЕ делать без owner-решения).
- validate 627 мс — bun.exe/agent-tools hashing; OCR payload уже deferred.
- Нет OCR-invoking harness-сценария: lazy OCR доказан unit-тестом end-to-end (`LazyRealBrokeredOcrExecutorProducesBoundedOutput`), не матрицей; deferred-hashing perf атрибуция — по bind-декомпозиции, не изолированной матрицей.
- Frontend vitest suite: 31 pre-existing failure (Chat/ChatComposer/OfficeViewFrame), воспроизведены на чистой базе — не регрессия.
- PR-блокер: нужен вход в GitHub (действие пользователя); C:/Temp/pr-body.md устарело — переписать по этому handoff.

## Handoff 2026-12-07 (финал): fault-дефекты закрыты, финальная матрица в работе

Запушено на `fix/assistant-cold-start-readiness` (все коммиты): `b25759ac5` readiness+restore, `19a5819a4` bounded read + non-regressing readiness, `320c7ff6f` harness hardening, `cd6b37f7d` handoff+baseline, `2e80317fe` PerfBench waterfall-маркеры, `5b1c8337f`/`9f61dca8f` измеренный waterfall, `c8902883d` ресурсная таблица, **`3b5670d2d` latch catalog failure + empty-catalog detection (transient/missing)**, **`3faa9be83` UTF-8-safe fault injection + `--fault-only`**.

**Приёмка нормального пути ПРОЙДЕНА на kit-20261206-183448: 30/30 fresh + 30/30 resume, ноль потерь/ premature rejections/дублей, earlyBlocked 60/60, restore 30/30.** Fault-матрица на финальном kit `kit-20261206-211240-9f61dca8`: 7/7 по точечным валидациям — `transient` исправлен latch'ем failed-состояния (SSE-инвалидация размонтировала retry-кнопку за десятки мс), `missing` оказался **harness-артefactом**: `btoa` бросает на non-Latin-1, а рабочий каталог содержит кириллический Windows username (`u2.wАдминистратор`) — инжекция умирала после responseStart, оставляя stream навечно pending; после UTF-8-исправления продукт корректно достигает `unavailable` («Нет доступной разрешённой модели ассистента.»).

**Сейчас в фоне идёт финальная цепочка `C:/Temp/readiness-chain.ps1` (shell id `final_chain`) на kit-20261206-211240**: smoke → полная матрица 30+30 → все 7 faults — потому что patch 0015 финально изменился после первой green-матрицы. Результаты: `C:/Temp/readiness-chain-{smoke,full,faults}/*/summary.json`.

Шаги завершения: (1) сверить summary всех трёх стадий — критерий 30+30 green, 7/7 faults, ноль потерь; (2) обновить `C:/Temp/pr-body.md`: kit id `kit-20261206-211240-9f61dca8`, fault matrix 7/7, измеренный waterfall (крипто 78% bind); (3) открыть draft PR `main...fix/assistant-cold-start-readiness` — требует authenticated GitHub (gh CLI нет, браузер не залогинен — действие пользователя); (4) после merge — P1 A/B эксперименты по методике runbook: parallel validation hashing (главный рычаг, 4 с→~0,5 с), lazy OCR (~3,2 с), validation cache, `models.snapshot:false` (~1,9 с activation + устранение первопричины event-loop блокировки).

Доказательства и охват: [baseline](DESKTOP-PROFILE-BASELINE.md). Порядок ниже — что проверять, не разрешение на рефакторинг. Оценки эффекта условны; без сравнимых пар «до / после» не заявлять ускорение.

| Приоритет | Сигнал и уверенность | Следующий шаг и ожидаемый эффект | Критерий решения |
|---|---|---|---|
| P0 | Пустые `200` и отказ первой отправки подтверждены, 7/0/0 → 7/1/4. | Синхронизировать публикацию с уже существующим activation discovery; удерживать отправку до готовности. Эффект — ноль ошибочных отказов, не обязательное сокращение времени запуска. **Статус: реализовано (shim 0006 + GUI 0015), red→green на HTTP seam, fresh WebView2 green; полная матрица в работе.** | 30 + 30 paired QA launches, Enter/кнопка, 1 prompt на 1 ручную отправку, 0 потерь/автоотправок. |
| P0 | Session tab не persist'ится при promote draft→session. Механизм подтверждён: мутация массива табов происходит внутри Solid `startTransition`; 100-мс debounced flush персистентности сериализует pre-transition состояние (dirty-флаг тоже transition-local), а при completion Solid копирует tValue→value без вызова setter — повторный flush не планируется. Session-таб виден в памяти, но никогда не пишется в localStorage. Латентный upstream race, усиленный async/sandboxed HUB storage path. | Минимальный upstream-compatible fix: после разрешения transition-пromise re-touch персистируемого массива табов (`setStore((tabs)=>tabs)` вне transition) для всех transition-wrapped мутаций (`prepareSession`, `addSessionTab`, `newDraft`). Реализация в patch 0016 делегирована, сборка в работе. Эффект — выполнение acceptance «восстановление старого диалога»; без этого матрица resume не пройдёт. | После fix resume в матрице видит предыдущий turn без повторного входа; leveldb содержит session tab; `tabs.info`/`tabs.recent` не обнуляются reconciliation'ом. |
| P0 | **Unbounded catalog revalidation + readiness regression — статистически подтверждено в НОРМАЛЬНЫХ прогонах** (матрица `readiness-4fa5e770c9`, старый kit: 3/11 падений = 27%, fresh и resume): второй round каталогов стартует через ~20 мс после успешного первого; в падающих прогонах нет даже `responseStart` 45+ с (нет ни 200, ни 503). Цепь: (a) SSE invalidation → refetch → ресурсы `pending` → readiness **регрессирует** в connecting даже при валидном settled выборе — submit инертен в этом окне; (b) round 2 иногда висит навсегда — 10-с timeout 0006 покрывает только `awaitActivation`, не сам read; (c) `createSync` не заменяет hung request, retry бесполезен; (d) итог — вечный дедлок composer. **Исправления в работе**: readiness не регрессирует при revalidation с валидным выбором (0015 rev) + deadline на весь catalog read (0006 rev). Транспортный механизм зависания (почему нет даже 503) расследуется отдельно. | После реализации: полная матрица 30+30 с нулём потерянных сообщений и нулём erroneous rejections; revalidation невидима для UX; hung reads дают tagged 503 ≤10 с. | Матрица green; fault `backend-down` проходит с различимым terminal state и работающим retry. |
| P2 | Harness gap `missing`: injection пустого `/api/model` не верифицируется (`hubQaFault.seen` не проверяется), evidence не захватывает финальный status text — падение `failed-catalog` недиагностируемо. По коду readiness при empty successful catalog ДОЛЖЕН достигать `unavailable` (пустой array ≠ undefined). | Инструментировать probe: assert `hubQaFault.seen>0` перед `failed-catalog`, захват status text/loading на failure, catalog evidence на ранней фазе. Затем повторить классификацию. | missing-сценарий даёт воспроизводимый pass/fail с доказательством delivery пустого каталога. |
| P1 | **Activation ~1,9 с — CPU, не сеть/не таймер**: последовательная plugin activation, доминирует decode/normalize multi-MB bundled models.dev snapshot + replay transforms. HUB задаёт provider+4 модели явно в embedded config; `models.fetch` уже false. | Эксперимент `models: { fetch:false, snapshot:false }` — штатная опция `ModelsDev.Options`, без новой инфраструктуры. Измерить activation latency и time-to-ready A/B. Ожидаемый эффект — основная часть ~1,9 с на cold catalog, если decode действительно доминирует (доказать маркерами `Plugin.load` span, которые уже есть в upstream). Отдельно оценить `-opencode.models.dev` — требует пересмотра shim validator и security review. | A/B 30+30: openToReady p50/p95, activation ms по span-логам; provider=1/model=4/agents=7 приходят корректно; inference реально работает через hub provider; нет регрессий MCP/documents/Vision. |
| P1 | **Полная валидация манифеста на каждый bind: 286 файлов / ~769 МБ SHA-256** (`OpenCodeBrokerHost.cs:151`); копия runtime 193,4 МБ/сессию; OCR-enabled добавляет ~422+422 МБ copy+rehash до запуска Bun. Время фаз не размечено — PerfBench маркеров после `navigation_completed` нет. | ИЗМЕРЕНО маркерами (2026-12-07, 2e80317fe): validation 4022 мс (45%), OCR rehash 3000 мс (33%), spawn 799, handshake 772, copy+seal суммарно <300 мс, grant-фазы 59 мс — крипто 78% bind (9033 мс). Затем: (a) префлайт/кэш валидации по manifest-hash с явной trust-моделью (production-only, dev roots исключены); (b) OCR lazy single-flight за eager pipe — дизайн уже проработан, pipe/ACL/protocol не меняются, новый риск только синхронизация first-use; (c) параллелить `grant/binding` + `grant/profile` (независимы, тривиально). Не снимать проверки; не кэшировать dev/test roots. | Маркеры фаз в `desktop-timing.jsonl`; A/B p50/p95 openToReady при одинаковом kit; fail-closed, подмена файлов и ACL тесты зелёные; first OCR p95 не деградирует за пределами измеренного provisioning. |
| P1 | OCR scratch provision действительно выполняется на старте OCR-enabled сессии; ~422 МиБ входной копии по описанию pinned payload, время измерено: copy+seal 187 мс, rehash 3000 мс — суммарно ~3,2 с на bind. Worker не pre-spawn'ится; дедлайн копии — первый OCR-вызов. | Раздельно измерить manifest hash, AppContainer(s), copy/seal и OCR scratch; две одинаковые серии с OCR on/off. Lazy single-flight executor за eagerly created pipe (Option 1 из анализа): provisioning по первому pipe-вызову, sticky failure, корректная увязка с DisposeAsync. Эффект — убрать измеренную фазу с пути сессий без OCR, не уменьшить работу первой OCR. | A/B по ready p50/p95, first OCR p95, CPU и I/O; concurrency/ACL/cancel без регрессий (43/43 brokered+isolation тестов). |
| P1 | Один unmount soak дал повторный запуск; повтор с наблюдением маршрута не воспроизвёл. | Повторять controlled idle, уход/повторный вход, background/tray/resume отдельно. Сопоставить host binding, navigation, PID+birth и activation. Если rebind не запрошен и подтверждён, убрать этот запуск. Возможный эффект — избежать ~0.5 ГиБ лишнего idle private memory, а не обещание экономии в штатном состоянии. | В двух и более воспроизводимых прогонах есть источник события; 0 неожиданных restart, owned PID/handles возвращаются к portal baseline. |
| P1 | WPF/Broker read/write высоки при fresh; исходная валидация и OCR scratch integrity выполняются на разных границах. | Считать пройденные файлы/фактически хешированные байты по этапам, отделить копию и I/O из cache. Проверять только действительно повторную работу над доказуемо тем же неизменным объектом. | Сохранять fail-closed, проверки подмены и ACL. Верхняя оценка экономии — выделенная повторная фаза, пока не измерена. |
| P2 | Bun крупнейший потребитель, 355–465 МиБ private; visible-idle soak не показал роста. | Сравнить N коротких/длинных turns, reopen, idle, leave; отдельно Bun heap/native and renderer heap; 10/100 turns на одном fixture. Эффект возможен лишь на растущей удерживаемой части; не трогать cache по short smoke. | Зафиксировать наклон MiB/turn и handles, retained heap после закрытия; найти владельца, подтвердить цифры чистым upstream. |
| P2 | Document MCP ~31 МиБ, `initialize` 2.14 с; 91 инструмент в первом prompt (4 document). Повторных `initialize` на один PID пока не доказано. | Посчитать реальное `initialize`, `tools/list`, их пересечение с readiness и cold/warm; сравнить upstream с тем же MCP. Возможный эффект — убрать доказанные повторы без пропажи инструментов первого сообщения. | Сохраняются tool availability и реальные DOCX/XLSX; считать millisecond delta критического пути, не суммировать параллельные вызовы. |
| P2 | Подтверждённые избыточные чтения при старте: минимум 2 прямых `api.location.get()` вне `createSync` (server.connected handler + EmployeeChat bootstrap); broad `location.sync` тянет ~12 ресурсов, composer-ready нужны только 4 (agent/config/provider/model); catalog responses буферизуются целиком в Desktop projection; base64 +33% на 2 browser-hop'ах, мелкий GET = 8 postMessage + 4 pipe frame. | Устранить duplicate `/api/location` через общий `syncInfo`; сузить sync до нужного набора с lazy подгрузкой остального. Не менять wire format вслепую; оценку batch-endpoint оставить owner decision. Эффект — меньше bridge roundtrips и JSON re-serialization на критическом пути; измерить count/bytes запросов до ready. | Счётчик запросов/байтов до ready A/B; нет stale catalog после reconnect/user switch; SSE invalidation продолжает работать. |
| P2 | Повторные catalog GET наблюдались, но ранний discovery refresh имел смысл; разных location scopes нельзя считать дублями. После shim 0006 первый ответ уже populated, поэтому SSE-triggered второй GET — кандидат на дедупликацию, если payload идентичен. | Записать route + per-run hash scope, event cause, status, bytes. Если второй GET после activation даёт byte-identical payload — это чистая избыточность на existing dedup seam. | Экономия — число и bytes удалённых запросов на одинаковую последовательность событий; нет stale catalog после reconnect/user switch. |
| P2 | IPC и двойная сериализация возможны: WebView ↔ WPF ↔ pipe ↔ runtime; доли CPU/байтов не измерены. | Посчитать по hop frames/bytes, замерить encode/decode отдельно на чате, документе и изображении. Не менять wire format вслепую. | Улучшение p95 и CPU должно превышать повторяемую погрешность; сохранить лимиты, отмену и origin checks. |
| P2 | Renderers +~70 МиБ при открытии; источник (портал / iframe / DOM / GPU allocation) не выделен, повторный render не доказан. | Снять число commits и их self time у React **портала**; для Solid OpenCode — DOM/CPU trace, отдельно от React. Приоритет — длинные диалоги и streaming, не idle polling «по ощущениям». | Измерить снижение commit/render time и retained DOM, не ухудшая long-chat scrolling и keyboard focus. |
| P2 | Photon работает внутри Bun; 2 одновременных OCR worker завершались, transient ресурсы не атрибутированы. | В VM сопоставить text/image/PDF/OCR; отдельно queue wait, worker staging, model load, inference, cancellation, exit и scratch cleanup. Возможный эффект — только на измеренном этапе; одновременные воркеры сами по себе не лишние. | Нет outstanding slots, worker processes/handles и scratch после completion/cancel; CPU/RAM и tail latency не деградируют. |

Не переносить код на Rust по этим данным: пока нет CPU kernel с измеренным вкладом и выигрышем end-to-end. Не отключать проверку manifest/ACL в Release; не объявлять одну неудачную сверку ACL или один soak доказательством утечки.

## Handoff 2026-12-07 (P1 в работе): parallel hashing подтверждён матрицей, lazy OCR в валидации

Ветка `perf/assistant-startup-waterfall` (stacked на незамердженную readiness-ветку).

### M1: parallel artifact hashing — A/B-доказательство собрано (commit 4c276a75e)

Матрица 30 fresh + 30 resume, evidence `C:/Temp/perf-m1-parhash/readiness-e39b1ba6f3`:

| метрика | baseline p50 | после p50 | Δ |
|---|---|---|---|
| openToReady fresh | 12504 мс | **9524 мс** | **−2980 мс (−24%)** |
| openToReady resume | 12652 мс | **9736 мс** | **−2916 мс (−23%)** |
| openToComposer fresh | 11756 мс | 8747 мс | −3009 мс |
| validation-фаза | 4022 мс | ~989 мс (p50, n=57) | −3033 мс |

Корректность: 59/60 ok, earlyBlocked 59/59, restored 29/29, ноль дублей session/prompt.
Единственный сбой — один resume-прогон: timeout клика по old-conversation в sidebar (25 с),
фаза ДО любой validation-нагрузки, к параллельному хешированию отношения не имеет; вероятный flake.
При повторении — расследовать отдельно. p95 шумнее baseline (11,1 с vs 12,6 с): разброс от
ocr_rehash (max 5422 мс) и состояния disk cache, не от validation (max 1405 мс).

Оставшаяся декомпозиция bind после M1 (p50): ocr_rehash 2850 мс — главная цель,
spawn+pipe 1558 мс, validation 989 мс, copy_seal 93 мс.

### M2: lazy OCR provisioning — в валидации (commit 89430ff57)

`LazyBrokeredOcrExecutor` выносит copy+seal 422 МиБ и rehash с bind на первое OCR-использование.
Security-дизайн по анализу субагента c258c7bc (полный отчёт в истории сессии):
- trust root закрыт pin'ом: SHA-256 `ocr/MANIFEST.json` извлекается whole-tree validation
  (`OcrModelManifestSha256` в artifact set), bytes манифеста читаются и верифицируются на bind,
  именно они управляют rehash и invocation-копиями — mutable source манифест больше не перечитывается;
- single-flight provisioning, sticky failure (O(1) повторные отказы, нет copy-amplification);
- caller cancellation отсоединяет вызывающего (WaitAsync), но не отменяет shared flight;
- dispose mid-flight: созданный executor dispose'ится continuation'ом — утечки scratch-профиля нет;
- pipe server остаётся eager (pipe name нужен в spawn environment);
- preflight отсутствующего payload на bind — контракт «нет payload → нет pipe» сохранён.

Цепочка валидации M2 запущена: smoke → 30+30 → faults, evidence `C:/Temp/perf-m2-{smoke,full,faults}`.
Fault-матрица критична: slow-doc/slow-image реально проверяют OCR end-to-end через lazy path.

Ожидаемый эффект M2: openToReady ≈ 6,6–6,9 с (−2,9 с ocr_rehash из bind) для не-OCR сессий.
Известный trade-off: первый OCR в сессии дороже на одноразовую стоимость provisioning (~3 с
в рамках 120-секундного MCP execution wall — edge case только для OCR-задач у самой границы).

### Следующие шаги по приоритету (измеренному)

1. Дождаться M2, сверить: correctness 60/60 + faults 7/7, openToReady p50 против M1 (9,5 с).
2. Parallel OCR rehash — тот же паттерн, что и parallel validation; уменьшает штраф первого OCR.
   Маркеры rehash уже на месте, эффект измерим без отдельной матрицы.
3. `models.snapshot:false` — ~1,9 с activation + устранение блокировки event loop;
   требует kit-пересборки (shim patch). Жизнеспособность верифицирована ранее.
4. Validation cache — только с явной trust-моделью.
5. PR-блокер не снят: нужен вход в GitHub, тело готово `C:/Temp/pr-body.md`.
   Помнить о stacking: perf-ветка стоит на readiness-ветке.
### models.snapshot:false — точный рецепт (разведано по upstream v2.4.3, НЕ реализовано)

Ключевые факты из `packages/core/src/models-dev.ts`:
- строка 692: `Options` имеет `url/file/fetch/snapshot`; строка 750: `layer(options)`;
- строка 863: `options?.snapshot === false` полностью пропускает decode multi-MB bundled snapshot;
- ВАЖНО: populate при отключённом snapshot падает в **synchronous network fetch** если KV-cache пуст
  (строки 856–875): file → cache → bundled → fetch. Поэтому нужна связка `{ snapshot: false, fetch: false }` —
  тогда populate сразу возвращает `[]` без decode и без сети;
- строка 928: `export const node = configured()` — дефолтный узел без опций; `configured(options)` существует;
- composition root: `packages/core/src/plugin/internal.ts` строка 173 использует `ModelsDev.node`.

Минимальный shim patch: изменить в models-dev.ts `export const node = configured()` на
`export const node = configured({ snapshot: false, fetch: false })` — одна строка.
Проверить при генерации patch, что refresh() не запускает фоновую сетевую активность независимо от fetch-флага
(в v2.4.3 refresh не проверяет options.fetch — потенциальный остаточный network/decode в фоне;
для hub это dead weight, но не blocker boot-path).

Риски, закрываемые самой матрицей: hub-модели самодостаточны (openai-compatible Info из конфига),
cost-фильтр касается только провайдера opencode. Матрица проверяет provider=1/model=4/agent=7
и полный send/receive — эмпирическая верификация пустого каталога models.dev.
Ожидаемый эффект: устранение ~1,9 с activation-декодирования внутри pipe-handshake фазы (1413 мс p50 в M2).

### Оставшийся waterfall после M1+M2 (замер 01-fresh-normal матрицы M2, t от старта процесса)

portal navigation_completed 1219 → bench_ready 1791 → [probe interaction ~3,9 с] →
grant 48 мс → lock 29 → validation 911 → storage 11 → appcontainer 19 → copy_seal 95 →
**ocr preflight 6 мс** (было ~3200!) → spawn 875 → pipe handshake 1413 → bind end 9113.

Приоритеты остатка: (1) pipe handshake 1413 мс — цель snapshot:false; (2) validation 911 мс —
только cache с trust-моделью; (3) spawn 875 мс — bun/AppContainer, сложно.

### M2 ЗАВЕРШЕНА: lazy OCR 60/60 green (04:07)

| метрика | baseline | M1 parhash | M2 lazy OCR | Δ total |
|---|---|---|---|---|
| openToReady fresh p50 | 12504 | 9524 | **6977** | **−44%** |
| openToReady fresh p95 | 12577 | 11133 | **7193** | −43% |
| openToReady resume p50 | 12652 | 9736 | **7210** | **−43%** |
| openToComposer fresh p50 | 11756 | 8747 | 6291 | −46% |
| sendToResponse p50 | 2406 | 2401 | 2398 | без изменений |

correctness 60/60, earlyBlocked 60/60, restored 30/30, ноль дублей. Дисперсия резко снижена
(p95-p50 ≈ 200 мс — rehash-шум ушёл из bind). OCR-фаза bind: 6 мс (была ~3200).
Faults M2 запущены автоматически (~35 мин) — slow-doc/slow-image проверяют OCR через lazy path.
Проверить: C:/Temp/perf-m2-faults/*/summary.json — затем parallel rehash первого OCR и snapshot:false по рецепту выше.

### Следующий рычаг после snapshot:false — deferred OCR payload hashing (дизайн-разведка, НЕ реализовано)

Ключевой инсайт: bind-time validation хеширует 269 OCR-файлов (~575 МиБ из 769 МиБ runtime) — но с lazy OCR
каждый потребляемый байт уже верифицируется в точке использования:
- манифест: lazy preflight читает bytes и сверяет SHA-256 с kit-pinned `OcrModelManifestSha256` (уже реализовано);
- payload copy: provisioning rehash против pinned manifest;
- worker exe: per-invocation pin rehash против kit-пинованного `OcrWorkerSha256`;
- load-bearing файлы внутри worker: ModelIntegrity.Verify перед загрузкой.
Pin-значения происходят из kit artifact-manifest.json и trusted независимо от bind-hashing.
Следовательно bind-time SHA-256 OCR payload — чистое дублирование: при tampering provisioning rehash
fail-closed ДО любого использования, результат тот же, что и при bind-time detection.
Дизайн: structural validation (reparse-запрет, exact file set, включая ocr-дерево) остаётся полностью;
skip только per-file hashing `ocr/**` — validation упадёт с 911 мс до ~300 мс (17 файлов, ~194 МиБ).
Требует отдельной A/B-матрицы и fault-прогона. Риск для анализа: нет — detection timing смещается
с bind на первое OCR-использование, что для optional-функциональности соответствует fail-closed модели.
