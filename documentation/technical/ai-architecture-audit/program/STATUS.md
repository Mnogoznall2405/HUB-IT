# HUB Assistant Program — STATUS

Обновлено: 2026-11-29. Этот файл — оперативный статус программы A11–A24. Источник истины по этапам — `AI_EVOLUTION_A11_A24_ROADMAP.md`; здесь фиксируются только проверенные состояния, exact SHA и ближайший разрешённый шаг.

## Текущее состояние

| Область | Состояние | Доказательство / SHA |
| --- | --- | --- |
| Управляющий PR | PR #107, draft, documentation-only | ветка `docs/ai-assistant-a11-a24-roadmap` |
| A11 Release Candidate | PR #105 обновлён review fixes, benchmark pack, recovery proof, characterization fix и hardened benchmark budget enforcement | head `9edb8dd4` |
| A11 verdict | **BLOCKED / NO-GO для production merge** | нет full frozen eval на exact final SHA; нет подтверждённого бюджета; не решены routing/watchdog production flags |
| A14 prototype | Dependent thematic branch `feat/a14-kb-fts-retrieval` pushed, base A11 `cae317fd` | head `afc39995`; hardened representative-style quality probe v3 passed predeclared curated synthetic gates with PostgreSQL backend attribution; broad-query prepared-statement latency cliff locally remediated; template auto-send score-contract misuse is fail-closed; prototype remains behind `AI_KB_PG_HYBRID_FTS_ENABLED=0` default and is not merge-ready |
| Voice migration infra | Independent main-based branch `fix/voice-runtime-migrations` pushed | head `fa0b8625`; Alembic DDL ownership + integrity gate remediated, 13/13 local disposable-PG tests passed; draft PR #108 created; release-gated on owner/DBA environment inventory |
| Dependency CI infra | Independent main-based branch `fix/pillow-constraint` pushed | head `fcd06370`; draft PR #109 green with backend gate actually executed; fixes Pillow constraint, dependency-file CI classification/cache key, explicit test env, stale migration assertion, and missing ldap3 declaration |
| A12/A13/A15+ | Implementation PR не начаты | независимый non-paid OSS-01 baseline завершён; остальные этапы только design/eval preparation |

## Последние подтверждённые проверки A11

Последний полный exact-SHA runtime gate выполнялся на `cae317fd`. Последующие commits `48d830c7` и `9edb8dd4` ограничены benchmark harness/pack/tests и не изменяют runtime service, migration DDL или serialization implementation; тем не менее они не являются повторным exact-SHA runtime gate на `9edb8dd4`:

- PostgreSQL serialization gate на изолированном PostgreSQL 17.6: **23 passed** повторён на exact final SHA `cae317fd`, включая cross-process kill-after-claim recovery proof.
- Migration rehearsal на изолированном PostgreSQL повторён на exact final SHA `cae317fd`: **PASS** (`scope=all`, `scope=app`, `scope=chat`, `0185 → 0186 → downgrade 0185 → re-upgrade`, prefix `a11migb6ffdf79d2`, 14.2s).
- Focused post-review suite: **46 passed**.
- AI regression suite после исправлений: **302 passed**.
- Exact-SHA focused rerun на `cae317fd`: `test_ai_run_serialization_pg.py + test_e2e_ai_draft_reliability.py` — **71 passed**; characterization/streaming transport включён в этот результат.


### Benchmark spending guard hardening на `9edb8dd4`

- deterministic guard tests: **15 passed**;
- compile checks и `git diff --check`: PASS;
- seed-only validation: **205 scenarios**, `provider_calls=0`, works without token caps and even with default `--jev 1` because no paid path starts;
- paid run without explicit input/output caps: exit 1 refusal;
- paid run with `--jev 1`: exit 1 refusal because JEV is outside the guard;
- integration probe with dummy key and caps `1`: physical `chat.completions.create` boundary aborted before provider network call, `budget_aborted=true`, durable `<artifact>.budget.json` written; no real paid provider call performed.

Guard scope после hardening: physical OpenAI-compatible completion attempts, including retries/fallbacks, memory/planner/summarizer and vision/text paths through the same SDK. Streaming usage is accounted after stream consumption; interrupted streams remain conservatively charged. Resume requires a durable ledger and matching immutable configuration/caps. Inherited shell provider credentials are scrubbed; only an explicit dotenv can supply the approved provider key. Budget-sensitive --set overrides, including AI_JEV_ROUTING/model/provider/URL/credentials, are refused. JEV remains explicitly out of scope and fail-closed.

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

1. **BENCH-BLOCKER:** frozen dev/holdout benchmark из 205 сценариев не выполнен на exact final SHA `cae317fd` или новее. Прежний measurement относится к PR #74 head `93f6a770`, не к PR #105.
2. **BUDGET-BLOCKER:** численная budget proposal подготовлена в `program/A11_BUDGET_PROPOSAL.md` — RouterAI `google/gemini-3.7-flash`, input cap 12.5M, output cap 1.1M, recommended cap **1500 RUB** — но owner approval отсутствует и harness-level spending guard ещё не реализован. Нельзя запускать полный платный прогон без обоих условий.
3. **CONFIG-BLOCKER:** production decision по `AI_JEV_ROUTING`, CHAT/READ/ACT ceilings, `AI_READ_FAST_PATH_ENABLED`, `AI_COMPACT_SPECS_ENABLED`, `AI_RUN_RESULT_REUSE_ENABLED` не зафиксировано. По прежним измерениям fast path разрушал качество и должен оставаться OFF до новых доказательств. Owner matrix подготовлена в `program/A11_OWNER_DECISION_MATRIX.md`.
4. **WATCHDOG-CONFIG-BLOCKER:** process-level kill-after-claim recovery теперь доказан в isolated PG test, но watchdog всё ещё не включён штатно в PM2/ecosystem; требуется осознанное production configuration решение владельца по matrix.
5. **EXTERNAL-CONTOUR-BLOCKER:** external-dependent сценарии (ITINVENT SQL, Exchange, AD, 1C) не имеют approved isolated contour. Design подготовлен в `program/A11_EXTERNAL_CONTOUR_DESIGN.md`: static inventory показывает, что frozen 205-scenario corpus почти не покрывает external tool families; owner должен выбрать approved contour, explicit out-of-scope или honest BLOCKED. Production GO при unresolved critical BLOCKED невозможен.

## Ближайший разрешённый шаг

1. В PR #107 поддерживать полный program register (этот каталог) актуальным.
2. Реализовать deterministic harness-level spending guard (`--max-input-tokens`, `--max-output-tokens`, `--max-llm-calls` или эквивалент) до любого paid run; budget proposal передан владельцу в `program/A11_BUDGET_PROPOSAL.md`, а external contour design — в `program/A11_EXTERNAL_CONTOUR_DESIGN.md`.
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
