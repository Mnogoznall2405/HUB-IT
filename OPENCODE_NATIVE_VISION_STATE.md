# OpenCode Native Vision — состояние PR #129

Обновлено: 2026-12-05. HEAD ветки `feat/opencode-native-vision`: `1e178c8af`.

## Главный результат

Сквозная мультимодальность доказана на реальной цепочке:

`HUB Desktop/WebView2 → stock OpenCode GUI → Broker/AppContainer → HUB Assistant Gateway → DeepSeek`

DeepSeek правильно распознала визуальные идентификаторы, отсутствующие в prompt, имени файла и metadata:

| Сценарий | Изображение | Ответ модели | Итог |
|---|---|---|---|
| Native file picker | `visual-picker.png`, 475246 bytes | `445643, red, triangle` | PASS |
| Ctrl+V / OS file clipboard | `visual-paste.png`, 427521 bytes | `989398, green, square` | PASS |
| Drag & Drop / DataTransfer | `visual-dnd.png`, 523234 bytes | `370992, yellow, circle` | PASS при isolated retry |

Evidence: `C:\Project\opencode-artifacts\vision-desktop-liveqa\live\acceptance-evidence\`.

Отдельно пройден pinned-runtime proof с настоящим pinned shim/AppContainer: brokered PNG >1 MiB → stock `files[]` → exact configured LLM completions endpoint → `image_url`/`data:image` → Broker → mock Gateway.

## Зафиксированные инкременты

- canonical image re-encode из clean pixel buffer; byte-level adversarial tests для ICC/EXIF/XMP/unknown chunks/trailing/polyglot/animation inputs;
- upload provenance: broker-owned completed upload, canonical isolated `input`, size+SHA-256 verification, no reparse point/hard link, first-use session binding;
- stock GUI `{uri,name}` image file shape принимается, MIME выводится из validated brokered extension;
- 6 MiB multimodal egress только для exact configured LLM completions URL; остальные endpoints сохраняют tighter limits;
- bounded gateway request body + 15s idle timeout для stalled bodies (`1e178c8af`);
- cancellation закрывает blocked upstream stream и освобождает HUB-owned transport resources;
- Photon worker entrypoint действительно упакован и выполняет image resize через Photon WASM;
- multimodal history compaction ограничена byte budget и image-count trigger 6/target 4;
- upload chunks увеличены 48→64 KiB только для `/api/hub-documents/upload`; frontend quota upload chunks 600/minute отделена от interactive 120/minute;
- CI patch hygiene исправлена без отключения проверки.

## Проверки

- Python targeted backend suite после slow-body fix: **89/89 passed**.
- Desktop targeted suites at final transport state: **142/142 passed**; broker/provenance suite **105/105 passed**.
- Pinned runtime integration proof: **passed**.
- Shim/GUI patch chains: успешно применяются `git apply` к pinned upstream commit.
- Reproducible shim build: success; exact manifest validation.
- Reproducible GUI build: success; final bundle содержит exact `65536` upload chunk loop; temporary multi-GB workspace auto-cleaned.
- Controlled concurrency benchmark: 4 concurrent requests ×2 images: concurrency 2 дал 490.2 ms/peak RSS 183.9 MiB против 467.4 ms/240.7 MiB при 4; concurrency 1 — 579.9 ms/157.4 MiB.

## Acceptance matrix

| Item | Status |
|---|---|
| picker live DeepSeek proof | PASS |
| paste live DeepSeek proof | PASS |
| drag-and-drop live DeepSeek proof | PASS isolated retry |
| pinned runtime real-shim proof >1 MiB | PASS |
| canonical metadata stripping regression tests | PASS |
| provenance boundary tests | PASS |
| cancellation regression tests | PASS |
| Photon worker proof | PASS |
| GUI/shim reproducible builds | PASS |
| combined rapid picker+paste+dnd matrix | UNSTABLE / needs follow-up |

## Оставшиеся риски и ограничения

1. **Combined rapid acceptance нестабилен.** Первый combined run: picker/paste PASS, dnd не создал LLM call. Второй combined run: picker/paste PASS, dnd attachment не появился. Isolated dnd retry PASS. Diagnostic console показывает upstream `[server-request-queue] server thrashing detected` и temporary event-stream disconnect. Это может быть harness timing/synthetic DataTransfer, stock OpenCode queueing under rapid session creation или interaction с bridge limits. Не заявлять combined stress scenario как пройденный до instrumentation exact failing request/response.
2. **Normalization semaphore не является full admission control.** Worker concurrency ограничен, но large parsed bodies/normalized payloads могут накапливаться в ожидающих/streaming multimodal requests. Нужен bounded lifecycle admission перед production-scale exposure.
3. **Provenance guarantee — validation boundary.** Любое изменение файла обнаруживается при validation по size/SHA-256/reparse/hard-link, но broker не удерживает immutable snapshot на всё время чтения isolated runtime.
4. Upload 600/minute — explicit bounded performance/security tradeoff; перед production стоит измерить реальную roundtrip rate и выбрать минимальный quota без artificial floor.
5. Не доказано прекращение billing/compute на стороне внешнего provider после cancellation; доказано только закрытие HUB-owned upstream stream.
6. Full upstream OpenCode accessibility/contrast/RTL/zoom audit не выполнялся; HUB diff не добавляет нового самостоятельного UI surface.

Независимый consolidated review: `documentation/technical/OPENCODE_NATIVE_VISION_PR129_REVIEW.md`.

## Git/PR state

PR #129 остаётся draft. Merge и production deploy не выполнялись. Последний pushed commit на момент документа: `1e178c8af fix(assistant): bound stalled gateway request bodies`.
