# HUB Assistant Corporate Actions & Workflow Program — inception

Статус: фазы 0–1 реализованы (2026-12-10), ожидают коммита. Директива владельца: программа следует за Final Intelligence Release Gate (PR #197) и post-gate follow-up (PR #201). Production не трогать. Модель — исключительно DeepSeek Flash MAX через OpenCode Go. UPSTREAM FIRST.

Архитектурная основа (ранее согласованная): `WEB-itinvent/backend/assistant_gateway/MCP_ACT_CONTRACT.md` — MCP никогда не выполняет бизнес-изменение напрямую; единственный путь — draft/confirm через `AppAiPendingAction` и существующий confirmation flow с frozen payload, CAS `pending -> executing`, повторной проверкой RBAC и идемпотентностью.

## 1. Карта возможностей: что уже существует

Инвентаризация по коду (не по документам), 2026-12-10:

| Возможность программы | Существующая инфраструктура | Пробел |
|---|---|---|
| Письма с вложениями | `MailSendDraftTool`/`MailReplyDraftTool` (office.py), `_execute_office_mail`, mail idempotency ledger, `_normalize_mail_attachment_refs` + generated-file specs | Нет MCP-поверхности (блокеры 1–2); attachments из созданных в OpenCode документов требуют моста workspace→mail |
| Сообщения в чаты | `ChatMessageSendDraftTool` (chat.py), `ACTION_CHAT_MESSAGE_SEND` в executor | Блокеры 1–2; групповые чаты — проверить покрытие resolver'а |
| Отправка созданных документов | generated-file specs в mail pipeline (`_normalize_mail_generated_file_specs`) | Мост из OpenCode workspace (docs_create_* artifacts) в mail attachments — ключевая интеграционная новизна программы |
| Постановка задач | `TaskCreateDraftTool`/`TaskCommentDraftTool`/`TaskStatusDraftTool` (office.py), executors реализованы | Блокеры 1–2 |
| Сохранение в My Files | `FilesCreateTool` (files.py), `MyFilesAttachTool` (self_service.py) | Проверить effect-классификацию и MCP-совместимость; мост workspace→My Files |
| Корпоративные шаблоны | Каталог `templates.py` остаётся только для чтения в MCP. В серверной беседе доступно [заполнение копии DOCX](UNIFIED_ASSISTANT.md#заполнение-корпоративного-бланка-docx) по явной команде сотрудника. | Перенос выбранной копии в рабочую область OpenCode и проверка реальных бланков |
| Подтверждаемые операции IT Invent | Полный набор draft tools: transfer, status/location change, consumable consume/qty, works (cartridge/battery/component/pc_cleaning), helpdesk, ad.unlock, network.wol; executors реализованы включая status/location | Блокер 1; инвентарные draft tools требуют RBAC database.write у пользователя гранта |
| Напоминания | `transfer_act_reminder_service.py`, deadline reminder migration `20260624_0056` — инфраструктура напоминаний существует как backend-сервисы | Нет user-facing tool «напомни мне» — это новая возможность (design required) |

## 2. Блокеры ACT-контракта: проверка актуальности по коду

| Блокер (из MCP_ACT_CONTRACT) | Статус 2026-12-10 | Доказательство |
|---|---|---|
| 4. status/location inventory drafts создают неисполняемые карточки | **Устарел — исправлено ранее** | `_execute_status_change`/`_execute_location_change` в dispatch confirm_action (action_cards.py ~112252) |
| 3. Создание draft неидемпотентно | **Актуален** | `AppAiPendingAction` без dedupe_key/unique constraint (appdb/models.py); повтор после timeout создаёт дубль карточки |
| 1. Нет conversation surface для MCP | **Актуален** | draft tools требуют `conversation_id`/`run_id` портальной ai_chat-сессии; OpenCode sessions не являются portal conversations |
| 2. Communication intent нельзя доверять MCP arguments | **Актуален** | draft_policy строится из серверного trigger text пользователя портала; MCP-вызовы не несут доверенного intent |

## 3. Фазы реализации

### Фаза 0 — серверный фундамент (РЕАЛИЗОВАНО)

- **dedupe_key для идемпотентного создания draft** (блокер 3): server-computed sha256 из (action_type, database_id, canonical payload); partial unique index `(conversation_id, requester_user_id, dedupe_key) WHERE status IN ('pending','executing')` через alembic `20261210_0191` + ORM `__table_args__`; повторное создание возвращает существующую карточку с `dedupe_replayed: true`; логически истёкшие коллизии reap'ятся при создании (pending→expired), терминальные статусы освобождают ключ. Scope включает conversation_id: retry-сценарий MCP (внутри одной surface-conversation) покрыт полностью; cross-conversation redisplay — задел фазы surface. Тесты: `tests/test_ai_action_dedupe.py` 10/10 (migration upgrade/downgrade + поведение).

### Фаза 1 — conversation surface service + non-communication drafts (РЕАЛИЗОВАНО, flag default-off)

- **Surface service** `backend/ai_chat/act_surface.py`: find-or-create реального main-assistant conversation пользователя (не per-session synthetic), материализация карточки bot-сообщением с attach, cancel-orphan при сбое материализации. Идемпотентность материализации складывается из dedupe (стабильный run_id карточки) + chat client_message_id dedupe — повтор не создаёт ни дубль карточки, ни дубль сообщения.
- **MCP integration** `assistant_gateway/mcp.py`: `MCP_ACT_DRAFT_ENABLED` default false; `MCP_ACT_DRAFT_TOOL_IDS` env-override поверх curated default (office.tasks 3 + helpdesk + itinvent 9); communication drafts (mail×2, chat) **hard-excluded в коде** — не включаются даже явным перечислением (блокер 2 — инвариант кода, не конфигурации). Portal-only confirm; wire shape по контракту: pending_action_id/confirm_required/confirm_surface/minimized preview (без полного body echo). Аннотации tools/list честные: readOnlyHint=false, idempotentHint=true (dedupe).
- Тесты: `tests/test_assistant_mcp_act_draft.py` 7/7 — флаг default-off (T-08), exposure/annotations, communication hard-exclusion, e2e создание через реальный surface (НЕ mcp-* conversation), идемпотентный retry, RBAC-отказ, cancel-orphan при сбое материализации. Регрессия `test_assistant_mcp.py` 115/115.
- Известный задел: dedupe scope per-conversation — cross-run повтор в той же conversation возвращает старую карточку на старом сообщении (redisplay UX — отдельная задача); ad.unlock/network.wol в default allowlist НЕ входят (operator opt-in через env).

### Фаза 2 — communication drafts + trusted intent

Проверка текста перед показом «Отправить»: портал не исправляет письмо незаметно. Для явного текста после двоеточия или перевода строки он сопоставляет время `ЧЧ:ММ` и распознаваемые даты с предложением модели, отсеивает известные добавленные просьбы. Служебная подсказка об отправке и незапрошенная подпись «С уважением» проверяются и в коротких контекстных поручениях. При расхождении показывается предупреждение без кнопки отправки. Это эвристика качества, а не гарантия смысла, адреса или полномочий. Полный текст всегда проверяет сотрудник.

Для отдельных простых вопросов об отделе, должности, кабинете, своей технике или отправителе шлюз передаёт модели подмножество уже предложенных инструментов OpenCode и сохраняет `question`, если он доступен. Это не фильтр доступа. При нескольких сообщениях пользователя, изображении, явном выборе инструмента, недостающем инструменте или другой истории вызовов выбор не сокращается. Права и исполнение остаются на стороне HUB.

**Совместимость с обновлениями OpenCode 2.4.5.** Для уточнений использовать штатные `question`/Form и их интерфейс в OpenCode; для разового разрешения — штатное `permission` с решением `once`, а не параллельные диалог и очередь. Ни ответ на вопрос, ни разрешение выполнить инструмент не подтверждают отправку письма в HUB. У стандартной MCP elicitation в этой версии владелец формы — `global`, а не конкретное сообщение сотрудника.

Патч `0013-hub-admitted-input-correlation.patch` добавляет только идентификатор фактически принятого одиночного ввода в служебные метаданные вызова HUB. Публичный `session.prompt` знает идентификатор входа, `tool.execute.before` — идентификатор сообщения ассистента и вызова, а `mcp.transform` меняет конфигурацию сервера, не метаданные отдельного запроса. При обновлении сначала проверить эти три точки расширения. Если штатный путь связывает вызов с принятым вводом, переносить `0013` не нужно: заменить его после положительного теста одиночного ввода и отрицательных тестов объединённых вводов, продолжения без нового ввода и другого MCP-сервера. Не подменять эту проверку поиском последнего сообщения в сессии. Приём ввода по расписанию (automation admission, в том числе ручной «Run now») не считается пользовательским намерением: корреляция для таких вводов fail-closed отсутствует, а ручной запуск автоматизации точно так же не является полномочием на коммуникацию.

- Обычный каталог MCP не открывает почту и чаты через `MCP_ACT_DRAFT_TOOL_IDS`. Отдельный путь Desktop для **нового письма одному адресату без вложений и копий** требует одновременно `MCP_ACT_DRAFT_ENABLED` и `MCP_ACT_MAIL_INTENT_ENABLED` (оба по умолчанию выключены), действующего гранта, `chat.ai.use` и `mail.access`. `x-hub-mail-client: desktop-v1` определяет версию каталога, но не разрешает создание карточки. Ответы, чаты и вложения остаются за пределами этого пути.
- Установленные факты по OpenCode 2.4.5 (расследование закрыто): `tool/mcp.ts` передаёт runtime sessionID, `mcp/client.ts` помещает его в `_meta['ai.opencode/sessionID']`; `session/runner/step.ts` выставляет `messageID` равным assistantMessageID (а не id пользовательского prompt); relay `OpenCodeApiPolicy.TryValidatePromptBody` допускает optional id. Ни «последнее сообщение с role=user», ни grant_jti, ни эти идентификаторы не доказывают пользовательский жест — использовать их как доверенный intent нельзя.
- Для «Подготовь письмо на ivanov@example.org: в тексте укажи petrov@example.org» портал удерживает исходный запрос до 45 секунд и показывает адрес и поручение вне iframe. Только «Создать черновик» передаёт `mailDraftOnce` в Desktop вместе с тем же вводом. У iframe нет этого поля. Это разрешение подготовить карточку, не отправить письмо. Отмена, смена гранта или истечение времени снимают запрос; повтор с тем же идентификатором не получает новое разрешение.
- При косвенном поручении («Отправь мою технику ему») используется штатный `question`: один вопрос с заголовком «Получатель письма», в `label` только email, в `description` имя и подразделение. Портал сопоставляет `session.inbox.delivered` с исходным вводом и принимает `form.created` → `form.replied` для той же сессии, формы и предложенного адреса. Для явного адреса повторный выбор не требуется.
- Для «Отправь письмо Пахотину» и «Отправь это Пахотину» модель ищет контакт через `office.mail.contacts.resolve`. При одном результате выбор не нужен: портал сам запрашивает `/mail/contacts` по фамилии из адресной части исходного ввода. Нужна ровно одна запись GAL или каталога HUB с совпадающей фамилией и тем же адресом. Несовпадение, обрыв потока, смена ввода или гранта отменяют предложение. При нескольких кандидатах нужен штатный `question`.
- Для «Отправь» при `mail_send_preview` одиночное письмо без копий и вложений показывается в HUB после `session.execution.succeeded`. `session.text.ended` задаёт только предложение: строки «Кому: адрес», «Тема: тема», пустая строка и текст. Адрес должен совпасть с вводом, выбором или проверенным контактом. Только кнопка «Отправить» в портале передаёт просмотренный снимок в `POST /api/v1/mail/messages/assistant-confirm`. Это обычная авторизация портала, а не MCP: проверяются текущая сессия, binding, права и флаги, обязателен ключ идемпотентности на пользователя, сессию и ввод OpenCode. Второго запроса модели при подтверждении и промежуточного черновика нет. При неизвестном исходе проверить «Отправленные», не повторять автоматически.
- При совпадении сессии и принятого сообщения в `_meta` единственного `tools/call` Desktop запрашивает `POST /api/v1/assistant/mail-intents` с действующим грантом и одобренным текстом. У изолированного OpenCode нет выхода на этот маршрут. Сервер проверяет грант и права, а не сам жест: доверенная граница жеста — верхний документ HUB и Desktop. Полученный ключ (до 180 секунд без продления) Desktop добавляет только в исходящий запрос к HUB MCP. В аргументах инструмента, истории OpenCode и хранилище iframe ключа нет.
- Для OpenCode 2.4.5 обязательны `ai.opencode/sessionID` и `hub/admittedInputID`. Штатный SDK при `onprogress` также передаёт числовой `progressToken`, равный JSON-RPC `id`; это не авторизация. При обновлении проверять настоящий вызов SDK, а не только вручную составленный JSON. Штатное `delivery: "steer"` при простое допустимо, но ввод в уже выполняющийся шаг, объединённые сообщения, автоматизации, подагенты и продолжение без нового ввода не дают права на черновик. `delivery: "queue"` не получает разрешения на границе HUB.
- Backend проверяет доверенную ассоциацию и точный pin recipient/channel/attachment. CAS захвата handle и создание карточки разделены: replay возвращает только уже завершённую pending-карточку, повтор in-flight или оборвавшегося захвата отклоняется без второго создания; конфликтующий дубль не создаёт вторую карточку. Портал остаётся ЕДИНСТВЕННЫМ маршрутом подтверждения (confirm).
- Verification gate фазы: положительный сценарий — submit человеком; те же слова в файле или scheduled prompt — карточки нет; два перекрывающихся prompt'а и out-of-order завершение MCP никогда не меняют получателей местами; cross-session replay/expiry/account switch — карточки нет; retry возвращает ту же карточку/ничего не отправляет. Fail closed; изменений конфигурации, deployment и audit payloads не требуется.

### Фаза 3 — desktop proof-of-user-gesture

- Подтверждение карточки внутри OpenCode surface: явный user gesture вне model-controlled arguments (по аналогии с webfetch permission host-chrome — доказанный паттерн в FU-5), server-recognized proof. До реализации — confirm остаётся portal-only.

### Фаза 4 — capability-специфичные мосты

- После явного `hub-document/save` Desktop выдаёт верхнему документу HUB квитанцию без пути. Нажатие «Сохранить в Мои файлы» запрашивает `opencode.readSaved` по идентификатору квитанции текущего экземпляра. Desktop повторно открывает проверенную копию, сверяет размер и SHA-256 и передаёт её через read-only shared buffer WebView2. Старый Desktop или недоступная копия — выбор файла вручную с той же проверкой. При смене экземпляра квитанции отзываются.
- Портал сверяет снимок и использует штатный `POST /my-files/upload-sessions` с `exclusive: true`. Без подтверждения этого режима в ответе нельзя передавать байты или отменять потенциально чужую загрузку. Обычная докачка не подхватывает такую сессию. До завершения можно отменить загрузку; потеря ответа после начала `/complete` требует проверки «Моих файлов», а не автоматического повтора. Карточки письма и чата с вложением пока создаются через формы портала по `file_id` и SHA-256, не из аргументов MCP.
- `templates.get` различает сбой чтения DOCX и успешный осмотр без полей. Текстовые `{{подсказки}}` могут пересекать границы форматирования, но не абзацев; они не доказывают наличие заполняемого поля. Каталог не переносит бланк в рабочую область и не гарантирует экспорт. Для загруженной копии сначала нужен `inspect_template`, а после изменения — штатная проверка экспорта. Успех на размеченных тестовых бланках не подтверждает совместимость корпоративных оригиналов.
- Напоминания: без нового user-facing tool — встроенные OpenCode Automations (local persistent, catch-up once); при остановленном процессе уведомление не гарантируется.

## 4. Инварианты программы

1. Модель никогда не выполняет бизнес-изменение: ни напрямую, ни через self-confirm. Подтверждение — всегда пользовательский жест вне model-controlled канала.
2. Frozen payload + CAS + RBAC re-check при create/confirm/execute — без исключений.
3. Идемпотентность на создании (dedupe_key) и исполнении (existing ledgers/operation_id).
4. Audit: идентификаторы, тип, результат, actor — без тел писем/файлов/секретов.
5. Feature flags default-off; включение — осознанная операция с отдельным решением.
6. Benchmark-измеримость: action scenarios добавляются в dev-set после фазы 1 (через stand-режим FU-1).
