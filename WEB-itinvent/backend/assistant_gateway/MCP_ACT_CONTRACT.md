# MCP ACT contract proposal (не включено)

Статус: контракт для будущей интеграции. В MCP v1 ACT-инструменты не экспонируются и не выполняются. Любой `action` tool, вызванный напрямую по wire-name, получает tool-level ошибку T-08 без побочных эффектов.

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

## Почему сейчас не включаем

OpenCode GUI пока не имеет подтверждённого серверного механизма user gesture для MCP ACT. Подключение draft tools без такого жеста либо бесполезно (draft нельзя подтвердить), либо опасно (если confirmation можно вызвать тем же model-controlled каналом). Поэтому в этой ветке ACT остаётся выключенным.
