# OPENCODE_UPSTREAM_PATCH_REVIEW.md — ревизия upstream-патчей v2.4.2

Дата: 2026-11-30. Полная версия с построчными цитатами — в архиве истории сессии.
Важно: `artifacts/opencode-gui/opencode-upstream` — pristine checkout; патчи применяются
к throwaway-деревьям `run-*` скриптом `build-opencode-gui.ps1` при каждой сборке.

## Сводка вердиктов

| Патч | Вердикт | Причина |
|---|---|---|
| 0001 use-platform-storage-on-web | **KEEP** | opaque-origin storage adaptation; mediation не заменяет. Caveats ниже |
| 0002 tolerate-opaque-origin-storage | **KEEP** | `typeof localStorage` бросает SecurityError в opaque origin |
| 0003 tolerate-opaque-origin-web-locks | **KEEP** | navigator.locks существует, но reject'ится в sandbox |
| 0004 limit-embedded-location-sync | **REMOVE-BY-MEDIATION** | пустые filtered-каталоги дают тот же внешний эффект |
| 0005 use-single-embedded-project | **KEEP** | client-local "used project" state не производится mediation `/api/project` |
| 0006 disable-embedded-integrations | **REMOVE-BY-MEDIATION** | mediated пустой `/api/integration` == эффект патча |
| 0007 start-session-create-during-tab-transition | **REMOVE-OTHER** | circular wait опровергнут; патч лишь расширяет cancellation race |
| 0008 trace-new-session-lifecycle | **REMOVE-OTHER** | диагностика, но скомпилирована в каждый build |
| 0009 trace-tab-promotion | **REMOVE-OTHER** | диагностика, но скомпилирована в каждый build |
| 0010 resolve-embedded-model-without-config | **REMOVE-BY-MEDIATION** | минимальная projection `/api/config` достаточна |
| 0011 user-scoped-client-persistence | **KEEP** | scoped draft IndexedDB и согласованные removals через `platform.storage` для canonical per-user client state |

Итог: оставить **0001, 0002, 0003, 0005**; удалить **0004, 0006, 0007, 0008, 0009, 0010**
после реализации mediation и end-to-end регрессии.

## Mediation-контракты (ключевые implementation specs)

### Каноникализация location
- Data store стартует с `directory: ""`; клиент сериализует `location[directory]=` даже пустым.
- Mediator: пустое или отсутствующее `location[directory]` на exact read-only catalog roots =
  каноническая изолированная директория; непустое несовпадающее — reject. Никогда не forward'ить
  произвольные директории.
- `GET /api/location` должен вернуть bare shape:
  `{directory, project:{id, directory, canonical}}` с канонической директорией.

### Минимальная projection `/api/config` (снимает 0010)
`/api/config` возвращает **bare array** `ConfigEntry[]`, НЕ `{location,data}` envelope.
Достаточно вернуть `[]` — `useConfiguredModel().ready()` станет true, resolution падает
в agent/user/recent/provider fallback. Для управления дефолтной моделью — один whitelist-документ:
`[{"type":"document","info":{"model":{"providerID":P,"model":M,"variant":V?}}}]`.
GUI читает только `entry.info.model` и `entry.info.experimental.todo`. НЕ проксировать raw config —
содержит resolved секреты, MCP command/env, пути.

### Пустые каталоги (снимают 0004 и 0006)
Формат `{location:{directory:X}, data:...}`: vcs `{branch:{}}`, command/integration/mcp/reference/
skill/shell/form — `data:[]`; mcp/resource — `{resources:[],templates:[]}`.
Только exact read-only корни; descendants и мутации остаются denied.

## Критические caveats для KEEP-патчей

1. **0001/0011**: историческая несогласованность `removePersisted()` закрыта patch 0011 —
   removals используют тот же `platform.storage`, что и writes.
2. **hub-storage overlay**: исторический namespace collision закрыт per-namespace memory/scoped factories;
   canonical WebView2 дополнительно изолирует stock `localStorage` по `hubUserKey` до evaluation module chunks.
3. **0007 removal**: dispose-логика — если create завершается до disposal, машина не шлёт
   attempt.abort; патч расширяет окно orphan-empty-session.
4. **0008/0009**: удаление патчей НЕ убирает весь трейсинг — `hub-bridge.ts` независимо зовёт
   `hubTrace`. Нужен compile-time gate и для installer'а в hub-entry, и для bridge calls
   (флаг типа `-IncludeOcTrace`).

## Рекомендуемый порядок работ

1. Mediated exact-root GETs + каноникализация location в broker/host слое.
2. Whitelist `/api/config` projection ПЕРВОЙ — истинный блокер submit.
3. Удалить 0010, проверить resolution модели на pristine composer.
4. Удалить 0007, проверить submit/promotion/rollback в существующем workspace.
5. Удалить 0004/0006 после того как все mediated-каталоги возвращают 200.
6. Удалить 0008/0009 из production, gate'ить весь tracing.
7. ~~Исправить namespace bug в hub-storage и inconsistency removePersisted~~ — выполнено вместе с user-scoped canonical persistence.

## Upgrade-risk ranking

1. 0007 — session lifecycle ordering (высший)
2. 0004 — центральный data cache/event sync
3. 0010 — model-selection readiness gate
4. 0005 — project selection semantics
5. 0008/0009 — текстуальные конфликты в high-churn файлах
6. 0006 — локализован
7. 0001-0003 — поверхностные platform adaptations
