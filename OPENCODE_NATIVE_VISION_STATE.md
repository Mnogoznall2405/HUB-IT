# OpenCode Native Vision — состояние PR #129

Обновлено: 2026-12-05. Проверенный code HEAD ветки `feat/opencode-native-vision`: `06fd993d9`.

## Главный результат

Сквозная мультимодальность доказана на реальной цепочке:

`HUB Desktop/WebView2 → stock OpenCode GUI → Broker/AppContainer → HUB Assistant Gateway → DeepSeek`

Финальный combined rapid picker+paste+DnD прогон на текущем коде завершился без failure и без событий rate-limiting для legitimate stock GUI traffic. DeepSeek правильно распознала визуальные идентификаторы, отсутствующие в prompt, имени файла и metadata:

| Сценарий | Механизм | Изображение | Ответ модели | Итог |
|---|---|---|---|---|
| Native file picker | real OS file chooser | `visual-picker.png`, 475246 bytes | `445643, red, triangle` | PASS |
| Ctrl+V | real Windows clipboard file drop list | `visual-paste.png`, 427521 bytes | `989398, green, square` | PASS |
| Drag & Drop | WebView `DataTransfer` events | `visual-dnd.png`, 523234 bytes | `370992, yellow, circle` | PASS |

Evidence: `C:\Project\opencode-artifacts\vision-desktop-liveqa\live\acceptance-evidence\`. Caveat: DnD проверен на реальном WebView event layer через synthetic `DataTransfer`; это не физический OS drag gesture.

Отдельно пройден pinned-runtime proof с настоящим pinned shim/AppContainer: brokered PNG >1 MiB → stock `files[]` → exact configured LLM completions endpoint → `image_url`/`data:image` → Broker → mock Gateway.

## Зафиксированные инкременты

- canonical image re-encode из clean pixel buffer; byte-level adversarial tests для ICC/EXIF/XMP/unknown chunks/trailing/polyglot/animation inputs;
- upload provenance: broker-owned completed upload, canonical isolated `input`, size+SHA-256 verification, no reparse point/hard link, first-use session binding;
- stock GUI `{uri,name}` image file shape принимается, MIME выводится из validated brokered extension;
- 6 MiB multimodal egress только для exact configured LLM completions URL; остальные endpoints сохраняют tighter limits;
- bounded gateway request body + 15s idle timeout для stalled bodies;
- bounded lifecycle admission для vision requests: не более двух concurrent multimodal lifecycles; избыток получает bounded 429 до чтения large body или до normalization, lease удерживается через normalization и upstream streaming;
- cancellation закрывает blocked upstream stream и освобождает HUB-owned transport resources;
- Photon worker entrypoint действительно упакован и выполняет image resize через Photon WASM;
- multimodal history compaction ограничена byte budget и image-count trigger 6/target 4;
- upload chunks увеличены 48→64 KiB только для `/api/hub-documents/upload`;
- frame bridge rate control исправлен по measured stock traffic: interactive 300/minute, upload chunks 600/minute, combined total 600/minute; throttled request получает один маленький terminal error frame вместо silent drop;
- CI patch hygiene исправлена без отключения проверки.

## Диагностика и resolution combined instability

Instrumented live console показала exact root cause: stock OpenCode GUI создал 120 non-upload interactive requests менее чем за 40 секунд rapid acceptance; rolling quota 120/minute была полностью исчерпана. После этого mediator silently drop'нул legitimate `session/model/permission/form/worktree/info` requests, stock iframe bridge удерживал их до собственного timeout, а upstream request queue сообщал `server thrashing detected` как вторичный симптом.

Resolution в `65db75b7c`:

- legitimate interactive budget увеличен до 300/minute с запасом от measured burst;
- combined total ceiling 600/minute сохраняет bounded abuse defense;
- throttled request завершается одним `opencode.responseEnd` error `hub.bridge.request-limit`, поэтому iframe не зависает на 60 секунд и не создаёт retry storm;
- regression tests покрывают interactive hard cap, upload bucket и combined total cap.

После исправления instrumented combined run: **picker PASS, paste PASS, dnd PASS; rate-limited events: 0**. Финальный run на committed code без debug instrumentation также: **picker PASS, paste PASS, dnd PASS**.

## Проверки

- Python targeted backend suite после lifecycle admission: **90/90 passed**.
- Frontend `opencodeFrameBridge.test.js`: **33/33 passed**.
- Desktop targeted suites at final transport state: **142/142 passed**; broker/provenance suite **105/105 passed**.
- Pinned runtime integration proof: **passed**.
- Shim/GUI patch chains: успешно применяются `git apply` к pinned upstream commit.
- Reproducible shim build: success; exact manifest validation.
- Reproducible GUI build: success; final bundle содержит exact `65536` upload chunk loop; temporary multi-GB workspace auto-cleaned.
- Controlled concurrency benchmark после admission: 4 concurrent requests ×2 images; только 2 lifecycles admitted, 2 получили 429. При normalization semaphore setting 2: 255.7 ms, peak RSS 182.3 MiB, RSS delta 60.0 MiB. До admission concurrency 4 достигал RSS delta 118.3 MiB; теперь excess work rejected instead of queued.
- Live upload roundtrips из instrumented brokered run: 23 chunks, median около 7 ms, steady-state 3–15 ms; первый chunk включал startup/provenance cost 898 ms. Max 8 MiB file требует 128 chunks. При active upload cap 4 worst-case legitimate burst — 512 chunks/minute; quota 600/minute даёт только ~17% headroom и поэтому является обоснованным bounded minimum, а не произвольным large allowance.

## Acceptance matrix

| Item | Status |
|---|---|
| picker live DeepSeek proof | PASS |
| paste live DeepSeek proof | PASS |
| drag-and-drop live DeepSeek proof | PASS |
| combined rapid picker+paste+dnd matrix | PASS |
| pinned runtime real-shim proof >1 MiB | PASS |
| canonical metadata stripping regression tests | PASS |
| provenance boundary tests | PASS |
| cancellation regression tests | PASS |
| multimodal lifecycle admission tests | PASS |
| Photon worker proof | PASS |
| GUI/shim reproducible builds | PASS |

## Оставшиеся риски и ограничения

1. **Provenance guarantee — validation boundary.** Любое изменение файла обнаруживается при validation по size/SHA-256/reparse/hard-link, но broker не удерживает immutable snapshot на всё время чтения isolated runtime.
2. Не доказано прекращение billing/compute на стороне внешнего provider после cancellation; доказано только закрытие HUB-owned upstream stream.
3. Controlled memory/concurrency benchmark является local ASGI measurement, не production multi-process load proof.
4. DnD evidence использует real WebView event dispatch, но не physical OS drag gesture.
5. Full upstream OpenCode accessibility/contrast/RTL/zoom audit не выполнялся; HUB diff не добавляет нового самостоятельного UI surface.

Независимый consolidated review: `documentation/technical/OPENCODE_NATIVE_VISION_PR129_REVIEW.md`.

## Integration coordination

Проверка git graph после final hardening:

- `origin/feat/oc-opencode-desktop-integration` (`870d845a9`) полностью содержится в `feat/opencode-native-vision`; у base integration branch нет unmerged commits относительно PR #129.
- PR #125/#126/#127 являются divergent integration-stack heads и затрагивают overlapping high-risk files, особенно `assistant_gateway/router.py`, `profile.py`, `opencodeFrameBridge.js`, broker/policy и opencode-gui patches. Их нельзя считать семантически согласованными только по успешному textual merge.
- Поэтому безопасный порядок: сначала интегратор должен выбрать canonical stacking/merge order для #125/#126/#127, затем пересмотреть/перебазировать vision diff на итоговое состояние и повторить targeted backend/frontend/Desktop regressions. Это integration coordination constraint, а не недоказанность самой vision functionality.

## Git/PR state

PR #129 остаётся draft. Merge и production deploy не выполнялись. Последний pushed code commit на момент обновления документа: `06fd993d9 fix(assistant): bound multimodal request lifecycles`; финальный documentation commit: `ae1832d87`.
