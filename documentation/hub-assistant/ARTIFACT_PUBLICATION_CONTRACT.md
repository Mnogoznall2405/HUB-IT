# Integration contract: публикация готовых документных артефактов

Статус: **draft v0.1 для согласования с веткой `feat/opencode-document-tools-v2`**. Не является разрешением ослабить текущий validator baseline `796b2ecfa` и не включает автоматическую публикацию новых форматов до отдельных security gates.

## 1. Цель и границы

Контракт описывает, как Document Tools/OfficeAgent.NET передают в HUB Desktop сведения о **готовом артефакте**, чтобы доверенный host мог безопасно опубликовать его в `Documents\HUB Assistant` и показать действия `open/reveal`.

Контракт не создаёт второй document transfer и не переносит офисный движок в Desktop:

- создание, редактирование, шаблонизация и первичная техническая валидация выполняются Document Tools в изолированной рабочей области;
- передача байтов использует существующий brokered download `/api/hub-documents/download`;
- действия над сохранённой копией используют существующий host-mediated `/api/session/{id}/hub-document`;
- Desktop выполняет **самостоятельные** проверки целостности, формата и активного содержимого; результат `valid/reopenedOk` или заявления изолированного процесса доверием не являются;
- Desktop не должен реализовывать полноценный Office/PDF/EML engine. Допустимы bounded structural validators и positive-format policies.

## 2. Термины

- **Artifact** — файл, записанный Document Tools только ниже `output/`, никогда не перезаписанный после успешного создания.
- **Completed turn** — семейство сессии достигло durable terminal idle сообщения с `type="idle"` и `outcome="succeeded"`.
- **Artifact descriptor** — structured JSON в результате инструмента, точно идентифицирующий файл.
- **Publication** — host-side atomic copy в пользовательскую папку без перезаписи существующих файлов.
- **Validation claim** — любые поля `valid`, `reopenedOk`, warnings/errors от Document Tools. Это диагностика, не security decision.

## 3. Обязательный descriptor готового артефакта

Совместимый результат инструмента должен содержать следующие данные в existing structured result/download contract. Новый parallel transfer не создаётся.

```json
{
  "path": "output/report.xlsx",
  "format": "xlsx",
  "sizeBytes": 12345,
  "sha256": "<64 lowercase or uppercase hex>",
  "download": {
    "type": "file",
    "uri": "https://hub-opencode.local/api/hub-documents/download?name=report.xlsx",
    "mime": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "name": "report.xlsx",
    "sizeBytes": 12345
  }
}
```

Обязательные инварианты:

1. `path` — workspace-relative, exactly ниже `output/`, один файл; без `..`, reparse/device/absolute path и технических suffix’ов.
2. `format` и extension согласованы; MIME соответствует extension.
3. `sizeBytes` и `sha256` относятся к финальному immutable файлу. Любая post-processing запись после вычисления hash делает descriptor invalid.
4. `download.uri` формируется только trusted document-transfer кодом; модель не выбирает URL.
5. `download.name` совпадает с basename `path` и проходит текущую strict broker policy либо явно версионированное будущее расширение имён.
6. Инструмент возвращает descriptor только после успешного close/reopen/validation в той же операции. Промежуточные файлы, временные файлы conversion, preview и partly-written output descriptor не имеют.
7. Для edit/fill/convert source остаётся immutable; результат — новый файл ниже `output/`.

Рекомендуемое версионирование для следующего среза: добавить неизменяемые машинные поля `artifactContractVersion` и `producer` (`tool`, `engine`, `engineVersion`). Они нужны для диагностики и rollout, но **не повышают доверие**.

## 4. Подтверждение принадлежности и завершённости

Host может публиковать артефакт только если все условия выполнены независимо:

- tool name входит в explicit allowlist версии контракта;
- результат принадлежит exact `sessionId/messageId/toolId`, найденным в durable OpenCode history;
- session принадлежит текущему bound HUB user и validated session family;
- найден exact terminal idle `succeeded`; `interrupted`, `shutdown`, `error`, missing idle и restart-gap не публикуются;
- bytes получены через существующий brokered download и независимо совпали по size+SHA-256;
- output file project/workspace accepted by existing broker policy.

Catch-up после пропущенного live SSE/reload в baseline не обязателен; это documented availability limitation, а не основание сканировать `output/` или доверять последнему tool call.

## 5. Разделение проверок

### 5.1 Format validation

Проверяет container/signature/structure и bounded resource limits:

- ZIP/OOXML central directory, entry count, duplicate names, compressed/uncompressed size, XML parse limits, DTD prohibition;
- PDF header/body/xref/object/page limits;
- EML MIME tree depth/size/attachment count.

### 5.2 Active-content validation

Проверяет security semantics формата. Она не заменяется успешным reopen в генераторе:

- запрет макросов, OLE/ActiveX, embedded executables, external relationships, DDE/RTD, network/data connections, automatic actions, JavaScript, launch/URI actions, embedded files;
- ограничение relationships только internal/approved package targets;
- ограничение external resource references и template inheritance.

### 5.3 Ownership/integrity validation

Проверяет exact session/message/tool, terminal outcome, path policy, size/hash, content-type и absence of duplicate publication.

### 5.4 Publication

Только после предыдущих этапов: pinned destination ancestors, no reparse/device paths, temporary file, hash-preserving copy, atomic never-overwrite rename, bounded receipt для idempotence и typed open/reveal.

## 6. Format policy matrix

| Формат | Baseline `796b2ecfa` | Целевая расширяемая политика |
|---|---|---|
| DOCX | Только минимальный simple generator package | Сложные документы через positive OOXML policy: multiple document parts, styles, numbering, settings, headers/footers, footnotes/endnotes, approved media, trusted templates. Macros/OLE/ActiveX/fields с внешними эффектами/altChunk/external relationships запрещены. |
| XLSX | Один `sheet1.xml`; любые формулы, defined names, conditional formatting/data validation запрещены | Несколько листов по explicit relationship map; formulas только после host-side parser/policy; static named ranges только после host validation; conditional formatting/data validation только typed safe subset; no external workbook links/connections/DDE/RTD/network functions/volatile indirection. |
| PPTX | Не публикуется | Positive PPTX package policy: slides/layouts/masters/theme/approved images; no macros, OLE, embedded media executables, external video/audio links, actions with external effects. |
| PDF | Не публикуется | Passive generated/edited PDF only: no encryption, JavaScript, actions, forms with actions, embedded files, rich media, launch/URI exfiltration; bounded objects/pages/images. |
| EML | Не публикуется | MIME only, no send/server draft; headers/body bounded; attachments independently pass format+active-content validation; executable/script/archive attachment types запрещены unless separately approved. |
| Изображения в OOXML | Не поддерживаются baseline simple package | PNG/JPEG с magic-byte validation, bounded dimensions/pixels/decompressed size/count. SVG допускается только после отдельного XML/SVG active-content gate; по умолчанию запрещён. |
| Корпоративные шаблоны | Не поддерживаются | Template itself untrusted input; output ревалидируется полностью. Доверенный corporate template catalog может использовать versioned allowlist по hash/name, но это не заменяет output validation. |

## 7. Безопасные Excel-формулы — будущий gate

До реализации host-side формульной политики текущее правило «formulas are rejected» сохраняется. Расширение допустимо только при выполнении всех условий:

1. Host или отдельная trusted validation library парсит formula grammar, а не ищет строки regex’ом.
2. Разрешён explicit function allowlist, например арифметика и deterministic aggregate/logical functions. Волатильные и probe functions (`INDIRECT`, `OFFSET`, `CELL`, `INFO`, `WEBSERVICE`, `HYPERLINK`, `RTD`, `DDE`, `USERDATA`, external workbook references) запрещены.
3. Разрешены только ссылки внутри той же workbook, bounded range size и bounded formula length/count.
4. Defined names допускаются только static, resolving to approved in-workbook ranges/constants; hidden/external/macro names запрещены.
5. Cached values не считаются безопасными и не исполняются; host не обязан вычислять формулы.
6. Excel features вне доказанного subset отклоняются fail-closed.

## 8. Versioning и rollout

- `artifactContractVersion=0` — baseline simple DOCX/XLSX в `796b2ecfa`; только `docs_create_docx` и `docs_create_xlsx`.
- `artifactContractVersion=1` — кандидат для OfficeAgent OOXML: explicit tool allowlist расширяется только после merge-ready ветки Document Tools, host validators и adversarial tests.
- `artifactContractVersion=2` — PDF/EML после отдельных format security gates.

Ожидаемые explicit tool names для v1+ должны быть зафиксированы по фактической MCP surface ветки `feat/opencode-document-tools-v2`; предварительно это `docs_edit_docx`, `docs_edit_xlsx`, `docs_create_pptx`, `docs_edit_pptx`, `docs_create_pdf`, `docs_edit_pdf`, `docs_convert_document`, `docs_fill_template`, `docs_create_eml`. Wildcard recognition по prefix `docs_` запрещён: каждый инструмент включается отдельно после проверки result shape.

## 9. Обязательные тесты перед включением нового формата

Для каждого extension добавляются:

- positive test на реальном output pinned generator/tool, не только handcrafted fixture;
- negative active-content tests для формата;
- external relationship/link/resource tests;
- size/hash mismatch tests;
- cancelled/interrupted turn test;
- overwrite/conflict test `(1)`;
- multi-user ownership/fail-closed test;
- GUI card/open/reveal integration test;
- performance/resource limits test.

## 10. Текущее решение

До готовности и отдельного security gate ветки `feat/opencode-document-tools-v2` Desktop validator **не расширять**. Baseline intentionally остаётся несовместимым со сложными файлами: fail-closed отказ публикации безопаснее, чем доверие заявленной валидации из изолированного процесса.
