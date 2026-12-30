# Карта репозитория HUB-IT

Справочник по подсистемам, точкам входа и командам. Читать нужный раздел по задаче. Обязательные правила и production-согласования находятся в [AGENTS.md](../../AGENTS.md). Пути в кодовых блоках указаны относительно корня репозитория.

> Человекочитаемый обзор для людей: [README.md](../../README.md)  
> **Язык домена (термины):** [CONTEXT.md](../../CONTEXT.md)  
> **PostgreSQL:** [POSTGRES_APP_SCHEMA.md](../../documentation/technical/POSTGRES_APP_SCHEMA.md) · [DDL snapshot](../../documentation/technical/POSTGRES_APP_SCHEMA_DDL.md)  
> Детали web-приложения: [WEB-itinvent/CLAUDE.md](../../WEB-itinvent/CLAUDE.md)  
> Техдолг и рефакторинг: [TECH_DEBT_AUDIT.md](../../TECH_DEBT_AUDIT.md)

---

## О проекте

**HUB-IT** (`Image_scan/`) — монорепозиторий внутренней платформы учёта и обслуживания IT-инфраструктуры.

| Подсистема | Назначение |
|------------|------------|
| **WEB-itinvent** | Web UI + FastAPI: оборудование, сети, hub/tasks, почта, чат, tickets, Scan Center. Chat runtime может работать отдельным процессом `itinvent-chat` (`backend/chat_main.py`, порт **8002**) |
| **desktop** | Windows WPF/WebView2 для портала HUB и существующие нативные экраны; общий backend |
| **bot** | Telegram-бот: поиск, акты, OCR, экспорты, регистрация работ |
| **agent** + **agent.py** | Windows inventory-agent (MSI, Scheduled Task) |
| **scan_agent** | Sidecar: поиск чувствительных документов на ПК |
| **scan_server** | Очередь задач, инциденты, OCR/PDF pipeline |
| **inventory_server** | Ingest/очередь inventory на отдельном порту |
| **data/** | Общие JSON-файлы (web + bot) |
| **shared/llm** | Единый OpenRouter LLM gateway (chat, mail, markdown, act parse, bot OCR) |
| **documentation/** | Пользовательские и технические гайды |
| **scripts/** | PM2, миграции, install/uninstall, утилиты |
| **tests/** | Python-тесты backend, bot, scan, inventory |

**Клиенты в репозитории:** браузерный web (адаптивный UI, PWA/web-push где включено), **Windows Desktop WPF/WebView2** (`desktop/`), **Expo Android** (`mobile-hub/`), Telegram-бот, Windows-агенты. Удалённый `mobile-android/` / Capacitor не восстанавливать.

**Стек:** Python, FastAPI, React 18 + Vite, MUI, .NET 8 WPF + WebView2, PostgreSQL (оборудование, app/chat/scan), SQL Server (`pyodbc`, прежний адаптер), Telegram API, PM2 (Windows-сервер), PowerShell (агенты).

Новый обязательный Redis, Docker или брокер сообщений не добавлять без отдельного архитектурного решения пользователя. Существующие опциональные Redis-контуры не удалять и не считать обязательной инфраструктурой без проверки runtime.

---

## Карта репозитория

```text
Image_scan/
├── shared/
│   └── llm/              # Единый OpenRouter gateway (все LLM-вызовы)
├── WEB-itinvent/
│   ├── backend/          # FastAPI, порт dev ~8001
│   │   ├── main.py       # Точка входа, include_router
│   │   ├── api/v1/       # REST-роутеры
│   │   ├── services/     # Бизнес-логика
│   │   ├── models/       # Pydantic
│   │   └── database/     # Каталоги оборудования и подключения к БД
│   └── frontend/         # React + Vite, порт dev 5173
│       └── src/
│           ├── pages/    # Страницы (Database, ScanCenter, Mail, Chat, …)
│           ├── api/      # HTTP-клиенты (модули по доменам)
│           ├── components/
│           └── contexts/
├── bot/                  # python -m bot.main
│   ├── handlers/         # Telegram-сценарии
│   └── services/         # OCR, PDF, Excel, validation
├── agent/                # MSI, GPO, packaging, docs
├── agent.py              # Inventory-agent runtime (корень)
├── agent-dotnet/         # C#-переписывание агента (фаза 1: инвентарь), см. agent-dotnet/README.md
├── agent_installer.py    # MSI install/uninstall logic
├── scan_agent/           # scan sidecar (agent.py)
├── scan_server/          # python -m scan_server.app (:8011)
├── inventory_server/     # python -m inventory_server
├── integrations/
│   └── 1c/               # Исходники расширений/переходников 1С для HUB-IT
├── desktop/              # Windows WPF/WebView2 и нативные экраны
├── mobile-hub/           # Expo React Native (Android), см. mobile-hub/README.md
├── data/                 # JSON-хранилища (см. data/README.md)
├── documentation/        # user-guides + technical
├── scripts/              # pm2/, миграции, деплой
├── templates/            # DOCX-шаблоны актов
├── tests/                # pytest
└── .env.example          # Шаблон конфигурации (копировать в .env)
```

---

## Как связаны сервисы

```mermaid
flowchart LR
  subgraph clients [Клиенты]
    Web[WEB-itinvent в браузере]
    Desktop[HUB Desktop WebView2]
    Mobile[mobile-hub Expo Android]
    TG[Telegram bot]
    WinAgent[agent.py на ПК]
    ScanAgent[scan_agent]
  end

  subgraph server [Сервер]
    API[WEB-itinvent backend :8001]
    Chat[Chat API :8002 / :8004]
    Inv[inventory_server]
    Scan[scan_server :8011]
    EquipmentPG[(PostgreSQL hubit_inventory)]
    PG[(PostgreSQL app/chat)]
    ScanDB[(PostgreSQL schema scan / SQLite dev fallback)]
    JSON[(data/*.json)]
  end

  Web --> API
  Desktop --> API
  Mobile --> API
  Web -->|chat через IIS в split-режиме| Chat
  TG --> EquipmentPG
  TG --> JSON
  API --> EquipmentPG
  API --> PG
  API --> JSON
  Chat --> PG
  WinAgent --> Inv
  WinAgent --> API
  ScanAgent --> Scan
  Scan --> ScanDB
  Web -->|/api/v1/scan/* через IIS proxy| Scan
```

**Scan Center:** frontend ходит на `/scan/*` (через тот же origin). В production IIS проксирует `/api/v1/scan/*` → `scan_server` (`127.0.0.1:8011`). Подробнее: [documentation/technical/SCAN_ARCHITECTURE.md](../../documentation/technical/SCAN_ARCHITECTURE.md).

**Chat runtime:** в обычном режиме Chat API работает на `8002`; подготовленный scale-вариант использует `8002` и `8004`, PostgreSQL realtime и отдельный IIS WebSocket upstream. Подробности — в [scripts/pm2/README.md](../../scripts/pm2/README.md) и [CHAT_BACKEND_ARCHITECTURE.md](../../documentation/technical/CHAT_BACKEND_ARCHITECTURE.md).

---

## Подсистемы (куда лезть в код)

### WEB-itinvent — backend

| Что | Где |
|-----|-----|
| Точка входа | `WEB-itinvent/backend/main.py` |
| Роутеры | `WEB-itinvent/backend/api/v1/*.py` |
| Auth deps | `WEB-itinvent/backend/api/deps.py` |
| Конфиг | `WEB-itinvent/backend/config.py`, корневой `.env` |
| Каталоги оборудования PostgreSQL | `WEB-itinvent/backend/database/equipment_runtime.py`, `WEB-itinvent/backend/database/equipment_pg_reads.py` |
| Прежний адаптер SQL Server | `WEB-itinvent/backend/database/connection.py` |
| Сервисы | `WEB-itinvent/backend/services/` |

**Префиксы API** (`/api/v1/…`): `auth`, `equipment`, `database`, `json`, `settings`, `networks`, `discovery`, `inventory`, `kb`, `mfu`, `hub`, `departments`, `ad-users`, `mail`, `vcs`, `ai-bots`, `tickets`, `address-book`, `chat` (если включён).


**Оборудование на PostgreSQL.** Режим выбирает `backend/database/equipment_runtime.py`. Чтение и работу с документами обеспечивают `equipment_pg_reads.py` и `equipment_pg_documents.py`, запись — `equipment_pg_writes.py` и `backend/services/equipment_pg_*.py`. Для поиска филиала используйте пару `(db_id, branch_no)`. [Резервирование и проверка](../../scripts/itinvent_pilot/READINESS.md).
**Мониторинг сетевого оборудования:** `/monitoring` → `src/pages/Monitoring.jsx` и `pages/monitoring/`; независимая загрузка и кеш истории — `useMonitoringHistory.js`. Качество ICMP-истории — `MonitoringQuality.jsx`; локальные изменения 22.10 используют отдельный executor ping, распределённое расписание и до 12 ICMP с учётом бюджета соединений. [Проверки и ограничения](NETWORK_MONITORING_RELIABILITY_RESULTS_2026-10-22.md). API `api/v1/monitoring.py` (`/api/v1/monitoring`) → `network_monitor_service.py` → `network_monitor_store.py`, модели `appdb/monitoring_models.py`. Прямой SNMP/ICMP — `network_monitor_probe.py`, расчёты — `network_monitor_calculations.py`. Фоновый цикл внутри backend, выключен по умолчанию; один владелец, отдельные ограниченные очереди и PostgreSQL advisory locks ICMP/SNMP, пробуждение по завершению задания. Подготовка истории использует ограниченный кеш в памяти backend. Связь с существующими `network_devices`, отдельные права `monitoring.read/manage`. Ускорение опубликовано 21.10; [замеры и ограничения](NETWORK_MONITORING_PERFORMANCE_RELEASE_2026-10-21.md). Миграция `20261015_0135`; `20261016_0137` добавляет `network_devices.monitoring_only` для скрытия отдельных карточек из «Сетей» с сохранением мониторинга (применение отдельно от кода). [Запуск и ограничения](NETWORK_MONITORING.md).

**Фото оборудования, проверка и качество данных:** фото каталога хранятся в PostgreSQL `pilot_import.files`; отметки «проверено/отклонено» и автор загрузки — `equipment_photo_check_service.py` (`app.equipment_photo_checks`), очередь проверки — `equipment_photo_review_service.py`, уведомление загрузившему — `equipment_photo_notification_service.py`, панель качества данных — `equipment_quality_service.py`. Серийники с фото через LLM — `equipment_photo_ocr_service.py` (`app.equipment_photo_ocr`, миграция `20261015_0136`, флаг `EQUIPMENT_PHOTO_OCR_ENABLED`, по умолчанию выключен, платный; вердикт считается при чтении по текущему `ITEMS.SERIAL_NO`). Маршруты — `api/v1/equipment.py` (`/photos/*`, `/quality/*`), UI — `pages/database/EquipmentDetailPhotosPanel.jsx`, `EquipmentPhotoReviewDialog.jsx`, `EquipmentQualityDialog.jsx`.

OpenAPI в dev: `http://localhost:8001/docs`

### Chat runtime

| Что | Где |
|-----|-----|
| Entry point | `WEB-itinvent/backend/chat_main.py` |
| Chat domain | `WEB-itinvent/backend/chat/` |
| AI chat domain | `WEB-itinvent/backend/ai_chat/` |
| Инвентарь ассистента, филиалы и подтверждения PostgreSQL | `WEB-itinvent/backend/ai_chat/inventory_scope.py`, `inventory_queries.py`, `inventory_details.py`, `inventory_actions.py` | [Режимы доступа и проверка](../hub-assistant/SHARED_TRANSCRIPT_HYBRID.md#инвентаризация-ассистента-на-postgresql) |
| Поиск инвентаря, доставка актов и напоминания | WEB-itinvent/backend/assistant_gateway/turn_policy.py, services/equipment_pg_tasks.py, services/equipment_pg_acts.py, api/v1/equipment.py, api/v1/hub.py |
| HUB Assistant: веб, Desktop, подтверждения | `WEB-itinvent/frontend/src/pages/AiAgent.jsx`, `WEB-itinvent/frontend/src/pages/chat/ChatActionInbox.jsx`, `WEB-itinvent/backend/assistant_gateway/`, `WEB-itinvent/backend/assistant_gateway/shared_runtime.py` (мультиплексирование каналов одного серверного runtime, worker registry, scope shared-read/shared-drafts/shared-actions), `WEB-itinvent/frontend/src/lib/sharedOpenCodeChannel.js` (websocket-транспорт общего GUI), `desktop/Hub.Assistant.Server/` (доверенный stdio-помощник, 8 каналов на пользователя), `desktop/Hub.Desktop/OpenCode/`, `desktop/Hub.Desktop/OpenCode/SharedOpenCodeBroker.cs`, `tests/test_assistant_shared_runtime.py`, `WEB-itinvent/frontend/src/components/aiAgent/SharedDocuments.jsx` + `WEB-itinvent/frontend/src/lib/opencodeDocumentCandidates.js` (host-only hub-export общего диалога), [границы клиентов](../hub-assistant/UNIFIED_ASSISTANT.md) |
| Выбор исполнителя в OpenCode и поиск задач по проекту | `WEB-itinvent/backend/assistant_gateway/corporate_instructions.py`, `WEB-itinvent/backend/ai_chat/tools/office.py` |
| Проверка страниц синтетических шаблонов Word и Excel | `scripts/benchmark/assistant_visual_check.py` |
| Сверка заполненных шаблонов Excel и Word | `desktop/Hub.AgentTools/Documents/DocumentToolService.XlsxTemplates.cs`, `DocumentToolService.XlsxVerification.cs`, `DocumentToolService.XlsxCalculation.cs`, `DocumentToolService.Office.cs`, `DocumentToolService.Contract.cs`, `DocumentToolService.WordTemplateVerification.cs` |
| Повторное чтение и сверка создаваемых Word и Excel | `desktop/Hub.AgentTools/Documents/DocumentToolService.cs`, `DocumentToolService.ReadReuse.cs`, `DocumentToolService.CreatedContent.cs`, `DocumentToolInputs.cs` |
| Планирование, параллельные проверки и короткие ответы | `WEB-itinvent/backend/assistant_gateway/corporate_instructions.py`, `turn_policy.py`, `router.py`, `desktop/Hub.Desktop/OpenCode/OpenCodeAssistantRuntime.cs` |
| Состояние и остановка поручений | `WEB-itinvent/backend/assistant_gateway/work_control.py`, `WEB-itinvent/frontend/src/api/assistantWork.js`, `WEB-itinvent/frontend/src/components/aiAgent/ServerWork.jsx`, [маршрутизация и ограничения](../hub-assistant/SHARED_TRANSCRIPT_HYBRID.md#прогресс-и-остановка) |
| Серверные поручения и файлы OpenCode | `WEB-itinvent/backend/assistant_gateway/server_work.py`, `handoff_store.py`, `work_channel.py`, `work_files.py`, запуск из `WEB-itinvent/backend/main.py`. Параметры и ограничения в [описании общей истории](../hub-assistant/SHARED_TRANSCRIPT_HYBRID.md#автономное-продолжение-на-сервере). |
| Общая история ассистента (гибрид) | `WEB-itinvent/backend/assistant_gateway/work_state.py` (проверка продолжения после подтверждения), `WEB-itinvent/backend/alembic/versions/20261229_0194_assistant_work.py`, `WEB-itinvent/frontend/src/lib/opencodeWorkState.js` (сводка шагов и файлов), `WEB-itinvent/backend/assistant_gateway/background_turn.py` (наблюдение за ответом при обрыве WebSocket), `WEB-itinvent/backend/assistant_gateway/history.py`, `WEB-itinvent/backend/alembic/versions/20261224_0192_assistant_turns.py`, `WEB-itinvent/frontend/src/api/assistantHistory.js`, `WEB-itinvent/frontend/src/lib/opencodeHistory.js` (координатор общего транскрипта), `WEB-itinvent/frontend/src/lib/opencodeFrameBridge.js` (опция `historyApi`), [SHARED_TRANSCRIPT_HYBRID.md](../hub-assistant/SHARED_TRANSCRIPT_HYBRID.md) |
| Перенос локальной истории в общий чат | `WEB-itinvent/frontend/src/components/aiAgent/DesktopHistoryDialog.jsx`, `WEB-itinvent/frontend/src/lib/opencodeFrameBridge.js` (режим `localHistoryOnly`), `WEB-itinvent/frontend/src/api/assistantDocumentTransfer.js` (`prepareLocalHistoryFile`), `WEB-itinvent/frontend/src/pages/chat/ChatPageContent.jsx` |
| Ответ и пересылка письма из Desktop | `WEB-itinvent/frontend/src/components/aiAgent/DesktopMailSource.jsx`, `WEB-itinvent/backend/api/v1/chat/ai.py`, `WEB-itinvent/backend/ai_chat/act_surface.py`, `tests/test_desktop_source_mail.py` |
| Заполнение корпоративного бланка в серверной беседе | `WEB-itinvent/backend/ai_chat/template_fill.py`, `WEB-itinvent/backend/ai_chat/template_docx.py`, `WEB-itinvent/backend/ai_chat/service.py`, `tests/test_ai_template_fill_chat.py` |
| Бланки из базы знаний в Desktop OpenCode | `WEB-itinvent/backend/ai_chat/desktop_templates.py`, `WEB-itinvent/backend/api/v1/chat/ai.py`, `WEB-itinvent/frontend/src/components/aiAgent/DesktopTemplateSource.jsx`, `WEB-itinvent/frontend/src/lib/opencodeTemplatePrompt.js`, `tests/test_desktop_templates.py`, `scripts/benchmark/harness/template_handoff.py` |
| Напоминания Desktop: проверка ZIP и перезапуска OpenCode | `scripts/benchmark/harness/reminder_restart.py`, `desktop/opencode-shim/acceptance/README.md`, `desktop/Hub.Desktop.Tests/OpenCodePipeBrokerProcessTests.cs` |
| Ожидающие действия по всем ИИ-беседам | `WEB-itinvent/backend/ai_chat/action_inbox.py`, `WEB-itinvent/backend/api/v1/chat/ai.py`, `WEB-itinvent/frontend/src/pages/chat/ChatPendingActionsEntry.jsx` |
| Single-node port | `8002` |
| Scale ports | `8002` и `8004`, только при подготовленном IIS WebSocket upstream |
| PM2 | `scripts/pm2/ecosystem.backend.config.js`, `scripts/pm2/ecosystem.chat.scale.config.js` |

### WEB-itinvent — frontend

| Что | Где |
|-----|-----|
| Роутинг | `WEB-itinvent/frontend/src/App.jsx` |
| Страницы | `WEB-itinvent/frontend/src/pages/` |
| API-модули | `WEB-itinvent/frontend/src/api/` (домены разбиты: `scanOverview.js`, `hubTasks.js`, `mail*.js`, …) |
| Совместимость | `client.js` — re-export/legacy; новый код — отдельные файлы в `api/` |
| Auth | `contexts/AuthContext.jsx` |
| Тема | `theme/index.js` |
| Платформа (только web) | `lib/platform.js` — `IS_CAPACITOR_*` / `isNativeShellRuntime()` всегда `false` |
| WebAuthn / passkey | `lib/useWebAuthnAvailability.js` — без native WebView-обёртки |

Ключевые маршруты: `/dashboard`, `/tasks`, `/tickets`, `/chat`, `/database`, `/networks`, `/scan-center`, `/mail`, `/computers`, `/settings`, …

**Удалённый клиент:** `mobile-android/` и Capacitor pipeline не восстанавливать. Native Android, Gradle и APK относятся к действующему `mobile-hub/`. Для мобильного браузера проверять общий web frontend (responsive web + PWA).

### Telegram-бот

| Что | Где |
|-----|-----|
| Entry | `bot/main.py` |
| Handlers | `bot/handlers/` (`search`, `transfer`, `work`, `export`, …) |
| Конфиг | `bot/config.py` |
| SQL | `bot/database_manager.py`, `bot/universal_database.py` |
| JSON store | `bot/local_json_store.py` → `data/` |

### HUB Desktop

| Что | Где |
|-----|-----|
| Solution | `desktop/Hub.Desktop.sln` |
| WPF shell | `desktop/Hub.Desktop/` |
| Tray / autostart / single instance | `desktop/Hub.Desktop/Autostart/`, `desktop/Hub.Desktop/Lifecycle/`, `MainWindow.xaml.cs` |
| MSI / Setup bundle | `desktop/Hub.Desktop.Installer/`, `desktop/Hub.Desktop.Setup/`, `scripts/desktop/build-installer.ps1` |
| Фирменные Windows-иконки | `desktop/Hub.Desktop/Assets/`, источник `WEB-itinvent/frontend/scripts/icon-source.png` |
| React/C# bridge | `desktop/Hub.Desktop/Interop/`, `WEB-itinvent/frontend/src/lib/desktopBridge.js`, `WEB-itinvent/frontend/src/lib/platform.js` |
| Origin/navigation policy | `desktop/Hub.Desktop/Security/NavigationPolicy.cs` |
| Тесты | `desktop/Hub.Desktop.Tests/` |
| Запуск и ограничения | `desktop/README.md` |

Desktop использует WebView2 для web-портала и содержит нативные экраны по [ADR-0010](../../docs/adr/0010-desktop-native-screens.md). Серверная авторизация и бизнес-логика остаются в общем backend. Политику навигации и ограничения на развитие нативного чата см. в [AGENTS.md](../../AGENTS.md). Общий чат ассистента: `/ai-agent` → `pages/AiAgent.jsx` → `chat/ChatPageContent.jsx`; версии и карточки: `backend/ai_chat/document_history.py` и `action_cards.py`. Изолированные инструменты Desktop: `/ai-agent?mode=local`.

### Windows-агенты

| Компонент | Entry | Runtime на ПК |
|-----------|-------|----------------|
| Inventory | `agent.py` | `C:\ProgramData\HUB-IT\Agent\` |
| Scan sidecar | `scan_agent/agent.py` | `C:\ProgramData\HUB-IT\ScanAgent\` |
| MSI / GPO | `agent/`, `agent_installer.py` | см. `agent/README.md`, `agent/docs/` |

Состав агента с исходной версии 1.4.26 — Inventory + Scan: поиск документов,
самообновление и установка ПО сохранены. DLP-наблюдение (USB/сеть, браузерная
история/активность, скриншоты, Telegram/MAX Probe) исключено из обоих runtime
(`agent.py`, `agent/src/itinvent_agent/agent.py`) и MSI (`agent/setup.py`).
Установщик снимает прежние задачи-пробы, не удаляя накопленные данные.
Серверные DLP API/хранилища остаются отдельным контуром; наличие их исходников
не означает включение в агент. Состояние сборки/выкладки проверять отдельно.

### scan_server

| Что | Где |
|-----|-----|
| API | `scan_server/app.py` |
| Worker | `scan_server/worker.py`, `worker_main.py` |
| БД | PostgreSQL schema `scan` (`SCAN_DATABASE_URL`) или SQLite `data/scan_server/scan_server.db` |
| OCR/PDF | `scan_server/ocr.py`, `pdf_spool.py` |

### inventory_server

| Что | Где |
|-----|-----|
| API | `inventory_server/app.py` |
| Worker | `inventory_server/worker.py` |

---

## Хранилища данных

| Хранилище | Назначение | Путь / переменные |
|-----------|------------|-------------------|
| **PostgreSQL `hubit_inventory`** | С 29.12.2026 рабочий источник всех четырёх каталогов ITINVENT, включая филиалы, карточки и файлы | `HUBIT_EQUIPMENT_BACKEND=postgresql`, `HUBIT_EQUIPMENT_DATABASE_URL` в защищённом профиле |
| **SQL Server** | Прежний источник ITINVENT. Изменения в нём не поступают в HUB-IT | `SQL_SERVER_*`, `DB_{ID}_*` |
| **PostgreSQL** | App-owned runtime (production) | `APP_DATABASE_URL`, `CHAT_DATABASE_URL` |
| **JSON** | Перемещения, работы, кэши | `data/*.json` — [data/README.md](../../data/README.md) |
| **PostgreSQL `scan`** | Scan Center runtime | `SCAN_DATABASE_URL` (fallback SQLite `data/scan_server/scan_server.db`) |

Рабочие `APP_DATABASE_URL`, `CHAT_DATABASE_URL` и `SCAN_DATABASE_URL` с 08.09.2026
используют общую БД `hubit_chat` на `TMN-SRV-DB-06` (`10.103.0.10:5432`, TLS).
[Размещение, проверка переноса и откат](POSTGRES_DB06_MIGRATION.md).

**Важно:** `data/*.json` общие для **bot** и **web**. При записи учитывать гонки (атомарная запись, блокировки — смотреть существующие паттерны в `bot/local_json_store.py` и backend JSON API).

В production (`APP_ENV=production`) JSON runtime **не** должен silently откатываться на SQLite — нужен PostgreSQL и миграция (`scripts/migrate_json_store_sqlite_to_postgres.py`).

---

## Конфигурация

- Шаблон: [`.env.example`](../../.env.example) → скопировать в `.env` (в git не коммитить).
- Секреты: Telegram, OpenRouter, SQL, API keys агентов/scan, JWT, SMTP.
- Web backend может читать доп. настройки через `services/env_settings_service.py` и admin settings API.

**Не делать:** коммитить `.env`, реальные токены, `LLM_PROJECT_CONTEXT.md` (в `.gitignore` — только локально при необходимости).

---

## Запуск (разработка, Windows)

Из корня репозитория, после `python -m venv .venv` и `pip install -r requirements.txt -c constraints.txt`:

```powershell
# Web backend
cd WEB-itinvent\backend
python -m uvicorn main:app --reload --port 8001

# Web frontend (Node 18+)
cd WEB-itinvent\frontend
npm install
npm run dev

# Telegram bot
cd C:\Project\Image_scan
python -m bot.main

# Scan server
python -m scan_server.app

# Inventory server
python -m inventory_server

# Inventory agent (один прогон)
python agent.py --once

# Windows Desktop (WPF/WebView2)
dotnet run --project desktop\Hub.Desktop\Hub.Desktop.csproj

# Windows Desktop Setup.exe + MSI
powershell -ExecutionPolicy Bypass -File scripts\desktop\build-installer.ps1 -NoRestore

# Mobile (Expo, Android)
cd mobile-hub
npm install
npx expo start
```

**Production / сервер:** PM2 — [scripts/pm2/README.md](../../scripts/pm2/README.md). Основные контуры: `itinvent-backend` (`8001`), `itinvent-chat` (`8002`, optional scale `8004`), `itinvent-inventory`, `itinvent-scan` + worker, `itinvent-bot`; фоновые workers перечислены в PM2 runbook. Frontend на IIS, не под PM2.

Команды ниже являются справочными для разработки. Наличие команды перезапуска или deployment-скрипта не является разрешением выполнять её на production.

Для перезапуска backend использовать штатный скрипт:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\pm2\restart-backend.ps1
# отдельный Chat API (порт 8002), если включён HUBIT_RUNTIME_ROLE split:
powershell -ExecutionPolicy Bypass -File scripts\pm2\restart-chat.ps1
```

Если `pm2.cmd` падает с ошибкой `node is not recognized`, запускать тот же скрипт с проектным Node в PATH:

```powershell
$env:PATH='C:\Project\Image_scan\tools\node-v24.14.0-win-x64-full;' + $env:PATH
powershell -ExecutionPolicy Bypass -File scripts\pm2\restart-backend.ps1
```

Не заменять его прямым `pm2 restart itinvent-backend`: скрипт чистит orphan `start_server.py`, освобождает порт `8001`, стартует из ecosystem-конфига и перезапускает связанные scan-процессы. Для полного контура использовать `scripts\pm2\restart-all.ps1`, для проверки — `scripts\pm2\health-check.ps1`.

---

## Тесты

Команды и устройство тестов — [TESTING.md](TESTING.md). Запускать узкие наборы по изменению; `npm run build` пишет в `dist/`, который раздаёт production IIS, поэтому проверочная сборка — только `npx vite build --outDir <вне dist>`.

Именование: `tests/test_<area>_<feature>.py`. Перед крупным рефакторингом API client — см. `WEB-itinvent/frontend/src/api/client.test.js`.

---


## Куда смотреть по типу задачи

| Задача | Первые файлы |
|--------|----------------|
| Страница / UI web | `WEB-itinvent/frontend/src/pages/`, `WEB-itinvent/frontend/src/App.jsx` |
| REST endpoint | `WEB-itinvent/backend/api/v1/`, затем `WEB-itinvent/backend/services/` |
| Права / JWT | `WEB-itinvent/backend/api/deps.py`, `WEB-itinvent/backend/services/authorization_service.py` |
| Оборудование, акты | `WEB-itinvent/backend/api/v1/equipment.py`, `WEB-itinvent/backend/api/v1/json_operations.py`, `data/equipment_transfers.json` |
| Hub / задачи | `WEB-itinvent/backend/api/v1/hub.py`, `WEB-itinvent/backend/services/hub_service.py`, `WEB-itinvent/frontend/src/api/hub*.js` |
| Почта | `WEB-itinvent/backend/api/v1/mail.py`, `WEB-itinvent/backend/services/mail_*.py` |
| Отчёты ассистента (fleet/cleaning/support) | `WEB-itinvent/backend/ai_chat/fleet_audit.py`, `WEB-itinvent/backend/ai_chat/report_bundle.py` (замороженные вложения писем), `GET /api/v1/assistant/reports/{name}` (пересчёт), `GET /api/v1/assistant/reports/mail/{action_id}/{filename}` (точные байты карточки) |
| Чат / AI | `WEB-itinvent/backend/chat_main.py`, `shared/llm/`, `WEB-itinvent/backend/chat/`, `WEB-itinvent/backend/ai_chat/`, `WEB-itinvent/frontend/src/api/chat*.js`, [CHAT_BACKEND_ARCHITECTURE.md](CHAT_BACKEND_ARCHITECTURE.md) |
| Inventory ingest | `agent.py`, `agent/`, `inventory_server/` |
| Хранилища | [POSTGRES_APP_SCHEMA.md](POSTGRES_APP_SCHEMA.md), [data/README.md](../../data/README.md) |
| ONLYOFFICE / оформление HUB-IT | [ONLYOFFICE_CO_EDITING.md](ONLYOFFICE_CO_EDITING.md), `WEB-itinvent/backend/services/onlyoffice_service.py`, `WEB-itinvent/frontend/src/components/myFiles/MyFilesOfficeEditorDialog.jsx`, [scripts/onlyoffice/README.md](../../scripts/onlyoffice/README.md), [восстановление редактора](ONLYOFFICE_EDITOR_RECOVERY.md) (`components/myFiles/useMyFilesEditorSession.js`, frontend; опубликовано 2026-11-03, реальная совместная сессия остаётся отдельной проверкой). ВМ `TMN-SRV-AI-01`, существующий Podman Quadlet `onlyoffice.service`; hook оформления подключён через `/etc/systemd/system/onlyoffice.service.d/50-hubit-branding.conf` |
| ONLYOFFICE / имя и доступ из редактора | [ONLYOFFICE_EDITOR_ACTIONS.md](ONLYOFFICE_EDITOR_ACTIONS.md), `components/myFiles/MyFilesEditorActions.jsx`, `POST /my-files/{id}/office/rename`, серверные возможности в `office/config`; существующий диалог доступа HUB, подписанная команда `meta`. Опубликовано 2026-11-04; реальный совместный сеанс остаётся отдельной приёмкой |
| Все файлы пользователей / выдача доступа | [MY_FILES_ADMIN_ACCESS.md](MY_FILES_ADMIN_ACCESS.md), `services/my_files_admin_service.py`, `GET /my-files/admin/files`, `pages/account/admin/MyFilesAdminBrowser.jsx`; личный владелец либо автор файла общей папки и администратор. Код в production на 2026-11-05; авторизованный пользовательский проход остаётся отдельной проверкой |
| ONLYOFFICE / история правок и авторы | [ONLYOFFICE_DOCUMENT_HISTORY.md](ONLYOFFICE_DOCUMENT_HISTORY.md), `services/my_files_history_service.py`, `GET /my-files/{id}/office/history`, `components/myFiles/MyFilesOfficeHistoryView.jsx`, миграция `20261105_0161`. Архивы `changesurl` и метаданные callback. Базовая история опубликована 2026-11-05 в 11:26; просмотр в той же области без второй шапки и плашек активирован отдельным обновлением backend в 18:11. Рабочий iframe сохраняется; реальная подсветка в авторизованной таблице остаётся отдельной приёмкой |
| Удержание версий общих папок / закрепление | [ONLYOFFICE_DOCUMENT_HISTORY.md](ONLYOFFICE_DOCUMENT_HISTORY.md), `services/my_files_retention.py`, `services/my_files_collab_service.py` (очистка/закрепление/восстановление), `PUT /my-files/{id}/office/versions/{versionId}/pin`, `components/myFiles/MyFilesVersionHistory.jsx`; настройки в `json_documents`, схема не меняется. Локальная разработка, не активировано |
| Проверка целостности хранилища | [ONLYOFFICE_DOCUMENT_HISTORY.md](ONLYOFFICE_DOCUMENT_HISTORY.md), `services/my_files_integrity.py`, `services/my_files_integrity_monitor.py`, `GET /my-files/admin/integrity`, `pages/account/admin/MyFilesIntegrityPanel.jsx`; только чтение, worker-флаг выключен по умолчанию. Локальная разработка, не активировано |
| IIS / reverse proxy | [IIS_DEPLOYMENT_WEB.md](IIS_DEPLOYMENT_WEB.md), `WEB-itinvent/frontend/public/web.config` |
| Вкладки документов Desktop / первое открытие | [ONLYOFFICE_DOCUMENT_WORKSPACE.md](ONLYOFFICE_DOCUMENT_WORKSPACE.md), `pages/MyFilesEditor.jsx`, `components/myFiles/MyFilesEditorWorkspace.jsx`, `desktop/Hub.Desktop/Views/SecondaryHubWindow.xaml.cs`; отдельные живые iframe, явная история, проверка неотправленных правок и локальные замеры загрузки. Frontend активен, Desktop 0.1.50 опубликован 2026-11-06; реальная совместная сессия и установленный Desktop остаются отдельной приёмкой |
| Нативный Chat / жесты / папки | `mobile-hub/src/screens/chat/`, `mobile-hub/src/components/chat/`, [MOBILE_HUB_NATIVE_CHAT_GAP_ROADMAP.md](../../documentation/technical/MOBILE_HUB_NATIVE_CHAT_GAP_ROADMAP.md) |
| Mobile OpenCode | `mobile-hub/src/screens/ai/MobileOpenCodeScreen.tsx`, `mobile-hub/src/api/mobileOpenCode.ts`, web-маршрут `/mobile/opencode` в `WEB-itinvent/frontend/src/App.jsx`; единственное mobile-исключение из native-only навигации, без общего portal fallback |
| Объекты ИТ (айтишник объекта, доступ по разделам) | `WEB-itinvent/backend/api/v1/it_objects.py`, `WEB-itinvent/backend/services/it_objects_service.py`, `WEB-itinvent/frontend/src/pages/ItObjects.jsx`, `ItObjectDetail.jsx`, `tests/test_it_objects.py`; объекты читаются из БД `OBJ-ITINVENT` (env `IT_OBJECTS_DB_ID`), таблицы `app.it_*` — миграция `20261027_0149`. Пароли объекта: связь запись↔объект в `app.it_object_password_links` (миграция `20261027_0150`, без неё хранилище работает, привязка отвечает 503), правила видимости в `password_vault_service.py` (`_access_context`, `_visibility_clause`, `_authorize_entry`), `tests/test_it_object_passwords.py`. Компьютеры объекта: `GET /api/v1/it-objects/{ref}/computers` читает хосты Inventory с привязкой `database_id`+`branch_no` объекта через `inventory.list_object_computers` (новых таблиц нет), доступ — раздел `computers`. Инвентарь объекта: `GET /api/v1/it-objects/{ref}/inventory` читает `ITEMS` филиала по `BRANCH_NO` (`equipment_db.get_equipment_by_branch_no`, запрос `QUERY_GET_EQUIPMENT_BY_BRANCH_NO`), доступ — раздел `inventory`. Журнал паролей объекта: `GET /api/v1/it-objects/{ref}/passwords/audit` (только `manage` раздела «Пароли»; в общий аудит админа эти записи не попадают) |
| Scan Center | `WEB-itinvent/frontend/src/pages/ScanCenter.jsx`, `WEB-itinvent/frontend/src/api/scan*.js`, `scan_server/`, `documentation/technical/SCAN_ARCHITECTURE.md` |
| Строительство, площадки и проекты 1С 3.0 | `WEB-itinvent/backend/api/v1/construction.py`, `services/construction_bsbf.py`, `frontend/src/pages/ConstructionObjects.jsx`, [источник и правила](ONE_C_INTEGRATION.md#площадки-строительства) |
| 1С / склад | `integrations/1c/`, `documentation/technical/ONE_C_INTEGRATION.md`, `documentation/technical/DOCFLOW_1C_INTEGRATION.md` |
| Отсутствия Документооборота | `backend/services/docflow_absence_reader.py`, `docflow_absence_service.py` (в `WEB-itinvent/`), `GET /api/v1/docflow/absences`; UI — `frontend/src/components/docflow/DocflowAbsencesPanel.jsx`. Персональный read-only COM bridge, флаг `DOCFLOW_ABSENCES_ENABLED=0` по умолчанию; задания остаются на DMService |
| Telegram сценарий | `bot/handlers/<name>.py` |
| Агент на ПК | `agent.py`, `scan_agent/agent.py`, `agent/docs/` |
| JSON-данные | `data/`, `data/README.md` |
| Mobile / responsive web | `mobile-hub/`, `WEB-itinvent/frontend/src/`, `documentation/technical/MOBILE_HUB_CHECKLIST.md` |
| Android / проверка подключения без USB | `mobile-hub/connection-diagnostics/`, `scripts/mobile/build-connection-diagnostics.ps1`; отдельный APK, системные DNS/TCP/TLS/HTTP без авторизации и без изменений IIS |
| Android / ERR_NETWORK после замены HTTPS-сертификата IIS | [MOBILE_TLS_COMPATIBILITY.md](MOBILE_TLS_COMPATIBILITY.md), `scripts/iis/check-mobile-tls.py`; проверка реальной цепочки старым и современным trust-профилем |
| Деплой / PM2 | `scripts/pm2/` |
| Метрики и performance | `documentation/technical/REQUEST_METRICS.md`, `documentation/technical/CHAT_PERF_OBSERVABILITY.md`, `documentation/technical/HUB_CHAT_LOAD_TEST.md`, `documentation/technical/HUB_ASSISTANT_MCP_LOAD_TEST.md` |
| Безопасность auth | `documentation/technical/AUTH_SECURITY_STACK.md` |
| Пользовательская инструкция | `documentation/user-guides/` |
| Windows Desktop shell | `desktop/Hub.Desktop/`, `desktop/Hub.Desktop.Tests/`, `desktop/README.md` |
| Web на телефоне (UI, не APK) | `WEB-itinvent/frontend/src/pages/`, `WEB-itinvent/frontend/src/lib/platform.js`, Login/Settings responsive layout |
| Passkey / WebAuthn в браузере | `WEB-itinvent/frontend/src/lib/useWebAuthnAvailability.js`, `documentation/technical/AUTH_SECURITY_STACK.md` |

**Устарело (удалено из репо):** `mobile-android/` и Capacitor pipeline. Действующие Android/Gradle/APK-сборка и документация относятся к `mobile-hub/`.

---

## Связанная документация

| Документ | Содержание |
|----------|------------|
| [README.md](../../README.md) | Обзор, быстрый старт, логи |
| [WEB-itinvent/CLAUDE.md](../../WEB-itinvent/CLAUDE.md) | Web: архитектура, data JSON, design system |
| [WEB-itinvent/README.md](../../WEB-itinvent/README.md) | Кратко про web |
| [desktop/README.md](../../desktop/README.md) | Windows Desktop shell: scope, сборка, безопасность и локальные данные |
| [documentation/README.md](../../documentation/README.md) | Оглавление документации |
| [documentation/technical/README.md](../../documentation/technical/README.md) | Индекс технической документации |
| [documentation/technical/SCAN_ARCHITECTURE.md](../../documentation/technical/SCAN_ARCHITECTURE.md) | Scan pipeline |
| [documentation/technical/SCAN_POSTGRES_MIGRATION.md](../../documentation/technical/SCAN_POSTGRES_MIGRATION.md) | Scan PostgreSQL cutover и rollback |
| [documentation/technical/AUTH_SECURITY_STACK.md](../../documentation/technical/AUTH_SECURITY_STACK.md) | Auth / 2FA / passkeys |
| [documentation/technical/CHAT_BACKEND_ARCHITECTURE.md](../../documentation/technical/CHAT_BACKEND_ARCHITECTURE.md) | Chat backend и realtime |
| [documentation/technical/MOBILE_HUB_NATIVE_CHAT_GAP_ROADMAP.md](../../documentation/technical/MOBILE_HUB_NATIVE_CHAT_GAP_ROADMAP.md) | Native Chat: разрыв с web, жесты, папки, viewer |
| [documentation/technical/CHAT_PERF_OBSERVABILITY.md](../../documentation/technical/CHAT_PERF_OBSERVABILITY.md) | Chat метрики и performance |
| [documentation/technical/IIS_DEPLOYMENT_WEB.md](../../documentation/technical/IIS_DEPLOYMENT_WEB.md) | IIS reverse proxy и frontend deployment |
| [documentation/technical/MOBILE_HUB_CHECKLIST.md](../../documentation/technical/MOBILE_HUB_CHECKLIST.md) | Mobile-hub checklist |
| [documentation/technical/ONE_C_INTEGRATION.md](../../documentation/technical/ONE_C_INTEGRATION.md) | 1С integration |
| [agent/README.md](../../agent/README.md) | MSI, install, troubleshooting |
| [bot/README.md](../../bot/README.md) | Telegram-бот |
| [scan_server/README.md](../../scan_server/README.md) | Scan API |
| [data/README.md](../../data/README.md) | Схемы JSON-файлов |
| [TECH_DEBT_AUDIT.md](../../TECH_DEBT_AUDIT.md) | Backlog рефакторинга |
| [docs/adr/0001-remove-unfound-equipment.md](../../docs/adr/0001-remove-unfound-equipment.md) | Снятие контура unfound |
