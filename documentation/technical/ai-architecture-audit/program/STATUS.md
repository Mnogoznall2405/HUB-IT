# HUB Assistant Program — STATUS

> **30.11.2026: OC1 engineering checkpoint.** Ветка `feat/oc1-windows-isolation` pushed through `0f73b067`. OpenCode pinned upstream `v2.4.2` commit `fc31a485317970bcf6be7b431a9830aaef875731`, Bun `1.4.4`, additive pipe-shim patch and hash-pinned repo-relative runtime artifacts. Real standard-AppContainer/zero-network-capability smoke: pipe handshake, `/api/info`, session APIs, SSE, mock-LLM streaming cycle, interrupt/cancel and graceful shutdown passed; opt-in real shim tests **3/3**, full Windows Release suite **2272/2272**, server typecheck **1560 files no errors**. Это не production GO: fresh exact-head security review, lifecycle/resource proof, clean-machine bootstrap repeatability и OC2/OC3+ gates остаются обязательными.


> **29.11.2026: OpenCode-first / OC0–OC9.** [Основная директива](../AI_OPENCODE_INTEGRATION_ROADMAP.md). OpenCode — выбранное направление пилота, не production GO. Следующий шаг OC0/OC1/OC2: upstream pin, policy/Windows compatibility, isolation and embedded UI mock. .NET broker/document tools, server MCP и existing LLM gateway. Другие agent runtimes отложены; legacy сохраняется. PLANNED, runtime не изменён, Windows/security/resource savings не подтверждены. A11 blockers сохраняются.


> **29.11.2026: DN0–DN7 / .NET Local Agent.** [Новая директива](../AI_DOTNET_LOCAL_AGENT_WORKSPACE.md): Python на рабочих станциях запрещён, даже в EXE; .NET/native только после проверки политики. DN0: уточнить серверный scope запрета, desktop stack, разрешённые runtime/deps. DN1: Windows security gate. DN3: .NET agent SDK bake-off. DN5: отдельный workspace «ИИ-агент» с общими API, предлагаемый UX. PLANNED; реализация, Windows proof и benchmarks ещё не выполнены. DF/HY/A11 сохраняются.


> **Новый параллельный трек HY0–HY8 (29.11.2026):** [Hybrid Desktop / Local Agent](../AI_HYBRID_DESKTOP_EXECUTION_ROADMAP.md). Следующий шаг HY0: фактическая desktop inventory, server profiling, threat model; HY1: Windows sandbox proof. Статус PLANNED, runtime не изменён, Windows isolation и экономия ресурсов не подтверждены. A11 и DF gates сохраняются.


> **29.11.2026: стратегия изменена.** Актуальный порядок работ: [Document-first / OSS-first, DF0–DF11](../AI_DOCUMENT_FIRST_OSS_ROADMAP.md). A11 release closure и существующие блокеры остаются; остальные статусы ниже — исторические факты, а не указание продолжать собственную реализацию A12–A24. Движок ещё не выбран. Следующий разрешённый шаг: DF0/DF1, инвентаризация, план read-only Tool Gateway/MCP и изолированные сравнительные пилоты. Никаких paid eval, production, merge или смены default без соответствующих разрешений.


Обновлено: 2026-11-29. Этот файл — оперативный статус программы A11–A24. Источник истины по этапам — `AI_EVOLUTION_A11_A24_ROADMAP.md`; здесь фиксируются только проверенные состояния, exact SHA и ближайший разрешённый шаг.

## Текущее состояние

| Область | Состояние | Доказательство / SHA |
| --- | --- | --- |
| Управляющий PR | PR #107, draft, documentation-only | ветка `docs/ai-assistant-a11-a24-roadmap` |
| A11 Release Candidate | PR #105 обновлён review fixes, benchmark pack, recovery proof, characterization fix и hardened benchmark budget enforcement, включая raw JEV/System One coverage и strict provider boundary | head `887be8f8` |
| A11 verdict | **BLOCKED / NO-GO для production merge** | нет full frozen eval на exact final SHA; нет подтверждённого бюджета; не решены routing/watchdog production flags |
| A14 prototype | Dependent thematic branch `feat/a14-kb-fts-retrieval` pushed, base A11 `cae317fd` | head `afc39995`; hardened representative-style quality probe v3 passed predeclared curated synthetic gates with PostgreSQL backend attribution; broad-query prepared-statement latency cliff locally remediated; template auto-send score-contract misuse is fail-closed; prototype remains behind `AI_KB_PG_HYBRID_FTS_ENABLED=0` default and is not merge-ready |
| Voice migration infra | Independent main-based branch `fix/voice-runtime-migrations` pushed | head `fa0b8625`; Alembic DDL ownership + integrity gate remediated, 13/13 local disposable-PG tests passed; draft PR #108 created; release-gated on owner/DBA environment inventory |
| Dependency CI infra | Independent main-based branch `fix/pillow-constraint` pushed | head `fcd06370`; draft PR #109 green with backend gate actually executed; fixes Pillow constraint, dependency-file CI classification/cache key, explicit test env, stale migration assertion, and missing ldap3 declaration |
| A12/A13/A15+ | Implementation PR не начаты | независимый non-paid OSS-01 baseline завершён; остальные этапы только design/eval preparation |

## Последние подтверждённые проверки A11

Exact-SHA runtime gate повторён на PR #105 head `ef6711b2` против isolated disposable PostgreSQL 17.6:

- Migration rehearsal: **PASS** (`scope=all`, `scope=app`, `scope=chat`, `0185 → 0186 → downgrade 0185 → re-upgrade`, prefix `a11mig3a9572a573`, 14.1s); scratch DBs созданы и удалены самим gate.
- Combined focused serialization/reliability gate: **71 passed** (`test_ai_run_serialization_pg.py`: 23; `test_e2e_ai_draft_reliability.py`: 48) за 61.45s; scratch database `a11seref6711b2` удалена после проверки.
- Последующие коммиты `c419c4fa`, `dda01ed8`, `afbd9152`, `c7ae5ee3`, `9d8a243a` и `887be8f8` ограничены benchmark harness/pack/review documentation и quarantine legacy benchmark scripts; runtime service, migration DDL и serialization implementation не изменялись. Поэтому runtime evidence классифицируется как unaffected-by-diff, но любой новый runtime diff потребует повторного exact-SHA gate.

### Benchmark spending guard hardening на `887be8f8`

- deterministic guard tests: **16 passed**;
- compile checks и `git diff --check`: PASS;
- seed-only validation после hardening: **205 scenarios**, `provider_calls=0`;
- paid run without explicit positive input/output/call caps: exit 1 refusal;
- exact endpoint validation probe с userinfo/host ambiguity (`https://routerai.ru@evil.example/...`): exit 1 refusal;
- paid `--jev 1` without explicit `--jev-provider`/`JEV_API_KEY`/`JEV_BASE_URL`: exit 1 refusal;
- explicit cross-provider fallback variable in approved dotenv: exit 1 refusal rather than silent removal;
- tiny-cap `--jev 0` probe on clean exact SHA: physical `chat.completions.create` boundary aborted before provider network call, `budget_aborted=true`, durable `<artifact>.budget.json` written;
- tiny-cap `--jev 1 --jev-provider routerai` probe on clean exact SHA `887be8f8`: raw System One budget boundary aborted before network egress, `jev_calls_total=1`, main `llm_calls_total=0`, `jev_errors=1`, `jev_fallback=true`, artifact contains effective model/endpoint data, key fingerprints, config fingerprint and budget run lineage; ledger lineage/fingerprint match artifact;
- inherited-environment probe: shell `ROUTERAI_MODEL_CHAT` и `AI_JEV_ROUTING_MODE` were scrubbed; artifact retained approved `google/gemini-3.7-flash` and no inherited routing-mode override;
- root `.env` rehydration probe with malicious model/base values: later dotenv loading remained disabled, actual guarded completion attempt still used approved `google/gemini-3.7-flash`;
- synthetic resume-checkpoint probe on `9d8a243a`: artifact containing only `resume_checkpoint` was accepted by `--resume 1`, completed entry reused without new provider spend, checkpoint removed in final artifact;
- legacy unguarded live benchmark scripts now fail closed without explicit `AI_UNGUARDED_BENCHMARK_ACK=I_ACCEPT_UNGUARDED_PAID_CALLS`; probes exit 1 before paid calls.

Guard scope после hardening: physical OpenAI-compatible completion attempts and raw JEV/System One `POST /systemone` attempts are separately intercepted without double-counting. Retries/fallbacks are physical attempts; streaming usage is accounted after consumption; interrupted/failed attempts remain conservatively charged. Paid runs require a clean exact-SHA worktree, explicit readable `--env`, explicit approved `--out` outside the worktree or in an ignored scratch/artifacts path, strict HTTPS exact-host `/api/v1` endpoint validation, and explicit `--jev-provider` plus JEV key/base for `--jev 1`. Initial zero ledger is written before the first paid attempt; artifact/ledger writes are atomic and fsynced; ledger/artifact lineage uses `budget_run_id` plus effective-configuration fingerprint and non-secret key fingerprints; resume requires matching lineage/fingerprint, caps and untripped durable ledger. Budget-sensitive `--set` overrides remain refused.

## Исправления, уже включённые в PR #105

Commit `0321938e`:

- emergency kill-switch перепроверяется на locked bot во время enqueue;
- confirm pending action проверяет emergency режим бота исходного run, а не только текущего re-bound бота;
- manager bot list не раскрывает raw `latest_run_error`;
- confirm-time `tasks.write` выровнен с draft-time для task comment/status;
- sticker migration test проверяет ancestry, а не pinned head;
- добавлен `AI_A11_RELEASE_EVIDENCE.md`.

Commit `2d5b37c5`:

- интегрирован curated benchmark pack из PR #74 без raw artifacts/scratch scripts: `a9_real_run.py`, `bench_seed.py`, `bench_corpus_gen.py`, frozen corpus `bench_intel_corpus.json`;
- `--env` больше не имеет implicit default на соседний checkout; provider/test-contour settings загружаются только из явно указанного файла;
- добавлен `--seed-only` режим без платных/provider calls;
- aggregate включает заранее определённые quality rates (`pass_rate_all_scenarios`, `pass_rate_scored_scenarios`);
- добавлен `A11_BENCHMARK_PACK.md` с hash manifest и ограничениями запуска;
- локальная seed-only проверка прошла: 205 сценариев, `provider_calls=0`, `env_keys_loaded=0`; `py_compile` PASS.

## Независимый A14 prototype — текущее доказательство

Ветка `feat/a14-kb-fts-retrieval`, head `afc39995`, dependent on A11 `cae317fd`:

- staged PostgreSQL retrieval: strict Russian FTS → exact identifier constraints → bounded Boolean Russian FTS coverage → pg_trgm per-token fallback; Python scanner остаётся fallback и используется для template candidates ради сохранения integer auto-send score contract;
- ACL перенесён в SQL до `LIMIT` и повторно проверяется перед payload construction; omitted `current_user` fail-closed; department membership вычисляется один раз на retrieval;
- feature flag `AI_KB_PG_HYBRID_FTS_ENABLED` default `0`: PostgreSQL path dark/off даже на PostgreSQL;
- migration `20261129_0187` добавляет stored generated weighted `search_vector` (title `A`, content `D`), `ix_app_ai_kb_chunks_search_vector_fts` и trigram index; rehearsal на final weighted-vector content PASS (`a14migbcd9fd7933`, 14.2s), включая downgrade/re-upgrade; local operability probe measured writer-blocking DDL, storage growth and write amplification, but production maintenance-window sizing remains release-gated;
- expanded focused gate `test_kb_service_cache.py + test_address_book_service.py + test_ai_kb_retrieval.py + test_ai_kb_retrieval_pg.py + test_ai_new_tools.py`: **158 passed**;
- fixed synthetic benchmark на 1007 rows/9 cases/9 repeats: PostgreSQL hybrid Hit@1/Hit@3 **1.0**, zero false-positive negative control, avg **19.979 ms**; Python fallback Hit@1/Hit@3 **0.75**, avg **30.6 ms**;
- small-table runtime plans остаются planner-rational sequential scans для strict (**0.351 ms**) и bounded Boolean coverage (**0.519 ms**); на 50k synthetic chunks exact regex и rare typo `%>` используют trigram GIN без sequential scan (**1.091/1.793 ms**), поэтому planner strategy не требует force-index;
- authoritative KB revalidation и template delivery reauthorization remediated в d7411e33; cross-process full rebuild serialization remediated; trigram/exact planner strategy established в a453fb4b; score units explicitly labeled в 2c89bd0d; full rebuild lock strengthened в 89e2709a; authoritative revalidation cost remediated в e098c207 через version-aware reuse; broad-query cost remediated через stored vector, ranking semantics уточнены в e7b4ddfb, а prepared-statement generic-plan latency cliff remediated в 0c044164 через scalar-subquery InitPlan tsquery evaluation; hardened v3 representative-style quality evidence recorded in d10a95c5; independent externally anchored relevance annotation and production-shaped cold-read/memory cost remain open; non-integer template scoring remains disallowed without a separate calibrated design; attachment file-only substitution is remediated by SHA-256 verification in 3ff726ce; A14 не закрывает ADD-AI-02.
- final same-shape concurrency/memory probe after prepared-tsquery remediation: 5,000 synthetic articles / 35,000 chunks, throughput **27.197/81.332/107.451 ops/s** at concurrency 1/4/8, p95 **59.684/77.194/111.033 ms**, cold authoritative warm lookup **572.196 ms**, RSS delta **29.426 MiB**; broad `bounded_or` latency is stable after the prepared-statement generic-plan transition, still synthetic local evidence;
- synthetic local PostgreSQL authoritative-revalidation benchmark at 5,000 articles: pre-fix batch 1/5/10 avg **239.223/236.884/236.341 ms**; post-fix cache-warm avg **3.598/3.663/4.004 ms**; cold single-shot lookups remain full-collection reads. Refreshed memory-aware evidence at 5,000 small synthetic articles: serialized KB 7,568,890 bytes, cold reload 216.519-221.7 ms, post-write cold reload 255.242 ms, RSS increase about 21.8-22.6 MB after forced cold fills. Raw artifacts are in the A14 implementation branch.
- representative-style quality probe v3 on the hardened harness: 45 curated synthetic articles/chunks, 51 scored positive cases, 8 negative cases, 6 diagnostics, 3 repeats per case, fresh random disposable PostgreSQL database. PostgreSQL hybrid passed predeclared acceptance: Hit@1/Hit@3 **0.9804/0.9804**, exact **4/4**, morphology **6/6**, natural **33/33**, ranking **3/3**, typo **4/5**, critical exact Hit@1 **1.0**, zero negative false positives, zero unstable scored cases, zero Python-stage rows, zero invalid PostgreSQL-stage rows, zero fallback calls, avg **7.545 ms**, p95 **32.22 ms**. The remaining scored typo miss is `bitloker` below local trigram threshold 0.6. Python fallback failed comparison with Hit@1/Hit@3 **0.8039/0.8824**, critical exact Hit@1 **0.75**, typo Hit@1 **0/5**, and **5** negative false positives. Artifact: `a14_representative_quality_probe_v3_result_20261129T020206Z-69a562b8.json`; this is internally attested same-agent curated synthetic evidence, not independent human/production relevance proof.

Independent review completed: exact-identifier overbreadth, hyphen boundary, duplicate regex predicate, migration validation и ACL test strength были remediated в cd5af8b4; authoritative ACL/rebuild concurrency remediated позже. Independent post-remediation review found no remaining critical/high fail-open in the A14-specific path; focused differential reviews of the cache, weighted-ranking, attachment integrity, prepared-tsquery, and template-score-contract diffs also found no critical/high fail-open. Template auto-send now fails closed unless candidates carry exact integer scores in `template_integer_confidence_v1`; calibrated scoring is still mandatory before any future non-integer template scorer. Medium residuals are legacy attachment digest backfill and concurrent filesystem mutation, cold-read/full-cache memory cost, lock availability/head-of-line risk, migration production cost, independent externally anchored relevance acceptance, and production-like distribution/concurrency evidence. Это hardened prototype evidence, не production GO. Нужны independent externally anchored relevance acceptance, production-like EXPLAIN/concurrency/memory evidence, production-shaped migration maintenance-window sizing и отдельное решение о stacked/dependent PR после A11.

## Активные блокеры A11 GO

1. **BENCH-BLOCKER:** frozen dev/holdout benchmark из 205 сценариев не выполнен на exact final SHA `887be8f8` или новее. Прежний measurement относится к PR #74 head `93f6a770`, не к PR #105.
2. **BUDGET-BLOCKER:** численная budget proposal подготовлена в `program/A11_BUDGET_PROPOSAL.md` — RouterAI `google/gemini-3.7-flash`, input cap 12.5M, output cap 1.1M, recommended cap **1500 RUB**. Harness-level spending guard реализован и hardened; final independent review записал отсутствие critical/high findings в approved path. Однако owner approval exact final SHA/provider/model/account/artifact path отсутствует. Нельзя запускать полный платный прогон без этого approval и operational single-process discipline.
3. **CONFIG-BLOCKER:** production decision по `AI_JEV_ROUTING`, CHAT/READ/ACT ceilings, `AI_READ_FAST_PATH_ENABLED`, `AI_COMPACT_SPECS_ENABLED`, `AI_RUN_RESULT_REUSE_ENABLED` не зафиксировано. По прежним измерениям fast path разрушал качество и должен оставаться OFF до новых доказательств. Owner matrix подготовлена в `program/A11_OWNER_DECISION_MATRIX.md`.
4. **WATCHDOG-CONFIG-BLOCKER:** process-level kill-after-claim recovery теперь доказан в isolated PG test, но watchdog всё ещё не включён штатно в PM2/ecosystem; требуется осознанное production configuration решение владельца по matrix.
5. **EXTERNAL-CONTOUR-BLOCKER:** external-dependent сценарии (ITINVENT SQL, Exchange, AD, 1C) не имеют approved isolated contour. Design подготовлен в `program/A11_EXTERNAL_CONTOUR_DESIGN.md`: static inventory показывает, что frozen 205-scenario corpus почти не покрывает external tool families; owner должен выбрать approved contour, explicit out-of-scope или honest BLOCKED. Production GO при unresolved critical BLOCKED невозможен.

## Ближайший разрешённый шаг

1. В PR #107 поддерживать полный program register (этот каталог) актуальным.
2. Передать владельцу budget proposal `program/A11_BUDGET_PROPOSAL.md` вместе с external contour design `program/A11_EXTERNAL_CONTOUR_DESIGN.md` и final guard review; paid run разрешён только после explicit owner approval exact final SHA/provider/model/account/artifact path.
3. Проверить CI/review state PR #105 после последних push.
4. Передать draft PR #109 владельцу на review/merge: PR gate green, backend job действительно выполнен; после merge/rebase повторить backend gate PR #108.
5. Для draft PR #108 перед merge выполнить owner/DBA read-only inventory `voice.alembic_version` plus actual schema shape по окружениям; не считать voice remediation merged/production-ready только по pushed branch.
6. Параллельно, без платных вызовов, использовать уже собранное local A14 concurrency/memory evidence для подготовки owner-approved production-like contour; Promptfoo pilot design для OSS-02 подготовлен и ждёт owner approval на offline exact-version pilot.
7. Для A14 не считать prototype production-ready: сначала independent externally anchored relevance acceptance, production-like planner/concurrency/memory contour, production-shaped migration maintenance-window sizing, production-shaped cold-read/memory boundaries, legacy attachment digest inventory/backfill и coordination decision по dependent branch после A11.

## Запрещено сейчас

- merge PR #105 в main;
- deploy/restart/production migration;
- включение fast path/result reuse/compact specs как production optimization без нового independent holdout;
- запуск полного платного benchmark без подтверждённого бюджета;
- перенос raw benchmark artifacts/logs/scratch scripts из PR #74.
