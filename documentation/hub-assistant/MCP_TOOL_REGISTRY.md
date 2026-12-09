# Архитектура инструментов

## Группы

| Группа | Где выполняется | Механизм | Права |
|---|---|---|---|
| Серверные корпоративные | backend HUB-IT | один MCP `hub` (streamable HTTP) поверх `AiToolRegistry` | RBAC на каждом вызове (`tool_permissions.user_can_use_tool`), режим CHAT/READ/ACT, ACT — только draft → подтверждение |
| Локальные документные | ПК, вне песочницы | .NET MCP `hub-docs` (`Hub.AgentTools`), stdio через broker | Только файлы рабочей области сессии; запись через broker с аудитом |
| Лёгкое извлечение | ПК, в песочнице | read-инструменты OpenCode в рабочей области | `external_directory` запрещён |
| Гибридные | оркестрация агентом | серверный `get` → локальная обработка → серверный `save`/`draft` | права сервера на каждом шаге |

## Требования MCP gateway `hub`

Единый реестр (существующие tool id), JSON Schema из pydantic-моделей аргументов, версия контракта в `serverInfo`, `tools/list` фильтруется по правам пользователя гранта, READ/ACT по `tool_effect`, идемпотентность ACT через ключ pending action, аудит `ai_tool_call`, таймауты/лимиты из `AiToolRegistry`, отмена через `notifications/cancelled`, артефакты — ссылками на «Мои файлы»/временное хранилище, подагенты используют тот же грант (права не расширяются).

## Контракт созданных документов

`docs_create_docx` и `docs_create_xlsx` возвращают прежние поля результата и аддитивный machine-readable completion contract: при успешном создании и уже выполненной структурной валидации `status="success"` и `completion="artifact_ready_validated"`; при невалидном артефакте — `status="error"` и `completion="artifact_validation_failed"`. Отдельный `validate_artifact` после успешного create не требуется. Когда относительный путь точно соответствует broker-политике `output/<ASCII-имя>` с lowercase `.docx`/`.xlsx`, также возвращается объект `download`: stock-форма `{type:"file",uri,mime,name}` плюс `sizeBytes`. `uri` формирует серверная сторона как canonical `https://hub-opencode.local/api/hub-documents/download?name=<имя>`; модель не выбирает URL. GUI использует этот durable JSON для карточки `AttachmentCard`. Для имён вне exact broker-политики объект отсутствует; это не расширение разрешённых форматов.

## Динамическое обнаружение

При ~100 инструментах сравнить: (1) прямой список всех, (2) группы `ai.request_tool_group` (уже существует в HUB), (3) поиск инструмента + раскрытие схемы. Решение — по замерам качества/латентности/токенов (BENCHMARKS.md). До замеров — группы (существующий механизм JEV).

## Реестр инструментов

Источник истины — `WEB-itinvent/backend/ai_chat/tools/context.py` (~100 id: itinvent.*, office.mail/tasks/*, kb.*, me.*, directory.*, mfu.*, ad.*, network.*, chat.*, warehouse.*, voice.*, ai.files.*, *.action.*_draft). MCP-имена: `hub_<tool_id с _ вместо .>`.
