# Архитектурные решения

| ID | Решение | Обоснование | Статус |
|---|---|---|---|
| D-01 | Агентное ядро — штатный OpenCode v2.4.2 (pin `fc31a485`) в AppContainer на ПК сотрудника; свой агентный движок не создаём | Agent loop, tool calling, MCP, skills, subagents, compaction уже есть | ACCEPTED |
| D-02 | GUI — штатный SolidJS GUI OpenCode в sandboxed iframe; OpenWork целиком не внедряем, заимствуем MIT-паттерны точечно | OpenWork серверо-центричен, не bare-engine GUI; см. исследование OpenWork | ACCEPTED |
| D-03 | Безопасность — mediation вместо слепого denial: ограничиваем ресурсы и действия, не внутреннюю логику GUI | Denial `/view`,`/form`,`/permission`,`/experimental/job` давал вечное busy (исправлено `e6a270c4`) | ACCEPTED |
| D-04 | LLM — расширяем существующий серверный OpenAI-совместимый gateway (`shared/llm/openai_gateway.py`, паттерн грантов `ai_sandbox/gateway.py`) до Desktop Assistant Gateway с пользовательским грантом; новый gateway не пишем | Ключи провайдеров остаются на сервере; маршрутизация `shared/llm/models.py` переиспользуется | ACCEPTED |
| D-05 | Авторизация к gateway и MCP вставляется broker'ом через `OpenCodeEgressRule.InjectedHeaders` вне песочницы | shim вырезает `authorization` изнутри; runtime физически не видит токен | ACCEPTED |
| D-06 | Модели для клиента — алиасы (`hub/auto`, `hub/fast`, `hub/reasoning`, `hub/vision`), реальная модель выбирается сервером | Сотрудник не настраивает модели; админ управляет на сервере | ACCEPTED |
| D-07 | Корпоративные инструменты — ОДИН удалённый MCP-сервер `hub` на backend поверх `AiToolRegistry` (~100 инструментов); права проверяются сервером на каждом вызове; ACT → существующий draft/confirm конвейер | Переиспользуем ACL, аудит, draft policy, JEV-группы; не плодим MCP-серверы | ACCEPTED |
| D-08 | Конфигурация OpenCode формируется хостом из серверного профиля ассистента и передаётся в shim при Init (вместо литерала в патче) | Централизованное управление агентами/правами/моделями без пересборки | ACCEPTED |
| D-09 | Режимы «Чат» и «Агент» — два штатных агента OpenCode; серверная политика CHAT/READ/ACT применяется в MCP gateway независимо от режима | Выбор режима пользователем не обходит серверную политику | ACCEPTED |
| D-10 | Документы — локальный .NET MCP (`Hub.AgentTools`, ветка OC4) вне песочницы для записи/высокой точности; лёгкое извлечение текста — в песочнице | Open XML SDK/ClosedXML/ShapeCrawler/PdfPig/PDFsharp/Docxodus — MIT/Apache; парсинг недоверенного — изолирован | PROPOSED |
| D-11 | Shell/PTY/произвольный код, установка плагинов/skills/MCP пользователем — запрещены (RED) | Требование корпоративной безопасности | ACCEPTED |
| D-12 | Upstream-патчи GUI: оставить 0001/0002/0003/0005, убрать 0004/0006/0010 через mediation, откатить 0007, исключить 0008/0009 из production | См. OPENCODE_UPSTREAM_PATCH_REVIEW.md | ACCEPTED |
| D-13 | Runtime запускается по требованию и останавливается по простою; CPU-лимит job — по wall-clock бюджету задачи, а не 2 мин суммарно | Текущий лимит убивает длинные задачи | ACCEPTED |
| D-14 | Диагностика (CDP, mock LLM, trace) компилируется только в отдельной диагностической сборке | Требование: технически недоступно в production | ACCEPTED |
