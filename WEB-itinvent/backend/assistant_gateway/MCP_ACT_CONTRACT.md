# MCP ACT contract proposal (фаза 1 реализована, default-off)

Статус: фаза 1 реализована за feature flag `MCP_ACT_DRAFT_ENABLED` (default `false`, 2026-12-10). Пока флаг выключен, поведение в точности как раньше: ACT-инструменты не экспонируются, любой `action` tool по wire-name получает tool-level ошибку T-08 без побочных эффектов. Блокеры 1/3/4 закрыты (см. раздел «Независимая проверка» ниже и `documentation/hub-assistant/ACTIONS_PROGRAM.md`); блокер 2 (communication intent) остаётся инвариантом кода — mail/chat drafts не включаются никакой конфигурацией.

## Принципы

1. MCP никогда не выполняет бизнес-изменение напрямую. Единственный допустимый путь — существующий draft/confirm через `AppAiPendingAction` и portal confirmation flow.
2. Модель может только подготовить draft с frozen payload. Подтверждение должно быть отдельным пользовательским жестом вне свободного выбора модели.
3. Повторная проверка RBAC/ACL выполняется и при создании draft, и при confirm, и при исполнении.
4. Идемпотентность опирается на `pending_action_id`, CAS `pending -> executing` и frozen payload; повторный confirm не создаёт вторую операцию.
5. Истечение draft, отмена, restart recovery и `outcome=unknown` наследуются от существующего `action_cards.py` и не дублируются в MCP.
6. Audit пишет идентификаторы, тип действия, результат и actor, но не тела писем/файлов или секреты.

## Предлагаемый wire contract

### Draft creation

`tools/call` для action tool возвращает `isError=false` только если draft реально создан:

```json
{
  "ok": true,
  "data": {
    "action_card": {
      "pending_action_id": "uuid",
      "action_type": "office.mail.send",
      "status": "pending",
      "expires_at": "iso8601",
      "summary": "короткое безопасное описание",
      "preview": "минимально необходимый preview без лишнего содержимого",
      "confirm_required": true
    }
  }
}
```

Если подтверждение через текущий клиент недоступно, сервер должен вернуть `isError=true` и не создавать draft. Именно этот безопасный режим сейчас действует через T-08.

### Confirmation

Простой MCP-tool `confirm` недостаточен: модель могла бы сама подтвердить собственный draft после prompt injection. Допустимы только варианты:

- существующий portal GUI confirm в HUB;
- будущий OpenCode GUI confirm, который требует явного пользовательского действия и передаёт серверу proof-of-user-gesture вне arguments, заполняемых моделью;
- отдельный privileged client flow с тем же CAS и аудитом, если протокол докажет невозможность вызова подтверждения самой моделью.

### Server-side проверки перед включением

- draft payload frozen; редактирование создаёт `replace_action_id` и отменяет прежнюю версию;
- confirm допускает только owner session/user, а не произвольный `user_id` от клиента;
- permission/ACL перепроверяются на каждом шаге;
- one-shot execution через CAS, повтор безопасен;
- expiry/cancel/restart recovery покрыты тестами;
- communication drafts проходят `draft_policy.py` для send-intent/channel;
- аудит не содержит тела писем/файлов;
- отдельные негативные тесты prompt injection, replay, double-confirm и revoke-during-execution.


## Первые кандидаты на включение после user-gesture confirm

Не экспонируются в текущем MCP v1. Для каждого кандидата draft creation должен использовать уже существующий server-side tool/action-card executor, а не новую бизнес-логику:

1. `office.tasks.create` — создание задачи;
2. `office.tasks.status` / comment/update tools — изменение и комментирование задач;
3. `office.mail.send_draft` / `office.mail.reply_draft` — подготовка писем и ответов;
4. chat message draft tools — подготовка сообщений без прямой отправки;
5. `me.files.attach`/save-like tools — только после document-specific path/ACL review;
6. другие existing action tools — только после индивидуальной проверки idempotency, owner ACL, validation и audit.

Минимальный Desktop/OpenCode contract, который нужно согласовать отдельно: клиент обязан показать frozen summary/preview, потребовать явный user gesture вне model-controlled arguments, передать server-recognized confirmation proof и не позволять модели программно нажать/синтезировать это подтверждение. До реализации такого proof любой wire-level `confirm` tool остаётся запрещённым.

## Почему сейчас не включаем

OpenCode GUI пока не имеет подтверждённого серверного механизма user gesture для MCP ACT. Подключение draft tools без такого жеста либо бесполезно (draft нельзя подтвердить), либо опасно (если confirmation можно вызвать тем же model-controlled каналом). Поэтому в этой ветке ACT остаётся выключенным.

## Независимая проверка реализуемости (post-baseline)

Серверный draft/confirm lifecycle уже реализован и переиспользуется: frozen payload, owner/session checks, CAS `pending -> executing`, expiry/cancel/restart recovery, RBAC re-check и mail idempotency ledger. Статус четырёх блокеров:

1. **Нет conversation surface — ЗАКРЫТ (фаза 1).** `ai_chat/act_surface.py`: find-or-create реального main-assistant conversation пользователя, материализация карточки bot-сообщением с attach, cancel-orphan при сбое материализации. MCP-контекст для act-draft использует этот conversation вместо synthetic `mcp-{jti}`.
2. **Communication intent нельзя доверять MCP arguments — ЧАСТИЧНО СНЯТ решением владельца (2026-12-18, задача #238).** Ровно один carve-out: `office.action.mail_send_draft` экспонируется при цепочке флагов `MCP_ACT_DRAFT_ENABLED` + пара mail-intent + dedicated `MCP_ACT_MAIL_SEND_DRAFT_ENABLED` (default-off). Обоснование пересмотра: текстовый intent-контракт оказался фундаментально хрупким (regex-парсинг человеческого вывода модели), а карточка подтверждения сама является объектом авторизации — frozen payload, portal-only confirm, RBAC recheck. Индустриальный стандарт (OpenAI Agents SDK, MCP spec human-in-the-loop) подтверждает структурный путь. Сверх стандарта добавлена видимость инъекций: recipient anchor (сопоставление получателя с наблюдаемым вводом пользователя через POST /assistant/input-observations, in-memory TTL) как красная плашка на карточке, конфликты содержимого — жёлтые предупреждения, инъекционная сигнатура в теле — жёсткий отказ. Оператор по-прежнему НЕ может включить communication tools перечислением в `MCP_ACT_DRAFT_TOOL_IDS` — carve-out управляется только кодом и dedicated флагом. Reply/forward/chat drafts остаются hard-excluded. Портал не разбирает текст новых писем. В структурированном режиме assistant-confirm возвращает 409; requires_attachment=true блокирует подтверждение до привязки одной проверенной копии через portal-only attach-document с заменой карточки. Без флага старый маршрут доступен только для совместимости.
3. **Создание draft неидемпотентно — ЗАКРЫТ (фаза 0).** Server-computed `dedupe_key` (sha256 action_type+database_id+canonical payload), partial unique index над live-статусами (`20261210_0191` + ORM), повтор возвращает существующую карточку с `dedupe_replayed`, reap логически истёкших коллизий при создании.
4. **`status/location` inventory draft tools создают неисполняемые карточки — ЗАКРЫТ ранее.** `_execute_status_change`/`_execute_location_change` присутствуют в dispatch `confirm_action`; подтверждено код-инвентаризацией 2026-12-10.

Фаза 1 (реализована): feature flag `MCP_ACT_DRAFT_ENABLED=false` по умолчанию; только non-communication drafts (office.tasks ×3, helpdesk, itinvent ×9 в curated default; ad.unlock/network.wol — operator opt-in через env); portal-only confirm; никакого MCP `confirm`; минимизированный preview без полного body в wire-ответе; audit через `assistant_mcp_call` + registry `ai_tool_call` + существующий lifecycle-audit карточек; allowlist `MCP_ACT_DRAFT_TOOL_IDS`. Фаза 2 для Desktop/OpenCode начинается только после proof-of-user-gesture design.
