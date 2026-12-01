
## Состояние на 2026-11-30 (после pivot)

**Этап A: ПРОЙДЕН по сценарию 1.** Stock OpenCode v2.4.2 + deepseek/deepseek-v4.1-flash через assistant gateway: 10/10 сообщений finish=stop, стриминг, cancel, idempotent retry, ноль дублей (evidence: C:\Project\opencode-artifacts\stage-a\exp3). Коммиты: c4230268 (B-09), 0d7b402e (B-11).

**Архитектура: выбрана V3 минимальная mediation (D-16 ACCEPTED).** Матрица: research/architecture-comparison.md в ветке research/opencode-minimal-integration (worktree HUB-IT-oc-minimal, запушена). Ревизия компонентов: research/component-revision.md (16k -> 7-9.4k LOC).

**T-07 v1 ПРИНЯТ (a1642cea).** Следующее: scenario 3 live (opencode.json с remote MCP hub + grant header) и Excel для сценариев 2/4 (порт OC4 Hub.AgentTools).

**Стоимость экспериментов накопленно:** ~$0.38 (stage-a $0.264 + exp3 $0.115), прозрачно зафиксирована в отчётах.

**Следующие шаги (этап B):** 1) приёмка MCP-адаптера; 2) opencode.json с remote MCP hub + проверка scenario 3 live; 3) Excel: портировать OC4 Hub.AgentTools из worktree HUB-IT-oc4-docmcp как локальный MCP для сценариев 2/4; 4) миграция V3 по плану из architecture-comparison.md (config-генерация на сервере, единый policy/projection слой, удаление патчей 0004/0006/0007/0008/0009/0010).


## Провайдер (уточнение 2026-11-30)
**RouterAI, не OpenCode Go.** Ключ существует и доказан end-to-end в Stage A (deepseek/deepseek-v4.1-flash); OpenCode Go ключ/аккаунт не заведён и не проверен — новых ключей не создаём по директиве. Модель одна: deepseek/deepseek-v4.1-flash, алиас auto. Кэш: холодная сессия ~$0.08-0.11, warm-ходы ~$0.003-0.005 — держать сессии тёплыми, не пересоздавать.

## Агенты в работе (2026-11-30)
- 64944d8a V3-миграция (config от сервера, единый validator, удаление патчей, real-модель через Desktop broker)
- 82363a22 MCP: scenario-3 live + план расширения инструментов
- 4462df98 Документы: OC4 Hub.AgentTools Excel через stock agent loop
- 7805966a GUI v3: инвентарь скрываемых поверхностей + минимальный overlay в research-ветке
