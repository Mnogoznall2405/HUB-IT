# OUTPUT_CONTRACT.md — JSONL-контракт native OCR worker

Дата фиксации: P5 hardening. Формат вывода — один JSON-объект на строку (`JSONL`, UTF-8 без BOM). Все поля ниже additive-compatible: потребители обязаны игнорировать неизвестные ключи; удаление/переименование ключей является breaking change.

## 1. Быстрый/стандартный PDF (`fast`, `standard`, `auto` без структурного профиля)

Одна строка на страницу. Постоянные ключи:

- `pdf`, `page`, `method`, `partial`, `warnings`, `elapsedMs`, `chars`, `rawText`, `text`;
- диагностика входа/рендера: `nativeChars`, `nativeValidity`, `imageCoverage`, `orientationDegrees`, `skewDegrees`, `pageWidthPt`, `pageHeightPt`, `pageRotation`, `renderDpi`;
- `lines`: координаты и текст построчно; после P5 каждая OCR-строка также содержит `confidence`, когда движок её сообщает;
- `table`, если быстрый эвристический extractor нашёл таблицу.

`method` является источником истины о происхождении текста. Важные значения: `text-layer`, `ocr`, `ocr-partial`, `skipped-pixel-limit`, `ocr-no-text`, `error`. Поля `native*` заполнены только для pages, где читался electronic text layer; отсутствие значения означает «не применимо», а не ноль.

### 1.1 Векторные таблицы electronic pages (V6.2, additive)

Для страниц с пригодным electronic text layer (`text-layer` и `scan-regions-ocr`) выполняется векторное извлечение таблиц по геометрии PDF (линии/прямоугольники + позиции слов), без OCR и без загрузки моделей:

- `tables` — additive-ключ страницы: массив всех найденных векторных таблиц в порядке чтения (верх страницы первым, при равенстве — слева направо). `null`, если таблиц нет или текстового слоя нет. `table` по-прежнему единственное поле и зеркалит первый элемент `tables` для обратной совместимости; на OCR-страницах `table` остаётся эвристической OCR-сеткой, а `tables` равен `null`.
- векторная таблица содержит additive discriminator-ключи: `extraction` (`vector-lattice` — разлинованная сетка, `vector-stream` — нелинованная, по whitespace-гуттерам) и `coordinateSpace` (`pdf-points`). Для OCR-эвристических таблиц эти ключи отсутствуют вовсе (не `null`), а координаты остаются пикселями отрендеренного изображения по legacy-контракту. Потребитель обязан ветвиться по `coordinateSpace` до интерпретации координат.
- координаты векторных таблиц — PDF points в user space (bottom-left origin, rotation undone), тот же space, что и `lines[]` OCR-вывода: bounding box таблицы в `xPdf/yPdf/wPdf/hPdf` и каждой ячейки в `x/y/width/height`.
- `cells[]` отсортированы row-major (сверху вниз, слева направо) независимо от порядка текста в content stream. `row/col` — индексы элементарной grid-позиции; объединённые ячейки несут additive `rowSpan/colSpan` (отсутствие ключа = 1); их bbox — объединённый регион.
- извлечение аддитивно и failure-isolated: ошибка extractor'а или превышение лимитов даёт warning в `warnings[]` и отсутствие таблиц, но никогда не стоит странице её текста. Document-wide лимит ячеек — 10 000 (`HardMaxTableCells`), превышение помечает страницу `partial=true`.

Документированные ограничения векторного извлечения (V6.2):

- таблицы, пересекающие границу страниц, не сшиваются — каждая страница извлекается независимо;
- в stream-режиме объединённые ячейки не детектируются (нет ruling evidence), `rowSpan/colSpan` выставляет только lattice;
- stream-режим требует >= 3 строк и консистентные whitespace-гуттеры: ключево-значные 2-колоночные формы без устойчивых гуттеров и prose с выключкой по ширине могут не детектироваться либо давать ложные срабатывания (additive-метаданные не влияют на `text`);
- вертикальный текст ячеек (rotated headers) собирается по reading direction с точностью до перестановок отдельных мелких фрагментов; mixed horizontal+vertical ячейки выводят горизонтальную часть первой;
- nested double-frame сетки (внешняя рамка + внутренняя сетка со смещением) могут давать фантомные пустые ячейки рядом с настоящими — текст ячеек при этом корректен;
- повернутые страницы (`/Rotate`) поддерживаются: извлечение выполняется в user space после обратного поворота, но fragmented word extraction PdfPig для негоризонтального текста ограничивает качество сборки.

## 2. Быстрое/стандартное изображение (`fast`, `standard`)

Одна строка на файл. Постоянные ключи: `image`, `orientationDegrees`, `skewDegrees`, `lines`, `table`, `rawText`, `text`. После P5 `lines[].confidence` выставляется так же, как у PDF OCR.

Сознательно сохранённое различие: у изображения нет `page`, PDF-геометрии, `native*`, `imageCoverage`, `pageRotation`, `renderDpi` — эти поля относятся к документной странице или PDF text/render pipeline и не имеют корректного значения для одиночного raster input. `method`, `partial`, `warnings`, `elapsedMs`, `chars` в быстром image path сейчас не эмулируются: успешный image always один результат, а добавление синтетических значений создало бы ложную совместимость с PDF page semantics. Если интегратору нужен единый success envelope, это отдельный versioned contract change, не cosmetic unification.

## 3. Структурный PDF и изображение (`structure`, `accurate`)

Одна строка на страницу PDF или одна строка на изображение. Общие ключи:

- `analysisScale`, `blocks`, `text`;
- `blocks[]`: `type`, `order`, bounds (`x/y/width/height`), `text`, `rawText`, `confidence`, `warnings`;
- для таблиц: `rows`, `cells[]` с `row/column`, `raw`, `corrected`, `reason`, `assumption`, provenance `alt/altEngine/altConfidence/alternatives`, bounds;
- `accurate` может добавлять агрегированные diagnostics row-recognition cascade.

После P5 PDF structured blocks содержат `rawText` и `confidence`, как image structured blocks. Различие источника остаётся намеренным: PDF row имеет `pdf` и `page`, image row — `image` и `profile`; PDF additionally указывает page-level `method` (`structure-ocr`, `skipped-pixel-limit`, `error`).

## 4. Ошибки, лимиты и partial results

- Отказ integrity до загрузки backend — это process-level fail-closed ошибка (`INTEGRITY`, exit 3), а не page-level OCR warning.
- `skipped-pixel-limit` означает отказ **до rasterization**; потребитель не должен повторно запрашивать ту же страницу с большим DPI без изменения бюджета.
- `error`/`partial=true` не маскируются под успешный OCR; exit code nonzero при truncation/page failure.
- Координаты PDF OCR lines — PDF points в user space (bottom-left origin, rotation undone). Image/structured bounds — pixels исходного изображения или отрендеренной страницы в зависимости от path; не смешивать без явного scale conversion.

## 5. Версионирование

P5 делает только additive changes: `confidence` в fast image/PDF OCR lines и `rawText/confidence` в structured PDF blocks. V6.2 тоже только additive: ключ `tables` на странице, discriminator-ключи `extraction`/`coordinateSpace` и bbox `xPdf/yPdf/wPdf/hPdf` у векторных таблиц, `rowSpan/colSpan` у ячеек — все они отсутствуют в выводе для страниц без векторных таблиц и для OCR-эвристических сеток. Любое будущее удаление ключей, изменение coordinate space, другое значение `method` или замена per-page/per-file cardinality требует явной версии контракта и миграционной заметки.
