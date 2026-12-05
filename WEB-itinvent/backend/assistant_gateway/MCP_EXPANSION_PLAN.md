# MCP expansion plan for AiToolRegistry allowlist

Статус: проект расширения T-07, без реализации. Документ фиксирует, какие существующие инструменты `AiToolRegistry` можно безопасно добавить в `MCP_EXPOSED_TOOL_IDS` после starter-набора задач/объявлений.

Текущий инвариант MCP v1: в `tools/list` и `tools/call` проходят только инструменты, которые одновременно:

1. перечислены в `MCP_EXPOSED_TOOL_IDS` в `WEB-itinvent/backend/assistant_gateway/mcp.py`;
2. разрешены портальным RBAC пользователя гранта (`filter_tools_for_user`/`user_can_use_tool`);
3. имеют классификацию `TOOL_EFFECT_READ` в `backend.ai_chat.tools.context`.

Поэтому все `*.action.*` остаются ACT/T-08 и не добавляются. `artifact`, `delivery` и `meta` тоже не являются pure READ и не могут быть добавлены простым расширением allowlist без отдельного решения по семантике.

## Общие ограничения вывода MCP

В исходной версии `mcp.py` сериализовал весь `AiToolResult` в `content[0].text` и дублировал его в `structuredContent`. После аудита pinned OpenCode v2.4.3 duplicate `structuredContent` удалён: canonical machine-readable JSON остаётся одним model-visible text внутри trust envelope, а deterministic per-tool shaping и aggregate batch cap ограничивают ответ. Ограничение `MCP_MAX_MESSAGE_BYTES` относится только к входящему JSON-RPC сообщению. До включения крупных чтений нужен один общий предохранитель:

- `max_output_chars` для text/structured payload (предлагаемо 24–32k chars для list/search, 48–64k для одиночного документа);
- единые поля `truncated`, `returned_count`, `total`, `next_offset`/`next_cursor`;
- урезание длинных тел документов/писем/протоколов с явным `*_truncated=true`, а не молчаливое обрезание JSON;
- предпочтительно pagination input (`offset` или cursor) там, где registry сейчас возвращает только первую страницу.

## 1. Employees / contacts

### Рекомендуемые READ tools

| tool id | RBAC permission | inputSchema (важные поля) | вывод и риски |
|---|---|---|---|
| `directory.people.search` | `address_book.read` | object, `additionalProperties=false`; `query` nullable string≤200, `department` nullable string≤200, `absent_only` bool default false, `limit` int default 10 min1 max15 | Небольшие карточки сотрудников, `truncated` есть. PII: ФИО, должность, рабочий телефон/e-mail, отсутствия. Не включать поля даты рождения/найма без отдельных permissions; текущий `_safe_person` уже централизованно фильтрует. |
| `directory.department.get` | `company_structure.read` | object; required `query` string≤200 | Список до 5 подразделений с руководителем и путём в оргструктуре. Небольшой вывод; PII ограничена руководителем/должностью. |
| `chat.users.search` | `chat.read` | object; required `query` string≤200, `limit` int default 8 min1 max20 | Короткий список коллег для разрешения получателя. PII ограничена корпоративным справочником; использовать только для recipient resolution, не как массовый экспорт. |
| `office.mail.contacts.resolve` | `mail.access` | object; required `q` string min2 max255, `mailbox_id` nullable string≤128, `limit` int default 10 min1 max25 | Контакты/GAL текущего пользователя. PII email/display name; зависит от настроенного mailbox пользователя. Сейчас `truncated` всегда false даже после slice — желательно исправить до включения. |

### ACT/не добавлять

- `chat.action.message_send_draft` — ACT.
- `ad.action.unlock_draft` — ACT.
- AD account/security tools (`ad.user.*`) не относятся к базовым контактам и должны обсуждаться отдельно: это security-sensitive PII/telemetry, а не справочник.

### Точная однострочная вставка в allowlist

Внутрь `MCP_EXPOSED_TOOL_IDS` после `"office.announcements.get",` добавить одну строку:

```python
    "directory.people.search", "directory.department.get", "chat.users.search", "office.mail.contacts.resolve",
```

## 2. Mail

### Рекомендуемые READ tools

| tool id | RBAC permission | inputSchema | вывод и риски |
|---|---|---|---|
| `office.mail.search` | `mail.access` | object; `q` string≤500 default `""`, `mailbox_id` nullable string≤128, `folder` string≤80 default `inbox`, `folder_scope` string≤40 default `current`, `unread_only`/`has_attachments` bool false, `date_from`/`date_to` string≤40, `from_filter`/`to_filter`/`subject_filter`/`body_filter` string≤255, `limit` int default20 min1 max50 | Возвращает превью (`body_preview`) с `truncated`; лимит умеренный. Высокая чувствительность: личная/рабочая переписка. Долго выполняется из-за EWS (`timeout_sec` в registry); MCP threadpool это выдержит, но клиентский execution timeout должен быть >180s или надо сузить timeout/scope. Нужен output cap для previews. |
| `office.mail.get_message` | `mail.access` | object; required `message_id` string≤2048, `mailbox_id` nullable string≤128 | Самый рискованный по объёму: full message body + metadata. Нужны `body_max_chars`, исключение/сокращение HTML и недоступность binary attachments через JSON. До такого ограничения лучше не включать, либо включать второй волной. |
| `me.mailbox.quota` | фактически `chat.ai.use` через fallback `me.` | object без свойств | Self-service quota только для asking employee; малый вывод, низкий риск. |
| `office.mailbox.quota_report` | `mail.quotas.read` | object; `filter` enum `over_quota`/`warning_90`/`top` default `warning_90`, `search` nullable string, `limit` int default20 min1 max50 | Массовая квота многих ящиков; полезно админам/операторам, но не self-service. Раскрывает e-mail и объёмы; только по RBAC. Вывод умеренный. |

### ACT/не добавлять

- `office.action.mail_send_draft`, `office.action.mail_reply_draft` — ACT/T-08.
- Любое скачивание/пересылка вложений — отдельная delivery-семантика, не READ.

### Точная однострочная вставка в allowlist

`office.mail.contacts.resolve` уже учтён в contacts и не должен дублироваться. Добавить одну строку:

```python
    "office.mail.search", "office.mail.get_message", "me.mailbox.quota", "office.mailbox.quota_report",
```

Практическая рекомендация по фазам: wave 1 — `office.mail.search` + `me.mailbox.quota`; wave 2 — `office.mail.get_message` после body truncation; `office.mailbox.quota_report` только если есть продуктовая необходимость массового отчёта.

## 3. Files («Мои файлы»)

### Рекомендуемый READ tool

| tool id | RBAC permission | inputSchema | вывод и риски |
|---|---|---|---|
| `me.files.search` | `my_files.read` | object; required `query` string min2 max200, `limit` int default10 min1 max10 | Малый вывод: `file_id`, имя, папка, размер MB, `updated_at`, `ready`, `truncated`. Self-service only. Подходит для MCP почти без изменений. |

### Не добавлять простым allowlist

- `me.files.attach` — effect `delivery`, не READ. Он инициирует фактическую выдачу файла в чат и требует отдельной модели согласия/канала доставки (T-08/T-12). Даже если RBAC позволяет, текущий READ-guard в `mcp.py` правильно его отфильтрует.
- `ai.files.create`, `ai.files.report`, `ai.files.convert_document` — effect `artifact`, не READ.

### Точная однострочная вставка в allowlist

```python
    "me.files.search",
```

## 4. Inventory / ITinvent / inventory-agent

### Рекомендуемое ядро READ tools

| tool id | RBAC permission | inputSchema кратко | вывод и риски |
|---|---|---|---|
| `itinvent.database.current` | `database.read` | optional `database_id` nullable string≤128 | Маленький вывод текущей БД; нужен перед database-scoped вызовами. |
| `itinvent.equipment.search` | `database.read` | required `query`≤120, `limit` default250 max250, `database_id` nullable | Поиск по inv/serial/hardware serial. До 250 карточек — слишком много для MCP контекста. Снизить MCP/default cap до 20–30 или требовать явный маленький limit; у карточек уже есть field-level truncation. |
| `itinvent.equipment.search_universal` | `database.read` | required `query`≤120, `limit` default250 max250, `database_id` nullable | Самый широкий inventory search по типу/модели/owner/branch/location/IP/MAC. Те же риски объёма + PII владельцев. Нужен strict cap и pagination. |
| `itinvent.equipment.get_card` | `database.read` | required `inv_no`≤120, `database_id` nullable | Одиночная карточка, умеренный вывод; может содержать PII владельца, серийники, сетевые идентификаторы. |
| `itinvent.equipment.history` | `database.read` | required `inv_no`≤120, `database_id` nullable | История потенциально длинная и не всегда постраничная. Нужен `limit`/`offset` или server-side cap. |
| `itinvent.equipment.models_search` | `database.read` | required `query`≤120, `limit`≤250 | Справочный поиск моделей/вендоров; риск меньше, но cap 250 велик. |
| `itinvent.employee.search` | `database.read` | required `query`≤120, `limit`≤250 | ITinvent employees и количество оборудования. PII; отличается от ZUP phone book. Cap нужен. |
| `itinvent.employee.list_equipment` | `database.read` | required `owner_no` int≥1, `compare_1c` bool false, `limit`≤250 | Оборудование сотрудника; высокая PII/ asset sensitivity. Ограничить 50. |
| `itinvent.consumables.search` | `database.read` | optional `query`, `branch_no`, `only_positive_qty` bool true, `limit`≤250 | Складские позиции; cap 250 велик, но PII низкий. |
| `itinvent.directory.branches` / `itinvent.directory.locations` / `itinvent.directory.departments` / `itinvent.directory.equipment_types` / `itinvent.directory.statuses` / `itinvent.directory.vendors` | `database.read` | обычно `limit`≤250, optional `query`/`branch_no`, `database_id` | Справочники. Малые смысловые записи, но max250. Можно кэшировать/ограничивать 100. |
| `itinvent.entity.resolve` | `database.read` | required `query`≤120, `entity` enum `equipment`/`employee`/`branch`/`location`/`status`/`consumable`, `limit`≤250 | Служебный resolver перед действиями; для READ MCP полезен, но широкий output. Ограничить. |
| `itinvent.acts.pending` | `database.read` | `mine_only` bool false, `older_than_days` int 0–365, `limit` default20 max50 | Уже умеренный. Содержит владельцев/передачи. |
| `itinvent.analytics.summary` | `database.read` | `scope` enum `equipment`/`consumables`, `group_by` string≤80, `query` nullable, `only_positive_qty` bool true, `limit`≤250 | Агрегаты, обычно меньше сырых данных; подходит после cap. |
| `itinvent.computers.search` | `computers.read` | required `query`≤160, `field` enum `any`/`identity`/`user`/`profiles`/`outlook`/`location` default `any`, `status` nullable, `limit` default10 max20 | Inventory-agent computers. Высокочувствительные hostname/IP/MAC/user/profile paths; лимит уже хороший. |
| `itinvent.computers.get` | `computers.read` | optional `mac_address`, `hostname` | Полный host profile может быть очень большим (software/hardware/profiles/outlook). Нужен field projection или output truncation. |
| `itinvent.computers.software_search` | `computers.read` | required `query`≤120, optional `version_below`, `limit` default30 max50 | Список машин с ПО; fleet-wide sensitive inventory. Умеренный cap. |
| `itinvent.computers.changes` | `computers.read` | `days` int1–30 default7, optional `hostname`/`change_type`, `limit` default20 max50 | Hardware change audit; чувствительно, но умеренно. |
| `me.equipment` | фактически `chat.ai.use` через fallback `me.` | object без свойств | Self-service own equipment; хороший кандидат, output cap уже есть (`_MAX_EQUIPMENT`). |
| `me.computer.health` | фактически `chat.ai.use` через fallback `me.` | object без свойств | Self-service own computers; вывод уже фильтрует profiles/outlook под себя. Подходит, но проверить поля размеров/profile paths. |

### Не включать в первой волне / не READ

- `itinvent.equipment.search_multi_db` — READ, но admin-only и cross-database; отдельный security review.
- `itinvent.user.by_name`, `itinvent.user.full_context` — READ, но legacy broad PII/full context; перекрываются employee/computer tools, включать только после field minimization.
- `itinvent.equipment.export` — effect `artifact`, не READ.
- Все `itinvent.action.*` — ACT/T-08.
- MFU (`mfu.*`) — отдельная продуктовая группа, не смешивать с inventory wave без необходимости.

### Точная однострочная вставка в allowlist

Для полного рекомендуемого inventory набора добавить одну строку:

```python
    "itinvent.database.current", "itinvent.equipment.search", "itinvent.equipment.search_universal", "itinvent.equipment.get_card", "itinvent.equipment.history", "itinvent.equipment.models_search", "itinvent.employee.search", "itinvent.employee.list_equipment", "itinvent.consumables.search", "itinvent.directory.branches", "itinvent.directory.locations", "itinvent.directory.departments", "itinvent.directory.equipment_types", "itinvent.directory.statuses", "itinvent.directory.vendors", "itinvent.entity.resolve", "itinvent.acts.pending", "itinvent.analytics.summary", "itinvent.computers.search", "itinvent.computers.get", "itinvent.computers.software_search", "itinvent.computers.changes", "me.equipment", "me.computer.health",
```

Практическая рекомендация: не включать весь этот набор одним релизом. Wave 1: `database.current`, `equipment.search`, `equipment.get_card`, `employee.search`, справочники и self-service. Wave 2 после pagination/truncation: `search_universal`, `history`, `computers.get`, аналитика/acts.

## 5. Corporate search / corporate knowledge

Единого registry tool «corporate search» сейчас нет. Поэтому расширение возможно только как набор source-specific search/read tools; настоящий federated search — отдельная реализация, а не trivial allowlist change.

### Рекомендуемые READ tools

| tool id | RBAC permission | inputSchema | вывод и риски |
|---|---|---|---|
| `kb.categories.list` | `kb.read` | object без свойств | Малый справочник категорий; низкий риск. |
| `kb.articles.search` | `kb.read` | optional `query` nullable string≤300, `category` nullable string≤200, `limit` default10 min1 max20 | Поиск статей; превью умеренные. Нужен `total/truncated` если не всегда полный. |
| `kb.articles.get` | `kb.read` | required `article_id` string≤200 | Полная статья; может быть большой. Нужен max chars/sectioning. |
| `kb.attachments.get_text` | `kb.read` | required `article_id`≤200, `attachment_id`≤200 | Извлечённый текст документа может быть очень большим и содержать чувствительные внутренние инструкции. Обязателен hard cap + `truncated` и желательно чтение по диапазонам/страницам. |
| `voice.meetings.search` | `voice.read` | required `query` string≤300, `limit` default10 max20 | Поиск протоколов встреч; превью/агрегаты. PII обсуждений и поручений. |
| `voice.meeting.get` | `voice.read` | required `base_filename` string≤300 | Полный протокол/transcript потенциально очень большой. Обязателен output cap/sectioning. |
| `chat.conversations.search` | `chat.read` | optional `query` nullable string, `limit` default10 max20 | Ищет только разговоры текущего пользователя по названию; не full-text сообщений. Низкий/умеренный риск, но не является корпоративным поиском сообщений. |

### Не добавлять простым allowlist

- `kb.attachments.send` — effect `delivery`.
- `chat.action.message_send_draft` — ACT.
- Полный full-text search по chat/mail/files требует нового индексирующего сервиса и отдельной модели разрешений; не должен имитироваться массовым перебором пользовательских данных.

### Точная однострочная вставка в allowlist

```python
    "kb.categories.list", "kb.articles.search", "kb.articles.get", "kb.attachments.get_text", "voice.meetings.search", "voice.meeting.get", "chat.conversations.search",
```

Практическая рекомендация: wave 1 — `kb.categories.list`, `kb.articles.search`, `voice.meetings.search`, `chat.conversations.search`; wave 2 — `kb.articles.get`, `voice.meeting.get`; wave 3 — `kb.attachments.get_text` только после output caps.

## Минимальный безопасный порядок внедрения

1. **Сразу, без изменения tool output:** `me.files.search`, `directory.people.search`, `directory.department.get`, `chat.users.search`, `me.mailbox.quota`, `kb.categories.list`, `kb.articles.search`, `voice.meetings.search`, `chat.conversations.search`.
2. **После малого hardening:** `office.mail.search` (timeout/output cap), `office.mail.contacts.resolve` (truthful `truncated`), inventory wave 1.
3. **После общего MCP output limiter + pagination/projection:** `office.mail.get_message`, `kb.articles.get`, `kb.attachments.get_text`, `voice.meeting.get`, `itinvent.equipment.search_universal`, `itinvent.equipment.history`, `itinvent.computers.get`, inventory wave 2.
4. **Никогда через v1 allowlist:** ACT drafts, delivery/artifact tools, cross-database admin search без отдельного решения.

## Проверки перед включением каждой волны

- Contract tests по образцу `tests/test_assistant_mcp.py`: `tools/list` filtered by permissions, allowlisted READ executes, non-allowlisted READ remains `-32602`, ACT remains tool-level T-08 error.
- RBAC matrix test: пользователь без конкретного permission не видит инструмент; revocation действует на следующий MCP request.
- Output-size test с synthetic large row/document: ответ MCP не превышает согласованный byte budget и содержит корректный `truncated`.
- Offline failure test: EWS/SQL Server/1C недоступен → `isError=true` без stack trace/PII сверх необходимого.
- Audit test: каждая `tools/call` пишет `assistant_mcp_call` и registry `ai_tool_call` без секретов и без тел писем/документов в логах.
