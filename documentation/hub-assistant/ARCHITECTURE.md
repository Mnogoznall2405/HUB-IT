# Архитектура HUB Assistant

## Схема

```
ПК сотрудника (HUB Desktop, .NET 8 WPF)
┌──────────────────────────────────────────────────────────────────────────┐
│ WebView2: HUB-IT web (/ai-agent)                                         │
│   └─ sandboxed iframe (opaque origin): штатный OpenCode GUI + overlay    │
│        │ postMessage bridge (токен на загрузку, закрытая схема)          │
│ C# Desktop host: OpenCodeRelayRequestValidator (политика API GUI)        │
│        │                                                                 │
│ C# Broker (Hub.AgentIsolation):                                          │
│   • API-политика (default deny, mediation/projection ответов)            │
│   • egress-политика ExactUri + InjectedHeaders (грант пользователя)      │
│   • session ownership, лимиты, аудит                                     │
│   • локальный .NET MCP документов (Hub.AgentTools) — вне песочницы       │
│        │ named pipes (protocol v2)                                       │
│ AppContainer + Job Object: bun.exe + OpenCode v2.4.2 (pipe-shim)         │
│   • конфигурация от хоста (агенты, permissions, провайдер hub, MCP hub)  │
│   • нет shell/PTY, нет сети кроме broker egress                          │
└──────────────────────────────────────────────────────────────────────────┘
               │ HTTPS (только через broker egress)
Сервер HUB-IT (FastAPI)
┌──────────────────────────────────────────────────────────────────────────┐
│ /api/v1/assistant/grant         — выдача короткоживущего гранта          │
│ /api/v1/assistant/profile       — минимальный профиль (модели-алиасы,    │
│                                   агенты, лимиты, разрешённые инструменты)│
│ /api/v1/assistant/llm/v1/chat/completions — OpenAI-совместимый gateway   │
│     shared/llm (ключи, маршрутизация по purpose, квоты, ledger)          │
│ /api/v1/assistant/mcp           — MCP (streamable HTTP) поверх           │
│     AiToolRegistry: RBAC на каждом вызове, CHAT/READ/ACT, draft→confirm  │
│ существующие модули: задачи, почта, адресная книга, инвентарь, МФУ,      │
│     Мои файлы (ONLYOFFICE), KB, AD, сеть, 1С, чат                        │
└──────────────────────────────────────────────────────────────────────────┘
```

## Уровни ответственности

- **A. Интерфейс** — штатный GUI OpenCode; скрытие программистских поверхностей через конфигурацию, пустые mediated-каталоги и overlay; скрытие кнопок не считается мерой безопасности.
- **B. Агентное ядро** — штатные agent loop, tool calling, MCP, skills, subagents (глубина/набор агентов по конфигурации), compaction, очередь, отмена.
- **C. Broker** — идентичность (binding пользователя), ownership сессий, API-политика, projection чувствительных ответов (`/api/config`, provider/model/agent без секретов), egress, вставка гранта, лимиты размеров/времени.
- **D. Системная изоляция** — AppContainer (ФС, сеть), Job Object (процессы, RAM, CPU), отсутствие секретов в песочнице, гарантированная остановка и очистка.
- **E. Сервер** — источник истины для прав, моделей, ключей, политики CHAT/READ/ACT, аудита и корпоративных операций. Данные о правах от локального OpenCode не доверяются.

## Потоки

1. **Запуск**: пользователь открывает «HUB Assistant» → host получает профиль и грант с сервера (Bearer пользователя desktop-сессии) → поднимает runtime с конфигурацией из профиля → GUI в iframe.
2. **LLM**: OpenCode → провайдер `hub` (`baseURL` = gateway) → broker egress (точное правило) → вставка `Authorization: Bearer <grant>` → сервер нормализует запрос, выбирает реальную модель по алиасу/purpose, стримит SSE.
3. **Корпоративный инструмент**: OpenCode → MCP `hub` (remote) → broker egress → сервер: проверка гранта → RBAC → режим → `AiToolRegistry.execute_bounded` → для ACT создаётся pending action; подтверждение пользователем через форму/карточку.
4. **Документы**: вложения/файлы в рабочей области песочницы; запись/высокоточная обработка — через локальный .NET MCP broker'а; сохранение в «Мои файлы» — серверный инструмент.
5. **Остановка**: закрытие, смена пользователя, простой → revoke гранта, kill job, удаление профиля AppContainer.

## Браузер и Android

Используют существующий серверный runtime (`ai_chat` / `ai_sandbox`) с теми же контрактами MCP-инструментов и gateway; desktop-специфика ограничена broker'ом.
