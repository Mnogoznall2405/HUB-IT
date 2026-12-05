# Архитектурное предложение: корпоративные шаблоны и Skills через HUB-IT KB

Статус: предложение без реализации отдельного хранилища. Цель — переиспользовать существующую базу знаний, каталоги, full-text index и MCP READ tools; не дублировать KB и не создавать вторую систему шаблонов.

## Что уже есть

Текущие MCP READ tools достаточны для discovery-фазы:

- `kb.categories.list` — список доступных категорий KB;
- `kb.articles.search` — поиск по тексту статьи и вложений через full-text index;
- `kb.articles.get` — структурированная карточка статьи и metadata вложений;
- личные/корпоративные файлы могут разрешаться существующими file/contact resolution tools там, где это уже разрешено ACL.

В MCP v1 `kb.attachments.get_text` и `kb.attachments.send` не экспонируются: первый может вернуть слишком большой недоверенный документ без document-specific projection, второй является delivery-side capability. Это не мешает discovery, но является известным ограничением будущего OfficeAgent handoff.

## Предлагаемая модель шаблонов

1. **Хранение:** утверждённые корпоративные шаблоны остаются обычными статьями/вложениями KB. Отдельной таблицы или сервиса шаблонов не создаём.
2. **Классификация:** используем существующие поля KB:
   - `category` — владелец/область, например `Шаблоны/HR`, `Шаблоны/ИТ`;
   - `article_type` — тип знания; для шаблонов рекомендуется отдельное значение только если оно уже поддержано или будет добавлено продуктовым изменением KB;
   - `tags` — machine-readable маркеры вида `template`, `approved`, `docx`, `office-agent`, `department:it`.
3. **Метаданные:** профиль заполнения описывается в структурированном поле статьи (`content`) как инструкция для человека/OfficeAgent. Не добавлять скрытый parallel schema, который UI KB не понимает.
4. **Версия источника истины:** canonical document — primary attachment статьи; текст статьи объясняет назначение, ограничения и required placeholders.
5. **Права:** доступ определяется существующим KB ACL/current_user. MCP не добавляет bypass и не передаёт attachment bytes без отдельного security review.

## Поток OpenCode -> OfficeAgent.NET

1. OpenCode формулирует задачу пользователя и выполняет `kb.articles.search` с русскоязычным названием шаблона/подразделения.
2. OpenCode открывает выбранную статью через `kb.articles.get` и получает:
   - `id`, `title`, `category`, `tags`, `updated_at`;
   - summary и structured instructions;
   - `primary_attachment_id` и attachment metadata.
3. OpenCode не заполняет корпоративный документ сам. Он формирует локальное задание для Desktop/OfficeAgent.NET:
   - KB article id;
   - attachment id/name;
   - список placeholders и значения, подтверждённые пользователем;
   - ссылку/идентификатор источника для audit.
4. Desktop/OfficeAgent.NET получает файл только через авторизованный существующий backend API от имени пользователя, заполняет локально и возвращает результат пользователю. MCP не становится файловым delivery proxy.
5. Любое сохранение обратно в HUB является ACT и должно идти через будущий draft/confirm contract, а не READ tool.

## Профессиональный профиль сотрудника

Нужно переиспользовать уже существующие narrow READ tools вместо broad aggregation:

- directory/employee search — идентификация человека;
- org-structure/company tools — подразделение и роль;
- equipment/computer lookup — только если запрос явно связан с рабочим местом;
- задачи/протоколы — только owner-scoped или разрешённые ACL.

`itinvent.user.by_name` и `itinvent.user.full_context` остаются исключёнными из MCP: они агрегируют слишком широкий PII context. Для Skills лучше добавить узкие purpose-specific tools только при реальной потребности и после privacy review.

## Личные шаблоны

Личные шаблоны должны оставаться в личных файлах сотрудника. OpenCode может искать их существующими owner-scoped file tools, но передача содержимого в OfficeAgent.NET также должна идти через локальный Desktop flow. Не смешивать личные шаблоны с approved corporate KB без явного действия владельца/модератора.

## Минимальные будущие изменения

Не реализуются в текущем PR, но рекомендуются отдельными задачами:

1. document-specific safe projection для KB attachments (streaming/bounded extraction, section metadata, truthful truncation);
2. server-authorized attachment download ticket для Desktop/OfficeAgent.NET с коротким TTL и audit;
3. явный approved-template marker в KB UI, если продуктовые требования подтвердят необходимость;
4. negative tests: untrusted KB text не может заставить OpenCode выполнить ACT, выдать чужие данные или обойти user confirmation.

## Критерии готовности

- модель может найти template discovery card без raw document ingestion;
- пользователь видит источник шаблона и значения placeholders до запуска OfficeAgent;
- OfficeAgent.NET получает файл только после проверки прав на сервере;
- audit содержит article/attachment ids и actor, но не тело документа;
- нет второго хранилища шаблонов и нет обхода KB ACL.
