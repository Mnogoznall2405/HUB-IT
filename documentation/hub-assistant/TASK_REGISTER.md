# Реестр задач

Статусы: BACKLOG → READY → IN_PROGRESS → REVIEW → QA → ACCEPTED (BLOCKED / CHANGES_REQUESTED).

| ID | Цель | Направление | Зависимости | Компоненты | Критерии приёмки | Статус | Коммиты / тесты / ревью |
|---|---|---|---|---|---|---|---|
| T-00 | Аудит и план программы | Архитектор | — | documentation/hub-assistant | Документы программы в репозитории | ACCEPTED | этот коммит |
| T-01 | Серверный Assistant Gateway: грант, профиль, OpenAI-совместимый LLM endpoint с алиасами моделей | A6 LLM Gateway | T-00 | backend/assistant_gateway, shared/llm, appdb (таблица грантов, миграция) | pytest: выдача/отзыв/истечение гранта, лимиты, алиасы, SSE-стрим через замоканный клиент, 401/403/413/422; ключи провайдеров не покидают сервер | ACCEPTED | `362fb139`; 13 pytest; ревью лида ok |
| T-02 | Broker: egress-правило gateway с InjectedHeaders, конфигурация runtime от хоста (Init), загрузка профиля/гранта | A2 Desktop | T-01 | Hub.Desktop/OpenCode, opencode-shim patch, Hub.AgentIsolation | Unit + live: OpenCode отвечает реальным потоком через gateway (тестовый провайдер), в песочнице нет токена | CHANGES_REQUESTED | `d9d6033b`; 2540 desktop + 38 frontend + 13 backend тестов; live: первый ответ через gateway ok, второй промпт не доходит (B-09) |
| T-03 | Job Object: wall-clock/CPU-бюджет вместо 2 мин суммарно; idle-shutdown runtime | A2 Desktop | — | OpenCodeBrokerSession, OpenCodeBrokerHost | Тест длинной задачи > 2 мин CPU не убивается; простой N мин → остановка и очистка | IN_PROGRESS | CPU-лимит 2 мин → 2 ч в `d9d6033b`; idle-shutdown открыт |
| T-04 | Mediation: projection `/api/config`, канонизация location, пустые/фильтрованные каталоги; объединить две дублирующие API-политики в одну | A1 Runtime + A2 | T-02 | OpenCodeApiEndpointPolicy, OpenCodeRelayRequestValidator | Тесты политики; GUI грузится без denied-запросов в bootstrap | CHANGES_REQUESTED | `d9d6033b`; 2540 desktop + 38 frontend + 13 backend тестов; live: первый ответ через gateway ok, второй промпт не доходит (B-09) |
| T-05 | Удалить патчи 0004/0006/0007/0008/0009/0010; compile-time gate трассировки; fix namespace в hub-storage | A1 Runtime | T-04 | desktop/opencode-gui | Сборка GUI, lifecycle-тест в живом Desktop | BACKLOG | |
| T-06 | Lifecycle-матрица в живом Desktop: 10 сообщений, отмена, повтор, очередь, переключение, перезагрузка GUI, ошибки модели, смена пользователя | A8 QA | T-02, T-05 | — | Отчёт со скриншотами | BACKLOG | |
| T-07 | MCP gateway `hub` (streamable HTTP) поверх AiToolRegistry: tools/list по правам, tools/call с RBAC, режимы, аудит, лимиты | A4 MCP | T-01 | backend/assistant_gateway/mcp | pytest: фильтрация по правам, deny без гранта, ACT → pending action | ACCEPTED | `362fb139`; 13 pytest; ревью лида ok |
| T-08 | Подтверждение ACT-действий в GUI (форма/карточка) и исполнение через существующий confirm | A4 + A3 | T-07 | action_cards, GUI overlay | Сценарий «подготовь задачу» → подтверждение → создание | BACKLOG | |
| T-09 | Документный MCP: перенос `Hub.AgentTools` (OC4) в интеграционную ветку как локальный MCP broker'а | A5 Документы | T-02 | desktop/Hub.AgentTools | Тесты OC4 зелёные в интеграционной ветке; инструменты видны агенту | CHANGES_REQUESTED | `d9d6033b`; 2540 desktop + 38 frontend + 13 backend тестов; live: первый ответ через gateway ok, второй промпт не доходит (B-09) |
| T-10 | Excel/Word/PDF/PPTX полнофункционально (ClosedXML, Open XML SDK, ShapeCrawler, PdfPig, PDFsharp, Docxodus), вложения и сохранение в «Мои файлы» | A5 | T-09 | Hub.AgentTools, MCP hub | Сценарии 3, 4, 5, 7 | BACKLOG | |
| T-11 | Интерфейс HUB Assistant: брендинг, скрытие провайдеров/терминала/git/worktree/diff/файлового дерева/плагинов/MCP/настроек разработчика, режимы Чат/Агент | A3 UI | T-05 | overlay, конфигурация агентов | Скриншоты светлая/тёмная, 100–200% масштаб | BACKLOG | |
| T-12 | Вложения из «Моих файлов»/почты, предпросмотр ONLYOFFICE, источники и ссылки | A3 + A4 | T-07, T-10 | | | BACKLOG | |
| T-13 | Каталог управляемых Skills и разрешённых подагентов, лимиты | A1 + A4 | T-07, T-09 | профиль ассистента | Skill «Служебная записка» и делегирование подагенту работают в лимитах | BACKLOG | |
| T-14 | Независимый аудит безопасности | A7 Security | E1–E6 | все | Нет блокирующих находок | BACKLOG | |
| T-15 | Диагностическая сборка отдельно; production без CDP/mock/trace; MSI с runtime-артефактами, обновление/откат | A2 | T-05 | Installer, build | Проверка production-сборки | BACKLOG | |
| T-16 | Замеры: холодный старт, TTFT, RAM/CPU, простой, документы | A8 | T-02 | BENCHMARKS.md | Таблица замеров | CHANGES_REQUESTED | `d9d6033b`; 2540 desktop + 38 frontend + 13 backend тестов; live: первый ответ через gateway ok, второй промпт не доходит (B-09) |
| T-17 | Приёмка сценариев 1–9 | A8 + A10 | E3–E7 | | Все сценарии пройдены в Desktop | BACKLOG | |


