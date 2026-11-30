
## Состояние на 2026-11-30 (после pivot)

**Этап A: ПРОЙДЕН по сценарию 1.** Stock OpenCode v2.4.2 + deepseek/deepseek-v4.1-flash через assistant gateway: 10/10 сообщений finish=stop, стриминг, cancel, idempotent retry, ноль дублей (evidence: C:\Project\opencode-artifacts\stage-a\exp3). Коммиты: c4230268 (B-09), 0d7b402e (B-11).

**Архитектура: выбрана V3 минимальная mediation (D-16 ACCEPTED).** Матрица: research/architecture-comparison.md в ветке research/opencode-minimal-integration (worktree HUB-IT-oc-minimal, запушена). Ревизия компонентов: research/component-revision.md (16k -> 7-9.4k LOC).

**В работе:** агент 74714b6b — thin MCP-адаптер над AiToolRegistry (assistant_gateway/mcp.py, новые файлы, БЕЗ коммита — изменения в working tree: main.py +2 строки include, новые untracked файлы). При перезапуске сессии: проверить git status, дождаться/принять работу агента, ревью + commit.

**Стоимость экспериментов накопленно:** ~$0.38 (stage-a $0.264 + exp3 $0.115), прозрачно зафиксирована в отчётах.

**Следующие шаги (этап B):** 1) приёмка MCP-адаптера; 2) opencode.json с remote MCP hub + проверка scenario 3 live; 3) Excel: портировать OC4 Hub.AgentTools из worktree HUB-IT-oc4-docmcp как локальный MCP для сценариев 2/4; 4) миграция V3 по плану из architecture-comparison.md (config-генерация на сервере, единый policy/projection слой, удаление патчей 0004/0006/0007/0008/0009/0010).
