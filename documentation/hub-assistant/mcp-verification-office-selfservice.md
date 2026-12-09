# Верификация MCP-инструментов: задачи, офис, KB, voice, self-service, файлы и чат

Дата проверки: 2026-12-08  
Объект: worktree `C:/Temp/wt-intel`, backend `WEB-itinvent/backend/ai_chat`  
Объём: 31 инструмент, перечисленный в задании (6 задач, 3 office misc, 5 KB, 2 voice, 8 self-service/helpdesk, 3 generated files, 4 chat/meta)  
Статус: **все 31 инструмент зарегистрированы и прошли детерминированную проверку без LLM; подтверждённые дефекты D5, D6 и D8 исправлены; небезопасных записей в production выполнено не было.**

## 1. Итог

- В реестре backend сейчас 100 инструментов; все 31 целевые регистрации найдены. Дублирующих `tool_id` в целевом наборе нет.
- Основной прогон: `C:/Temp/auditfix/mcp31-results-after-final.json` — 43 runtime-проверки, **32 успешных и 11 ожидаемых ошибок/исключений**. Все 11 относятся к намеренным negative/RBAC probes либо к заранее известному отсутствию production-ресурса (файл KB-вложения отсутствует в worktree); неожиданных падений целевых инструментов не выявлено.
- Дополнительный позитивный прогон для недоступных/опасных production-веток: `C:/Temp/auditfix/mcp31-edge-positive.json` — **6 из 6 успешно**: `office.workday.summary` реально, voice и KB-вложения на временных файлах, `ai.files.convert_document` с изолированными моками conversion runtime.
- Реальные read-only вызовы выполнены от production-пользователя `kozlovskii_me` только для чтения. Черновики и опасные builder-пути вызваны с mocked builders; записей `AppAiPendingAction`, писем, сообщений, заявок и задач не создавалось.
- После прогонов проверен `data/local_store.db`: hub-таблицы содержат 0 строк, новой локальной pollution нет.

### Исправленные дефекты

| ID | Дефект | Исправление | Проверка |
|---|---|---|---|
| D5 | `office.action.task_create_draft` принимал минимальный набор `title+description` без исполнителя/проекта; JSON Schema не сообщала модели обязательные селекторы. | `WEB-itinvent/backend/ai_chat/tools/office.py:389` — добавлены `model_validator` и JSON Schema `allOf`; обязателен ровно один селектор исполнителя, ровно один проектный селектор и ровно один селектор контролёра. Описание инструмента уточнено в `office.py:757`. | Probe `d5_task_create_minimum.accepted` стал `False`; pytest `test_task_create_draft_args_require_resolution_selectors` (`tests/test_ai_new_tools.py:261`). |
| D5 | `chat.action.message_send_draft` принимал текст без получателя. | `WEB-itinvent/backend/ai_chat/tools/chat.py:61` — валидатор и JSON Schema `oneOf`: ровно один из `peer_user_id`, `peer_name`, `conversation_id`, `conversation_title`; описание уточнено в `chat.py:178`. | Probe `d5_chat_recipient_missing.accepted` стал `False`; pytest `test_chat_message_draft_args_require_exactly_one_recipient` (`tests/test_ai_new_tools.py:245`). |
| D5 | У works-черновиков runtime-валидатор `inv_no`/`serial_number` уже существовал, но не был виден в JSON Schema для модели. | `WEB-itinvent/backend/ai_chat/tools/itinvent_works.py:44-61` — в `WorksDraftArgs` добавлена schema `anyOf` для `inv_no` или `serial_number`. Семантика runtime не расширялась: требуется хотя бы один идентификатор. | Обновлён `test_works_draft_requires_identifier`; финальный backend-набор: **46 passed**. |
| D6 | Self-service инструменты неявно полагались на идентичность сессии; модель могла решить, что их можно использовать для другого сотрудника. | Описания `me.equipment`, `me.computer.health`, `me.account.status`, `me.mailbox.quota`, `me.files.search`, `me.files.attach`, `me.it_requests`, `helpdesk.request_draft` уточнены: только собственные данные спрашивающего, идентичность берётся из портальной сессии, аргумента «другой сотрудник» нет by design. Основные классы: `self_service.py:185`, `214`, `243`, `382`, `484`, `559`, `608`; `warehouse.py:306`. | Schema dump содержит новые описания; код авторизации не менялся, регрессий pytest нет. |
| D6 | `kb.attachments.send` был описан почти как read, хотя это доставка файла в чат. | `WEB-itinvent/backend/ai_chat/tools/kb.py:329` — описание явно фиксирует delivery side effect, условие bot-level настройки и запрет утверждать доставку при ошибке инструмента. Права не менялись. | Negative probe при выключенной доставке остаётся управляемым `ok=False`; isolated positive delivery проходит. |
| D8 | `ai.files.create`, `ai.files.report` и `itinvent.equipment.export` частично пересекались в выборе модели. | `WEB-itinvent/backend/ai_chat/tools/files.py:175`, `426` — описания разводят инструменты: полный экспорт оборудования — через `itinvent.equipment.export`; polished multi-section report — через `ai.files.report`; простые пользовательские файлы — через `ai.files.create`. | Schema dump содержит новые описания; реальные in-memory positive probes обоих файловых инструментов успешны. |

Важное последствие D5 для `office.action.task_create_draft`: fallback на текущего пользователя как контролёра остаётся в старом серверном коде, но через нормальную tool validation вызов без контролёра теперь не пройдёт. Это намеренное ужесточение публичного контракта аргументов. Вызывающая модель должна передать текущего пользователя явным селектором контролёра, если пользователь не назвал контролёра.

## 2. Метод проверки

Создан детерминированный harness без LLM: `C:/Temp/auditfix/verify_mcp31.py`.

Что он делает:

1. Импортирует реальный `backend.ai_chat.tools` registry напрямую, без OpenRouter/LLM.
2. Строит `AiToolExecutionContext` от реального production-пользователя в режиме только чтения; секреты и значения `.env` в отчёт не попадают.
3. Для каждого из 31 инструмента выгружает:
   - `tool_id`, описание, timeout, `required_permissions`, `tool_effect`;
   - JSON Schema аргументов;
   - способность fixture-пользователя пройти permission check.
4. Проверяет RBAC на пользователе без явно выданных custom permissions, учитывая viewer baseline.
5. Выполняет позитивные read-only вызовы там, где они безопасны.
6. Для action/draft инструментов патчит только builder слой, поэтому проверяется orchestration до создания confirmation card, но не создаются строки в production `app_ai_pending_actions`.
7. Выполняет negative probes: отсутствующий получатель, отсутствующий контролёр/исполнитель/проект, отключённая доставка KB, отсутствующий voice report, отсутствующее вложение conversion.
8. Сохраняет только структурную проекцию: ключи, счётчики, латентность, тип ошибки; строковые production-данные в основном harness заменяются на `<str:len:hash>`.

Дополнительный harness `C:/Temp/auditfix/probe_edge_positive.py` закрыл позитивные ветки, которые нельзя честно проверить на production без записи или без физических файлов:

- voice-отчёт создан во временной директории `C:/Temp/auditfix/fake_voice`;
- KB attachment metadata замокана, но реальный `.txt` файл, stat/extraction и delivery projection проверены;
- `ai.files.convert_document` вызван с моками только conversion/export runtime; production chat attachment и vision LLM не создавались.

## 3. Архитектурные выводы по безопасности и RBAC

### 3.1 Порядок enforcement централизованный

В `WEB-itinvent/backend/ai_chat/tools/registry.py` execution order фактически такой:

1. tool входит в enabled/visible set;
2. `admin_only` check;
3. `user_can_use_tool` permission check;
4. Pydantic validation аргументов;
5. cancellation/deadline;
6. `execute`.

Это соответствует заявленному инварианту: авторизация не зависит от того, вызван инструмент внутренним AI loop или внешним MCP. Прямые RBAC probes подтвердили отказ до выполнения для `voice.meetings.search` без `voice.read` и для task comment/status drafts без `tasks.write`.

### 3.2 Viewer baseline влияет на интерпретацию RBAC

`authorization_service.get_effective_permissions` объединяет custom permissions пользователя с baseline роли viewer. В baseline входят, среди прочего:

- `chat.ai.use`, `chat.read`, `chat.write`;
- `kb.read`, `announcements.read`, `tasks.read`, `tasks.create`;
- `mail.access`;
- `my_files.read`, `my_files.write`, `my_files.share`.

Поэтому «пустой» пользователь без custom permissions всё равно проходит часть read/self-service проверок. Это не обход RBAC, а текущая портальная ролевая модель. При этом повышенные области работают корректно:

- `voice.read` в viewer baseline отсутствует: `voice.meetings.search` получает `PermissionError`;
- `tasks.write` отсутствует: `office.action.task_comment_draft` и `office.action.task_status_draft` получают `PermissionError`;
- draft отправки сообщения требует `chat.write`, который у viewer есть, но затем отсекает невалидные аргументы до выполнения.

### 3.3 Self-service модель — осознанная, теперь явная

Большинство `me.*` и `helpdesk.request_draft` требуют только `chat.ai.use`; это не случайное отсутствие permission. Они читают или готовят действие только для пользователя текущей портальной сессии и не принимают произвольный `employee/user` selector. `me.files.search` и `me.files.attach` дополнительно требуют `my_files.read`, потому что работают с личными файлами портала.

Изменение permission matrix не выполнялось, потому что это был бы небезопасный публичный RBAC-перелом без отдельного продуктового решения. Вместо этого D6 сделал контракт явным в model-facing описаниях.

### 3.4 `kb.attachments.send` — доставка, а не чистое чтение

Текущая защита многоуровневая:

1. `kb.read` и опубликованная статья;
2. ACL видимости статьи/вложения;
3. bot-level `allow_kb_document_delivery`;
4. `tool_effect = delivery` для intent/operator surface;
5. размерный лимит файла.

Само по себе наличие только `kb.read` не расширяет доступ к содержимому: `kb.attachments.get_text` уже позволяет читать текст вложения. Однако операция всё равно является side effect доставки файла, поэтому описание исправлено. Если продукт захочет разделить «читать KB» и «доставлять файлы в чат», минимальная будущая ремедиация — отдельный permission вида `kb.deliver`, но это должно идти отдельным RBAC-изменением с миграцией ролей.

### 3.5 MCP boundary строже прямого registry вызова для лишних полей

Pydantic-модели инструментов по умолчанию **игнорируют неизвестные extra-аргументы** при прямом registry вызове. Проверка `office.tasks.search` с полем `definitely_unknown_field` подтвердила молчаливое принятие.

Для внешнего MCP это смягчено gateway:

- `assistant_gateway/mcp.py` сам отклоняет unknown arguments;
- в `tools/list` схемы получают `additionalProperties: false`;
- action/draft инструменты не публикуются в `tools/list`.

Это не исправлялось, потому что централизованный запрет extra-полей изменил бы поведение всех ~100 backend tools, а не только целевых 31. Остаточный риск: во внутреннем AI loop опечатка в необязательном аргументе может быть молча проигнорирована. Рекомендуется отдельным изменением ввести общий strict args policy (`extra="forbid"` или валидация unknown keys в registry) после инвентаризации всех внутренних вызовов.

## 4. Сводная таблица по 31 инструменту

Условные обозначения:

- **PASS** — registration/schema/RBAC и безопасная позитивная ветка проверены.
- **PASS\*** — позитивная ветка проверена в изоляции/с mocked builder, потому что production-positive требовал бы записи или отсутствующего физического ресурса.
- **RISK** — инструмент работает, но есть эксплуатационный/архитектурный риск.
- Латентность указана по последним полным/edge прогонам; внешние системы могут колебаться.

| Инструмент | Permission/effect | Результат | Факты проверки |
|---|---:|---|---|
| `office.tasks.search` | `tasks.read` / read | **PASS** | Реальный production read: `ok=True`, видимо 45 задач, финальная латентность 142 ms. Схема limit/offset/status/project/query корректна. Viewer baseline даёт доступ — это ролевая модель портала. |
| `office.tasks.get` | `tasks.read` / read | **PASS** | Реальный вызов по найденной задаче: `ok=True`, 15-21 ms. Ошибка missing task управляемо `Task not found`. |
| `office.tasks.projects` | `tasks.read` / read | **PASS** | Реальный список проектов: `ok=True`, 1-2 ms, 5 проектов. |
| `office.action.task_create_draft` | `tasks.create` / action | **PASS\*, fixed** | Селекторы исполнителя/проекта/контролёра теперь обязательны и mutually exclusive в JSON Schema. Реальные project/user resolution проверены, builder замокан, `ok=True`; production pending action не создан. |
| `office.action.task_comment_draft` | `tasks.write` / action | **PASS\*** | Builder mocked: `ok=True`, 9-12 ms. RBAC negative: пользователь без `tasks.write` получает `PermissionError` до выполнения. |
| `office.action.task_status_draft` | `tasks.write` / action | **PASS\*** | Builder mocked: `ok=True`, 9-11 ms. RBAC negative без `tasks.write` корректен. |
| `office.workday.summary` | `tasks.read` / read, timeout 300 s | **PASS** | Реальный вызов: `ok=True`, 1193 ms, результат содержит `generated_at`, `mail`, `tasks`. Внешняя почта встроена в data-часть и не превращает весь вызов в exception. |
| `office.announcements.list` | `announcements.read` / read | **PASS** | Реальный вызов: `ok=True`, 21-22 ms, 1 актуальное объявление. |
| `office.announcements.get` | `announcements.read` / read | **PASS** | Реальный вызов по id: `ok=True`, 9-10 ms. |
| `kb.articles.search` | `kb.read` / read | **PASS / RISK** | Безопасный empty-query production read: `ok=True`, 11-36 ms, `total=126`. Но non-empty search вызывает `ensure_index_fresh` и потенциально может синхронизировать/переиндексировать chunks в app DB. Поэтому полнотекстовый production probe специально не запускался; это несоответствие чистому read-only эффекту зафиксировано как архитектурный риск. |
| `kb.articles.get` | `kb.read` / read | **PASS** | Реальный вызов: `ok=True`, 2-3 ms. |
| `kb.attachments.get_text` | `kb.read` / read | **PASS\*** | Production metadata ссылается на файл, отсутствующий в worktree filesystem — реальный positive невозможен. Isolated positive с реальным temp txt/extraction: `ok=True`, 78 ms. |
| `kb.attachments.send` | `kb.read` / delivery | **PASS\*** | При выключенной bot-настройке управляемый `ok=False`. Isolated enabled positive: `ok=True`, delivery projection присутствует. Описание side effect исправлено. |
| `kb.categories.list` | `kb.read` / read | **PASS** | Реальный вызов: `ok=True`, 1-4 ms, 1 категория. |
| `voice.meetings.search` | `voice.read` / read | **PASS\*** | Production реальных `meeting_report.json` нет: empty result `ok=True`, 0 ms. Positive проверен на временном voice tree: найден 1 отчёт. RBAC без `voice.read` — `PermissionError`. |
| `voice.meeting.get` | `voice.read` / read | **PASS\*** | Missing report в production управляемо `Meeting not found`. Positive на временном отчёте: `ok=True`, возвращает summary/topics/action_items/open_questions. |
| `me.equipment` | `chat.ai.use` / read | **PASS** | Реальный вызов: `ok=True`, 14-15 ms, список ограничен 50 позициями с `truncated=True`. Self-service identity описана явно. |
| `me.computer.health` | `chat.ai.use` / read | **PASS** | Реальный вызов: `ok=True`, 461-649 ms, найден 1 host. Описание фиксирует, что это только компьютер спрашивающего. |
| `me.account.status` | `chat.ai.use` / read | **PASS** | Реальный AD-lookup: `ok=True`, 4153-4165 ms. Медленнее обычного read, но в пределах timeout. |
| `me.mailbox.quota` | `chat.ai.use` / read | **PASS** | Реальный вызов: `ok=True`, 30-34 ms. |
| `me.files.search` | `my_files.read` / read | **PASS** | Реальный поиск pdf: `ok=True`, 34-76 ms, 2 совпадения. |
| `me.files.attach` | `my_files.read` / delivery | **PASS** | Реальный staging вызов: `ok=True`, 18-34 ms, `requires_delivery=True`; файл не отправлялся и счётчики не менялись. |
| `me.it_requests` | `chat.ai.use` / read | **PASS / RISK** | Реальный 1C вызов: `ok=True`, но 27.7-29.9 s. Это близко к операционно неприятной зоне при default timeout 120 s и может создавать «молчание» ассистента. Нужен отдельный timeout/кэш/прогресс или быстрый empty/fail режим. |
| `helpdesk.request_draft` | `chat.ai.use` / action | **PASS\*** | Builder mocked: `ok=True`, 7-8 ms. Проверено, что title/description нормализуются в email draft до confirmation; письмо не отправлялось. Описание теперь явно запрещает подачу от чужого имени. |
| `ai.files.create` | `chat.ai.use` / artifact, timeout 300 s | **PASS** | Реальный in-memory xlsx/json generation: `ok=True`, 0-5 ms. Никаких файлов вне isolated artifact store не создавалось. Описание разведено с export/report. |
| `ai.files.report` | `chat.ai.use` / artifact, timeout 300 s | **PASS** | Реальный in-memory report generation: `ok=True`, 0-5 ms. Описание разведено с create/export. |
| `ai.files.convert_document` | `chat.ai.use` / artifact, timeout 600 s | **PASS\*** | Negative real path без trigger attachment: управляемое `ok=False`, 801-916 ms. Positive orchestration с моками conversion/export: `ok=True`, файловая проекция корректна. Полный production positive потребовал бы реального чат-вложения и vision LLM, поэтому осознанно не выполнялся. |
| `chat.users.search` | `chat.read` / read | **PASS** | Реальный поиск: `ok=True`, 10-13 ms, 1 совпадение. |
| `chat.conversations.search` | `chat.read` / read | **PASS** | Реальный поиск: `ok=True`, 1458-1481 ms, 1 совпадение. Медленнее остальных chat reads, но приемлемо. |
| `chat.action.message_send_draft` | `chat.write` / action | **PASS\*, fixed** | Теперь требуется ровно один recipient selector; text-only вызов отклоняется до выполнения. Builder mocked: `ok=True`, production сообщение/действие не создавались. |
| `ai.request_tool_group` | `chat.ai.use` / meta | **PASS** | Реальный вызов для группы `files`: `ok=True`, 0 ms, returned `system_instruction` и 3 tool schemas. |

Итог по таблице: **31/31 инструментов в рабочем состоянии для своих задокументированных контрактов**. Из них 22 имеют реальный production read/artifact positive, оставшиеся 9 — только безопасный positive с mocked builder или временными ресурсами. Это не снижает вывод по orchestration: builder мокался только после входной validation, RBAC, resolution и формирования payload.

## 5. Ошибки и наблюдаемая форма отказов

Ошибки двух видов:

- входные ошибки/RBAC поднимаются как exceptions (`AiToolValidationError`, `PermissionError`) до выполнения;
- доменные/внешние ошибки часто возвращаются как `AiToolResult(ok=False, error=...)` без exception.

Это не единообразный публичный error contract, но он последовательно отражает текущую архитектуру registry. Внешний MCP gateway дополнительно нормализует ошибки на своей границе. Полная унификация кодов ошибок — отдельная задача D7/архитектурного этапа, в текущий minimal diff не входила.

Управляемость negative paths подтверждена для:

- `chat.action.message_send_draft` без получателя — validation error, выполнение не начинается;
- `office.action.task_create_draft` без селекторов — validation error, выполнение не начинается;
- `voice.meeting.get` с отсутствующим отчётом — `Meeting not found`;
- `kb.attachments.send` при отключённой доставке — явный `ok=False` с пользовательски понятным сообщением;
- `ai.files.convert_document` без доступного trigger attachment — явный `ok=False`.

## 6. Производительность

Наблюдаемые интервалы на production-like данных:

- большинство локальных SQL/PostgreSQL reads: **1-150 ms**;
- `me.computer.health`: **461-649 ms**;
- `office.workday.summary`: **1193 ms**;
- `chat.conversations.search`: **1458-1481 ms**;
- `me.account.status`: **4.1-4.2 s** из-за AD lookup;
- `me.it_requests`: **27.7-29.9 s** из-за 1C.

`me.it_requests` — главный latency-риск. Он пока укладывается в default timeout 120 s, но почти полминуты блокирует сценарий ответа. До оптимизации нельзя экстраполировать стабильность на пиковую нагрузку 1C.

## 7. Что сознательно не проверялось и почему

1. **Полное end-to-end создание production pending actions.** Запрещено production safety и не нужно для выявления orchestration: builder invocation проверен моками, при этом реальные resolution/validation/RBAC выполнялись.
2. **Полнотекстовый `kb.articles.search` с non-empty query против production.** Он может вызвать `ensure_index_fresh` и писать индексные таблицы. В read-only аудите такой вызов недопустим; проверен safe empty-query path и код indexing path.
3. **Реальный positive `kb.attachments.*` по production attachment.** Metadata указывает на файл, которого нет в worktree filesystem. Это не доказывает дефект tool logic; isolated positive проходит.
4. **Voice positive на реальных данных.** В `voice_video/output` в проверяемых checkout нет ни одного `meeting_report.json`; positive проверен на временном дереве.
5. **Полный positive `ai.files.convert_document` с реальным PDF и vision LLM.** Это потребовало бы создания/использования production chat attachment и недетерминированного LLM. Проверены negative real path и deterministic positive orchestration.

## 8. Остаточные риски и рекомендации

1. **KB search hidden write effect.** `kb.articles.search` декларирован как read, но non-empty запрос может запускать индексную синхронизацию. Рекомендация: вынести индексацию в явный background/operator flow или гарантировать, что request-time search не пишет в app DB; до этого в MCP/read-only режиме считать полнотекстовый search условно мутирующим.
2. **Silent extra arguments в прямом registry вызове.** MCP gateway уже отклоняет unknown args, но internal registry/Pydantic путь игнорирует их. Рекомендация: централизованный strict validation policy после проверки всех 100 tools.
3. **`me.it_requests` latency.** Нужен продуктовый/технический выбор: dedicated timeout, кэш, быстрый degradation, async progress или ограничение вызова по явному запросу.
4. **Контракт ошибок не uniform.** Стоит отдельно стандартизировать machine-readable `error.code` и деление validation/permission/domain/external/timeout.
5. **Fallback контролёра в task create стал недостижим через новый strict schema.** Это осознанное ужесточение, но dead fallback желательно либо удалить, либо документировать как legacy server path при отдельной чистке.
6. **`_report_file_spec` duplicate v1 в `files.py`.** Есть мёртвая/legacy ветка проекции report spec; runtime не ломается, но это maintenance risk. Не исправлялось как unrelated drive-by refactor.
7. **Viewer baseline широкий.** Это текущая портальная ролевая модель, а не дефект инструментов. Если внешний MCP будет выдаваться не всем портальным пользователям, нужно отдельно пересматривать baseline или выдавать MCP-only role.

## 9. Выполненные проверки

Команды/artifacts:

- Harness before: `C:/Temp/auditfix/mcp31-results-before.json` — 20 ok / 24 error; подтвердил D5 до исправления.
- Harness intermediate after: `C:/Temp/auditfix/mcp31-results-after.json` — 32 ok / 11 error.
- Harness final: `C:/Temp/auditfix/mcp31-results-after-final.json` — **32 ok / 11 expected-negative-or-environment error**, 43 rows, 38.3 s.
- Edge positive: `C:/Temp/auditfix/mcp31-edge-positive.json` — **6/6 ok**.
- `pytest -q tests/test_ai_new_tools.py tests/test_ai_tool_permissions.py` — **46 passed** за 7.27 s после финального изменения works schema.
- Точечные MCP tests:
  - `test_tools_list_returns_full_exposed_read_set_for_authorized_user`
  - `test_tools_list_never_contains_act_drafts`
  - `test_tools_list_never_contains_excluded_broad_or_active_reads`
  — **3 passed** за 8.56 s.

## 10. Изменённые файлы

Код и тесты в worktree. Это список файлов, где в рамках проверки менялись описанные выше D5/D6/D8-фрагменты; worktree является общим integration workspace, поэтому те же файлы могут содержать независимые правки других доменных агентов, которые здесь не переопределялись и не относятся к этому отчёту:

- `WEB-itinvent/backend/ai_chat/tools/office.py`
- `WEB-itinvent/backend/ai_chat/tools/chat.py`
- `WEB-itinvent/backend/ai_chat/tools/itinvent_works.py`
- `WEB-itinvent/backend/ai_chat/tools/self_service.py`
- `WEB-itinvent/backend/ai_chat/tools/warehouse.py`
- `WEB-itinvent/backend/ai_chat/tools/kb.py`
- `WEB-itinvent/backend/ai_chat/tools/files.py`
- `tests/test_ai_new_tools.py`

Verification harness и временные артефакты находятся вне репозитория в `C:/Temp/auditfix/` и не предназначены для commit:

- `verify_mcp31.py`
- `probe_edge_positive.py`
- `mcp31-results-before.json`
- `mcp31-results-after.json`
- `mcp31-results-after-final.json`
- `mcp31-edge-positive.json`

Deployment/restart/migrations не выполнялись. Production не изменялась.
