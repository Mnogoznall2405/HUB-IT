# Состояние интеграции (аудит 2026-11-30)

| Компонент | Статус | Факт |
|---|---|---|
| AppContainer + Job Objects | РАБОТАЕТ (opt-in тесты) | `Hub.AgentIsolation`; профиль на сессию, удаление при dispose; лимиты 4 процесса / 1.5 ГиБ / 2 ГиБ / 2 мин CPU (дефект B-01) |
| Pipe broker + shim protocol v2 | РАБОТАЕТ | `opencode-shim` patch 0001, broker frames, process-тесты opt-in (`HUB_RUN_OPENCODE_SHIM_TESTS=1`) |
| Egress | ЧАСТИЧНО | ExactUri + InjectedHeaders реализованы; production-политика пустая; правило только для mock LLM |
| Артефакты/манифесты | РАБОТАЕТ | pin версий и SHA256; GUI-бандл без runtime-валидатора |
| GUI embedding + bridge | РАБОТАЕТ (прототип) | `/ai-agent`, sandbox iframe, токен, лимиты; первый и последующие ответы в одной сессии подтверждены вживую (`e6a270c4`) |
| Relay validator | РАБОТАЕТ, ДУБЛИРОВАН | две почти идентичные политики (B-03) |
| LLM | ЧАСТИЧНО | Assistant Gateway `/api/v1/assistant` (грант + алиасы, `362fb139`); runtime ходит через broker egress с инъекцией гранта (`d9d6033b`); первый ответ подтверждён вживую, второй — B-09 |
| Session ownership | ЧАСТИЧНО | binding по claims от bridge, Revoke — заглушка (B-04) |
| Skills / MCP на desktop | ОТСУТСТВУЕТ | denied политиками; конфиг shim — литерал в патче |
| Документы | В ДРУГОЙ ВЕТКЕ | `feat/oc4-local-document-mcp` (`Hub.AgentTools`), не в интеграционной |
| Упаковка/обновление runtime | ЧАСТИЧНО | MSI/Burn есть; runtime-артефакты собираются вручную |
| Серверный AI | РАБОТАЕТ | `ai_chat`: ~100 инструментов, JEV CHAT/READ/ACT, draft/confirm, RBAC-перепроверка, аудит; `ai_sandbox`: OpenCode в Podman |
| Управление моделями | ЧАСТИЧНО | env + per-bot модель; маршрутизация по purpose (`shared/llm/models.py`); квот на пользователя нет; админ-UI ботов есть |

## Дублирование

- `ai_chat` (боты), `ai_sandbox` (серверный OpenCode), desktop OpenCode — три runtime. Решение: общие контракты — gateway (D-04) и MCP `hub` поверх `AiToolRegistry` (D-07); desktop не дублирует серверные права.
- Две API-политики desktop → объединить (T-04).

## Dev-возможности, недопустимые в production

CDP (`HUB_DESKTOP_WEBVIEW2_CDP_PORT`), `HUB_DESKTOP_ENABLE_OPENCODE_DEV`, mock LLM порт, `HUB_OPENCODE_ARTIFACT_ROOT`, `HUB_TEST_*` overrides, патчи 0008/0009, `hubOcTrace`/`hubTrace`. Бывший `hubTransport=mock` удалён вместе с frontend mock transport; в production он недопустим и больше не существует как поверхность конфигурации (T-15).

