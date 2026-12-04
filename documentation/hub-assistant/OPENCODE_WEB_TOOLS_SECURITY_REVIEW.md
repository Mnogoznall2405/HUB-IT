# OpenCode Web Tools — security and architecture review

Ветка: `feat/opencode-web-tools`. Последний проверенный implementation checkpoint для security boundaries: `06380c447d74d9dfee7d693c604456932f3504f4`; последующие изменения на момент документа ограничены документацией. Документ фиксирует доказательства и остаточные риски. Он не является разрешением на merge/deploy.

## Verdict

Security boundaries подтверждены regression и limited live acceptance, но integration readiness пока не подтверждена: остаются реальные merge/semantic conflicts с PR #125/#126, незавершённая полная live matrix и незавершённые повторные independent reviews. Нельзя трактовать green isolated PR Gate как готовность трёх PR к совместной интеграции.

## Подтверждённые свойства

1. Sandbox не получает unrestricted network capabilities; public webfetch идёт только через host egress broker.
2. OpenCode остаётся владельцем stock pending permission. Broker не принимает решение за OpenCode, а связывает уже доставленный stock `once` с одним exact-target egress.
3. Iframe/model не может выполнить permission reply через обычный relay. Top-level WebView2 channel отделён от frame channel; `always` и неизвестные поля отклоняются. Browser check подтверждает trusted click/keyboard и отказ synthetic click.
4. `reject` не создаёт consumable use. `once` становится consumable только после stock HTTP 204, живёт не более 30 секунд, является one-time и atomic against replay.
5. Broker повторно читает pending request и сравнивает session/request/action/target с отображёнными данными. Изменение query/URL требует нового approval.
6. Exa работает только в authenticated mode с обязательным server-side `HUB_ASSISTANT_EXA_API_KEY`. Ключ передаётся upstream только как `x-api-key`, не попадает в URL/sandbox/config/repository/frontend/Desktop/model context. Отсутствие ключа — fail-closed `503`; webfetch от ключа не зависит. В rebuilt authenticated-only shim удалена provider/keyless registration ветка: stock shim регистрирует Exa только при injected `HUB_EXA_MCP_ENDPOINT` и требует HUB approval header. Successful MCP result строго проецируется в bounded text `content`; provider metadata/unknown fields не пересылаются, malformed response и exact/normalized secret reflection отклоняются.
7. Public webfetch ограничен HTTPS GET/443 без body; redirects не следуются host transport, каждый redirect повторно проходит ask/policy. DNS resolution и connect pinned к validated global addresses.
8. Sandbox-controlled web headers удаляются; host подставляет фиксированные `accept`, `content-type`, `user-agent`. Corporate grants/cookies не передаются public websites.
9. Нет второй permission engine в policy/decision sense, второго sandbox network plane или второго document-transfer path.
10. Durable quota/audit ledger не хранит raw query, URL body, response body, secrets или model content. `audit_enabled=false` отключает readable metadata logging, но не отключает authoritative operation ledger.
11. PostgreSQL concurrency использует lock-before-idempotency ordering и stable sorted quota keys. Terminal completion теперь проходит bounded transient-lock retry. Hourly admin statistics имеют `authorized_at`-leading index. После performance review counters читаются одним conditional aggregate scan вместо повторных COUNT/SUM scans внутри serialized admission critical section.

## Проверки, выполненные в owning environment

- Backend assistant regression на implementation checkpoint `06380c447`: **106 passed, 2 skipped**; после финальных UX/performance fixes focused web regression: **40 passed, 2 skipped**; migration index regression: **1 passed**.
- Loopback PostgreSQL fresh `_test` database: concurrent idempotent admission, budget/global quota behavior и exactly-once terminal transition — **passed**. Ранее на изолированном PostgreSQL подтверждены restart persistence и fail-closed database outage.
- Frontend targeted tests: **46 passed** для `AiAgent`/bridge lifecycle и **10 passed** для settings/admin workspace.
- Browser lifecycle check на 1200px/320px: trusted activation, synthetic-click rejection, stale-card advance, overflow behavior и authoritative empty snapshot — **PASS**.
- Desktop Release with authenticated-only shim kit: **2503/2503 passed** with `HUB_RUN_OPENCODE_SHIM_TESTS=1`.
- Limited live acceptance: real pinned shim/AppContainer broker path, real DeepSeek, exact approved public query, HUB Gateway, authenticated Exa — **passed**. После strict projection повторный end-to-end прогон также прошёл; ledger: one `websearch/succeeded/ok`, HTTP 200, 14474 response bytes, estimated cost `$0.007000` (estimate, not provider billing). LLM usage в первом прогоне: 6623 + 11071 tokens.

## Остаточные риски

### High/integration: PR #125/#126 compatibility

PR #125 conflicts in `assistant_gateway/router.py` and tests: it adds grant rate limiting and a different binding/test contract. Resolution must preserve both rate limiting and server-attested `sg/bid` semantics. PR #126 conflicts in runtime validation tests, artifact manifests and build scripts; its deny-all edit/web assumptions must be resolved with #127 conditional web policy, followed by a full combined artifact rebuild. `assistant_web_operations` migration `20261204_0188` currently descends from `0185` because `0186/0187` belong to the parallel chain; final integration must renumber or add an integrator migration after the actual merged base.

### Medium: incomplete live matrix

Не подтверждены живые сценарии нормативных документов, сравнения оборудования, нескольких независимых исследований, Word/Excel из веб-источников, live cancel, исчерпания квоты в GUI и одновременной работы нескольких сотрудников. Controlled fixtures покрывают часть provider failures, но не заменяют live matrix.

### Medium: broker-local trusted-click proof

Backend авторитетно проверяет assistant grant, RBAC, quota и audit, но не может независимо доказать, что обладатель grant действительно нажал trusted approval в Desktop. Grant по контракту проходит через top-level frontend для handoff в Desktop, поэтому владелец grant, скомпрометированный renderer/XSS или deliberate out-of-band API caller может вызвать websearch напрямую без нового пользовательского click. Такой вызов остаётся ограничен per-user RBAC, server quota/budget и durable audit, но exact-once click enforcement гарантируется только внутри некомпрометированного Desktop broker path. Это осознанная trust boundary текущей архитектуры; если требование строже, нужен отдельный broker credential/attestation design, который не раскрывается renderer.

### Medium: потеря terminal outcome при продолжительной недоступности backend

Обязательная запись существует до внешнего запроса. Отзыв permission/feature после authorization больше не мешает terminal ingestion, а host повторяет callback с bounded retry. При продолжительном сбое между внешним запросом и фиксацией результата запись и расход квоты сохраняются, но outcome может остаться `authorized`. Такой случай нельзя отображать как успешный или автоматически разрешать повторное выполнение. Retention/archival policy не выбрана и не реализована.

### Medium/inherent: heuristic DLP и prompt injection

DLP блокирует только очевидные secret-like/internal patterns. Пользователь видит exact query/URL и подтверждает его, но semantic corporate data loss не может быть полностью исключён. Web content является untrusted model input и может содержать prompt injection.

### Low: lifecycle и performance limits

- Out-of-contract target fail-closed не получает trusted card; пользователю может потребоваться interrupt.
- При пропущенном terminal event unconsumed capability живёт до конца 30-секундного окна.
- Потребление approval до quota denial может потребовать повторного пользовательского подтверждения после rate-limit rejection.
- Global quota row intentionally serializes exact quota decisions. Это приемлемо для текущих configured rates, но является known contention ceiling.
- Websearch создаёт fresh operation UUID intentionally: каждая одобренная пользователем попытка является отдельной potentially billable operation; lost response не должен silently reuse approval.

## Не подтверждено

- Реальная стоимость/budget exhaustion и живой provider-side HTTP 429. HTTP 401 при недействительном ключе и HTTP 429 passthrough проверены controlled regression tests.
- Нажатие approval вручную в production-like Desktop GUI. Программный trusted-path contract и browser trusted-click boundary проверены отдельно.
- Live account-switch/revocation matrix in real WebView2 after the final lifecycle patch.
- Итоговое повторное independent security/architecture/integration review на последнем HEAD. Если review не завершено или недоступно, это не approve.

## Вывод

Не выполнять merge/production deploy. Следующий допустимый шаг — завершить independent reviews, разрешить интеграционную очередь PR #125/#126/#127 с пересборкой combined artifacts и Alembic chain, затем повторить полные gates и расширенную live acceptance на exact merged HEAD.
