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
| Корпоративные шаблоны | `templates.py` — read-инструменты уже в MCP (`hub_templates_*` в live-каталоге) | Использование шаблонов при создании документов в OpenCode (skill/tool integration) |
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

- Доверенный intent-канал: server-side trigger text из реального пользовательского сообщения поверхности. Для OpenCode surface — последнее user-сообщение сессии передаётся shim'ом как part of session context (не model-controlled: shim подписывает/передаёт вне arguments модели). mail/chat draft tools включаются после этого.
- Групповые чаты: resolver coverage, ACL участников.

### Фаза 3 — desktop proof-of-user-gesture

- Подтверждение карточки внутри OpenCode surface: явный user gesture вне model-controlled arguments (по аналогии с webfetch permission host-chrome — доказанный паттерн в FU-5), server-recognized proof. До реализации — confirm остаётся portal-only.

### Фаза 4 — capability-специфичные мосты

- OpenCode workspace → mail attachments: созданный документ (docs_create_* artifact) прикрепляется к mail draft через broker-mediated handoff (bytes никогда не проходят через модель; ссылка на workspace artifact в payload draft, materialization при confirm).
- Workspace → My Files: то же через FilesCreate.
- Шаблоны в создании документов: templates read tools уже в MCP; интеграция в document creation flow (skills/instructions).
- Напоминания: новый design — user-facing reminder tool поверх существующей service-инфраструктуры.

## 4. Инварианты программы

1. Модель никогда не выполняет бизнес-изменение: ни напрямую, ни через self-confirm. Подтверждение — всегда пользовательский жест вне model-controlled канала.
2. Frozen payload + CAS + RBAC re-check при create/confirm/execute — без исключений.
3. Идемпотентность на создании (dedupe_key) и исполнении (existing ledgers/operation_id).
4. Audit: идентификаторы, тип, результат, actor — без тел писем/файлов/секретов.
5. Feature flags default-off; включение — осознанная операция с отдельным решением.
6. Benchmark-измеримость: action scenarios добавляются в dev-set после фазы 1 (через stand-режим FU-1).
