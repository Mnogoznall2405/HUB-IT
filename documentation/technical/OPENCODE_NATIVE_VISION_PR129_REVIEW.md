# PR #129 Native OpenCode Vision — независимый review

Дата: 2026-12-05. Обновлённый review HEAD: `06fd993d9`.

## Executive summary

| Severity | Count |
|---|---:|
| Critical | 0 |
| High | 0 |
| Medium | 0 |
| Low / informational | 2 |

**Recommendation:** APPROVE для продолжения draft integration review: критических, high и medium security/verification findings в проверенном diff после follow-up fixes не осталось. PR всё ещё не следует merge/deploy в этом scope: нужна координация интеграционного стека PR #125/#126/#127 и обычный финальный CI/review gate. Оставшиеся low/informational ограничения задокументированы ниже.

**Проверенные высокорискованные области:**

- AppContainer/pipe broker, egress policy, cancellation и per-user runtime lifetime;
- upload provenance, path validation, reparse/hard-link checks и SHA-256 verification;
- frontend WebView2/frame bridge, request classification, body and rate limits;
- FastAPI assistant gateway, bounded body reading, JSON validation, image normalization и upstream streaming;
- pinned OpenCode shim/GUI patch chain, artifact hashes и reproducible build inputs;
- live Desktop/WebView2/DeepSeek evidence.

## Positive security evidence

1. Vision egress выключен по умолчанию: `HUB_ASSISTANT_VISION_EXTERNAL_ENABLED` default `false`; attachments advertise только для vision-capable aliases.
2. Backend canonicalization строго декодирует data URL, проверяет MIME/dimensions/pixel/frame budgets, применяет EXIF orientation и пересоздаёт image из clean pixel buffer. Output metadata, ICC/XMP/EXIF/unknown chunks/trailing bytes удаляются конструктивно и проверяются byte-level tests.
3. Shim egress остаётся host/permission allowlist-based. 6 MiB body budget применяется только exact configured LLM `chat/completions` URL; остальные endpoints сохраняют 1 MiB shim cap. Broker добавляет independent exact-path body permits и buffered-memory accounting.
4. Upload provenance не сводится к regex `input/uuid.ext`: файл должен быть завершённым upload этого же per-employee broker instance, лежать в canonical isolated `input`, совпадать по size/SHA-256, не быть reparse point/hard link и при первом использовании привязывается к OpenCode session.
5. Мультимодальная история ограничена и байтами, и количеством images; compaction заменяет старые изображения явным текстом и не переписывает user-visible history.
6. Upstream stream cancellation закрывает owned transport stream даже когда iterator заблокирован в `next()`; backend regression tests проходят.

## Findings

### FIXED — Medium: slow authenticated request body мог удерживать gateway connection неограниченно

**Location:** `WEB-itinvent/backend/assistant_gateway/router.py`, `_read_bounded_request_body`.

**Evidence:** первоначальный streaming reader ограничивал только суммарный размер, но не имел idle timeout. Authenticated client мог отправлять по одному byte с паузами, удерживая connection/request task. Это не bypass 6 MiB cap, но resource-retention DoS.

**Resolution:** fixed in `1e178c8af` — gateway использует существующий `read_body_limited` с idle timeout 15s; stalled/disconnected body возвращает 408. Regression test `test_bounded_gateway_body_read_times_out_a_stalled_stream` passed; backend suite 89/89 passed.

### FIXED — Medium: normalization semaphore не являлся полным admission control для multimodal memory

**Location:** `WEB-itinvent/backend/assistant_gateway/router.py`, `_VISION_NORMALIZATION_CONCURRENCY = 2` и call site около `normalize_gateway_request`.

**Evidence:** semaphore ограничивает число одновременных Pillow jobs и controlled benchmark показал benefit (4 concurrent requests × 2 images: peak RSS 183.9 MiB при concurrency 2 против 240.7 MiB при 4). Но уже прочитанные request bodies, JSON payloads, base64 strings и normalized outgoing payloads могут накапливаться в ожидающих requests и во время provider streaming. Accounting limit 16 MiB не ограничивает реальный RSS.

**Impact:** authenticated/user-influenced clients могут создать память выше ожидаемой даже без превышения per-request caps. Это не unbounded image decode, но и не полный memory admission control.

**Resolution:** fixed in `06fd993d9`. Gateway теперь допускает не более двух concurrent vision request lifecycles. Large/unknown-length bodies acquire admission перед чтением; small image payloads acquire после classification и перед normalization. Lease удерживается через normalization и upstream streaming и освобождается на success/error/cancellation. Oversubscribed requests получают bounded 429. Regression test проходит; backend suite 90/90 passed. Controlled benchmark после fix: 4 concurrent requests ×2 images → два 200 и два 429; при normalization limit 2 duration 255.7 ms, peak RSS 182.3 MiB, RSS delta 60.0 MiB вместо прежнего delta 118.3 MiB при четырёх admitted lifecycles.

### FIXED — Medium / UX verification: combined rapid acceptance исчерпывал interactive frame-bridge quota

**Evidence:** первый combined live run после rebuild: picker PASS, paste PASS, dnd FAIL (`llmCalls: []`, prompt/attachment visible, ответ отсутствует). Isolated retry dnd через ~45 секунд: PASS, reply `370992, yellow, circle`, 2 successful LLM calls.

**Assessment:** это не доказанный product defect, потому что retry прошёл и harness использует synthetic `DataTransfer` plus fixed sleeps. Но это и не идеально repeatable acceptance. Возможные causes: race вокруг completion of chunked upload/send enablement, transient broker/frame failure либо request-rate interaction. Логи не содержат достаточного correlated evidence.

**Resolution:** instrumented exact traffic показал root cause: stock GUI создал 120 non-upload requests менее чем за 40 секунд rapid acceptance, исчерпав quota 120/minute; последующие session/model/permission requests silently dropались mediator и зависали в iframe bridge, а upstream `server thrashing detected` был вторичным симптомом. Fixed in `65db75b7c`: interactive budget 300/minute, upload chunks 600/minute, combined total ceiling 600/minute, throttled request получает один terminal error frame вместо silent drop. Instrumented combined run after fix: picker/paste/dnd PASS, rate-limit events 0. Final committed-code run: picker/paste/dnd PASS. Frontend regression tests 33/33 passed.

### Low / informational — provenance гарантия действует на validation boundary, не на всё время чтения runtime

**Evidence:** broker повторно проверяет canonical path/size/SHA-256/reparse/hard-link перед допуском image prompt. Однако после validation isolated runtime читает file сам; HUB не удерживает immutable fd/snapshot на всё время чтения. Внутри employee AppContainer это принятый trust boundary, но формулировка «не может быть подменён после загрузки» должна пониматься как «любое подменённое состояние обнаруживается при validation boundary», а не как absolute rollback protection.

### RESOLVED / informational — upload chunk quota теперь обоснован measured transport и active-upload bound

**Evidence:** upload chunks получили отдельный quota 600/minute против interactive 120/minute, а chunk вырос до 64 KiB. Worst-case schema-valid request rate стал выше, хотя всё ещё bounded (active requests 16, active uploads 4, max file 8 MiB, total upload 64 MiB, per-endpoint body caps). Это не bypass broker validation, но quota `600` выбрана as transport budget, а не измеренным minimum.

**Resolution evidence:** live instrumented brokered upload показал 23 chunks, median около 7 ms и steady-state 3–15 ms; первый chunk включал startup/provenance cost 898 ms. Max 8 MiB file requires 128 chunks. Active upload cap is 4, so worst legitimate concurrent full-size burst is 512 chunks/minute. Quota 600/minute gives only ~17% headroom and is therefore a bounded near-minimum operational budget, not an arbitrary large allowance. Combined total bridge ceiling is also 600/minute.

## Architecture review

Архитектура сохранена: web frontend остаётся тонким mediator, Desktop — WebView2 shell + broker/policy boundary, business logic и LLM authorization остаются в backend `shared/llm`, OpenCode используется через pinned stock patches rather than parallel vision implementation. Это соответствует repository invariants.

Главные architectural risks являются operability risks, не design violations:

- upstream patch chain v2.4.2 крупная и требует дисциплины hash/apply validation; mitigated exact manifests and successful `git apply` checks;
- broker protocol содержит несколько overlapping limits (frame, endpoint body, aggregate egress, frontend body/rate); они задокументированы tests, но требуют preserving comments/manifests;
- router координирует transport admission, normalization и streaming. Текущий diff допустим, но дальнейший рост стоит выносить в отдельный service только отдельным refactoring task; в этом PR архитектуру не меняли.

## Performance review

Подтвержденные measurements:

| Check | Result |
|---|---|
| Pillow normalization, 4 concurrent requests ×2 images, concurrency 1/2/4 | 579.9/490.2/467.4 ms; peak RSS 157.4/183.9/240.7 MiB |
| Upload chunks 48→64 KiB | 6 MiB: 128→96 roundtrips (-25%); 8 MiB: 171→128 (-25.1%); live steady-state chunk roundtrip 3–15 ms, median около 7 ms |
| GUI reproducible build | success; final bundle contains exact `i+=65536` chunk loop |
| Photon worker | runtime artifact executed resize request and returned output image |
| Pinned runtime proof | passed with PNG >1 MiB, real pinned shim/AppContainer |

Caveat: chunk-count table is transport arithmetic; live roundtrip measurement covered 0.4–0.5 MiB images, not a full physical network production benchmark. Memory benchmark is controlled local ASGI, not production load.

## Interface/accessibility/layout review

Новый пользовательский UI почти отсутствует: используется stock OpenCode attachment picker/paste/drop surface, а HUB patch меняет transport/attachment destination. В evidence все три keyboard/pointer/input mechanisms завершились успешно в final retry evidence; controls находились по accessible role/name (`Новая сессия`, `Отправить`, `Добавить изображения и файлы`). Не выполнялись полноценные screen-reader, contrast, RTL, zoom и motion audits stock OpenCode GUI; это verification limitation, а не approval всего upstream UI.

No actionable HUB-diff-specific accessibility/layout/UI-polish findings were confirmed.

## Verification performed

- Python targeted backend suite: **90/90 passed** after lifecycle admission fix.
- Frontend frame bridge suite: **33/33 passed** after rate-control fix.
- Desktop targeted suites earlier at final transport state: **142/142 passed**; broker/provenance suite **105/105 passed**.
- Pinned runtime integration proof with real shim/AppContainer: **passed** for brokered PNG >1 MiB → stock files[] → exact LLM completions request → `image_url`/`data:image` → mock gateway.
- Shim patch chain and GUI patch chain: `git apply` succeeded against pinned upstream commit.
- GUI build with exact manifest validation: **success**; temporary run workspace auto-cleaned; final bundle contains 64 KiB chunking.
- Live Desktop/WebView2/DeepSeek:
  - picker PASS: `445643, red, triangle`;
  - paste PASS: `989398, green, square`;
  - dnd PASS in final combined committed-code run: `370992, yellow, circle`.

## Verification limits

- Не выполнялся production deployment или test на production.
- Не проверялось, что внешний provider прекращает billing/compute после client cancellation; доказано только закрытие HUB-owned upstream stream.
- Не выполнялся multi-process/multi-user production-scale load test.
- Не выполнялся full upstream OpenCode accessibility audit.
- DnD использует real WebView event dispatch/DataTransfer, но не physical OS drag gesture.
- Full upstream accessibility/RTL/zoom audit остаётся вне scope.
