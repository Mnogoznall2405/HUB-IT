# OpenCode Web Tools — security and architecture review

Ветка: `feat/opencode-web-tools`. База сравнения: `870d845a9`. Документ фиксирует финальную независимую проверку и остаточные риски. Он не является разрешением на merge/deploy.

## Verdict

Ранее проведённые security и architecture reviews относятся к первому срезу web tools. Для текущего PR независимое повторное ревью, PostgreSQL multi-worker проверка и live GUI/model acceptance остаются обязательными; данный документ не подтверждает integration readiness.

## Подтверждённые свойства

1. Sandbox не получает unrestricted network capabilities; public webfetch идёт только через host egress broker.
2. OpenCode остаётся владельцем stock pending permission. Broker не принимает решение за OpenCode, а только связывает уже доставленный stock `once` с одним exact-target egress.
3. Iframe/model не может выполнить permission reply через обычный relay. Top-level WebView2 channel отделён от frame channel; `always` и неизвестные поля отклоняются.
4. `reject` не создаёт consumable use. `once` становится consumable только после stock HTTP 204, живёт не более 30 секунд, является one-time и atomic against replay.
5. Broker повторно читает pending request и сравнивает session/request/action/target с отображёнными данными. Изменение query/URL требует нового approval.
6. Exa работает только в authenticated mode с обязательным server-side `HUB_ASSISTANT_EXA_API_KEY`. Ключ передаётся fixed upstream только как `x-api-key`, не попадает в URL/sandbox/config/repository/frontend/Desktop/model context. Отсутствие ключа — fail-closed `503`; webfetch от ключа не зависит.
7. Public webfetch ограничен HTTPS GET/443 без body; redirects не следуются host transport, каждый redirect повторно проходит ask/policy. DNS resolution и connect pinned к validated global addresses.
8. Sandbox-controlled web headers удаляются; host подставляет фиксированные `accept`, `content-type`, `user-agent`. Corporate grants/cookies не передаются public websites.
9. Нет второй permission engine в policy/decision sense, второго sandbox network plane или второго document-transfer path.

## Исправленный дефект ревью

Architecture review обнаружил, что `/webfetch/policy` probe и host-side quota расходовались во время pure egress evaluation, до проверки approval. Это позволяло hostile shim жечь quota без действующего разрешения, хотя и не выпускало сетевой запрос.

Исправление: `EvaluateAsync` теперь является pure destination validation, а side-effecting `AuthorizeExecutionAsync` вызывается только после успешного exact-target one-time approval и перед network execution. Regression test подтверждает, что missing/wrong/replayed/revoked approval не вызывает authorization callback, а валидный одноразовый approval вызывает его ровно один раз.

## Остаточные риски

### Открыто: PostgreSQL multi-worker proof

Оба инструмента используют общий ledger. Лимиты, бюджет и регистрация операции проверяются в одной транзакции с блокировкой ключей квоты. SQLite regression не доказывает конкурентную семантику PostgreSQL и не заменяет её проверку.

### Medium: потеря terminal outcome при недоступном backend

Обязательная запись существует до внешнего запроса. При сбое между внешним запросом и фиксацией результата запись и расход квоты сохраняются, но outcome может остаться неизвестным. Такой случай нельзя отображать как успешный или автоматически разрешать повторное выполнение.

### Исправлено: client-selected session generation

Gateway derives a positive 48-bit session generation from the authenticated server session ID, not from the client. Native open and grant renewal verify the signed grant via `/grant/binding`: subject, generation and binding ID must match. Missing and inconsistent claims fail closed. Live WebView2 account switch and final combined PR #125/#126 validation remain open.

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

- Реальная стоимость/budget exhaustion и живой provider-side HTTP 429. Authenticated end-to-end через HUB proxy подтверждён реальным ключом; HTTP 401 при недействительном ключе и HTTP 429 passthrough проверены controlled regression tests.
- Live GUI acceptance с реальной DeepSeek для поиска, чтения источников, Word/Excel отчётов, отмены и ошибок провайдера.
- Конкурентность PostgreSQL, восстановление terminal outcome при DB/backend outage и итоговое независимое ревью.

## Вывод

Контрольные тесты подтверждают часть границ безопасности. Не выполнять merge/production deploy: остаются live acceptance, PostgreSQL proof и проверка объединённого результата PR #125/#126/#127.
