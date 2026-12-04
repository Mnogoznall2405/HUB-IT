# OpenCode Web Tools — security and architecture review

Ветка: `feat/opencode-web-tools`. База сравнения: `870d845a9`. Документ фиксирует финальную независимую проверку и остаточные риски. Он не является разрешением на merge/deploy.

## Verdict

Независимые security и architecture reviews не нашли **BLOCKER** или подтверждённого **HIGH** authorization bypass. Реализация может быть опубликована как feature-branch checkpoint после успешных test/build gates. Merge/deploy остаются заблокированными до живой Exa и live GUI/model acceptance.

## Подтверждённые свойства

1. Sandbox не получает unrestricted network capabilities; public webfetch идёт только через host egress broker.
2. OpenCode остаётся владельцем stock pending permission. Broker не принимает решение за OpenCode, а только связывает уже доставленный stock `once` с одним exact-target egress.
3. Iframe/model не может выполнить permission reply через обычный relay. Top-level WebView2 channel отделён от frame channel; `always` и неизвестные поля отклоняются.
4. `reject` не создаёт consumable use. `once` становится consumable только после stock HTTP 204, живёт не более 30 секунд, является one-time и atomic against replay.
5. Broker повторно читает pending request и сравнивает session/request/action/target с отображёнными данными. Изменение query/URL требует нового approval.
6. Exa работает в двух server-controlled режимах: keyless/free без credential или authenticated с optional server-side `HUB_ASSISTANT_EXA_API_KEY`. Ключ, если задан, передаётся fixed upstream только как `x-api-key`, не попадает в URL/sandbox/config/repository. Отсутствие ключа не открывает дополнительных прав и не ослабляет HUB proxy/RBAC/DLP.
7. Public webfetch ограничен HTTPS GET/443 без body; redirects не следуются host transport, каждый redirect повторно проходит ask/policy. DNS resolution и connect pinned к validated global addresses.
8. Sandbox-controlled web headers удаляются; host подставляет фиксированные `accept`, `content-type`, `user-agent`. Corporate grants/cookies не передаются public websites.
9. Нет второй permission engine в policy/decision sense, второго sandbox network plane или второго document-transfer path.

## Исправленный дефект ревью

Architecture review обнаружил, что `/webfetch/policy` probe и host-side quota расходовались во время pure egress evaluation, до проверки approval. Это позволяло hostile shim жечь quota без действующего разрешения, хотя и не выпускало сетевой запрос.

Исправление: `EvaluateAsync` теперь является pure destination validation, а side-effecting `AuthorizeExecutionAsync` вызывается только после успешного exact-target one-time approval и перед network execution. Regression test подтверждает, что missing/wrong/replayed/revoked approval не вызывает authorization callback, а валидный одноразовый approval вызывает его ровно один раз.

## Остаточные риски

### Medium: quota не является глобально authoritative

Websearch quota хранится в памяти backend process; webfetch quota — в памяти Desktop process. Restart, несколько workers или несколько машин размывают лимит. Если quota является жёстким cost control, нужен центральный durable/shared accounting.

### Medium: audit не compliance-grade

Webfetch audit best-effort и post-hoc. Ошибка backend, network, validation или 429 audit ingestion может оставить выполненный fetch без audit record. Audit cap 240/hour может быть ниже configured webfetch limit 500/hour. Для compliance требуется durable intent/outbox или preflight write.

### Medium: session-generation binding не authoritative

Текущий client часто не имеет реального `sessionGeneration` и использует `g0`. Server-side grant `sid` продолжает проверяться backend, поэтому это не подтверждённый standalone bypass, но documented invariant сильнее фактической защиты. Нужен server-attested session generation/version.

### Medium/inherent: heuristic DLP и prompt injection

DLP блокирует только очевидные secret-like/internal patterns. Пользователь видит exact query/URL и подтверждает его, но semantic corporate data loss не может быть полностью исключён. Web content является untrusted model input и может содержать prompt injection.

### Low: lifecycle UX edges

- Out-of-contract target fail-closed не получает trusted card; пользователю может потребоваться interrupt.
- Empty permission-list snapshot пока не очищает stale card авторитетно; stale card снимается через 404 при попытке ответа.
- При пропущенном terminal event unconsumed capability живёт до конца 30-секундного окна.
- Потребление approval до quota denial может потребовать повторного пользовательского подтверждения после rate-limit rejection.

## Проверки, выполненные в owning environment

- Focused backend pytest: 46/46.
- Focused frontend Vitest: 58/58.
- `Hub.AgentTools.Tests`: 74/74.
- Desktop Release suite с `HUB_RUN_OPENCODE_SHIM_TESTS=1`: см. итоговое число в `OPENCODE_WEB_TOOLS_STATE.md`.
- Real AppContainer controlled-model tests: stock `websearch`, stock `webfetch`, `once`, `reject`, cancellation during ask, redirect requires fresh approval.
- WebView2 runtime check: iframe-origin messages идут в `CoreWebView2Frame.WebMessageReceived`, а не в top-level bridge channel.

## Не подтверждено

- Authenticated Exa end-to-end и реальная стоимость/budget exhaustion: нет production Exa key. Keyless/free end-to-end через HUB proxy подтверждён; provider-side free rate-limit observed as MCP `isError`/`_meta.ai.exa/rateLimited`, while raw HTTP 429 passthrough is covered by a mock regression rather than reliably reproducible live traffic.
- Live GUI acceptance с реальной DeepSeek для поиска, чтения источников, Word/Excel отчётов, отмены и ошибок провайдера.
- Compliance-grade audit и централизованная authoritative quota.

## Вывод

Security boundary реализована корректно для controlled pilot feature branch. Не выполнять merge/production deploy до закрытия live acceptance и явного решения по quota/audit/session-generation ограничениям.
