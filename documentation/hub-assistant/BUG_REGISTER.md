# Реестр дефектов

| ID | Приоритет | Описание | Доказательность | Задача | Статус |
|---|---|---|---|---|---|
| B-00 | P1 | Вечное busy после первого ответа: GUI циклил denied `/view`,`/form`,`/permission`,`/experimental/job` | CONFIRMED | — | FIXED (`e6a270c4`, проверено вживую) |
| B-01 | P1 | Job Object `PerJobUserTimeLimit = 2 мин` — суммарное CPU-время всех процессов; длинная агентная задача будет убита | SUSPECTED (по коду) | T-03 | FIXED (`d9d6033b`, лимит 2 ч) |
| B-02 | P2 | Нет idle-shutdown runtime — ресурсы держатся до закрытия | CONFIRMED (по коду) | T-03 | OPEN |
| B-03 | P2 | Две дублирующие API-политики (Hub.AgentIsolation и Hub.Desktop) — риск расхождения | CONFIRMED | T-04 | OPEN |
| B-04 | P1 | Binding пользователя по claims без серверного билета; `Revoke` — заглушка | CONFIRMED | T-02/T-14 | OPEN |
| B-05 | P2 | `hub-storage`: один memory storage на все namespace — коллизии ключей | CONFIRMED (ревью патчей) | T-05 | OPEN |
| B-06 | P2 | `removePersisted()` остался desktop-only при patch 0001 | CONFIRMED | T-05 | OPEN |
| B-07 | P2 | Загрузка файлов (`/api/experimental/file`) недоступна — работают только inline-изображения | CONFIRMED | T-10/T-12 | OPEN |
| B-08 | P2 | История сессий пропадает при перезагрузке GUI (memory storage; runtime эфемерен) | CONFIRMED | T-06 | OPEN |
| B-09 | P1 | Через gateway второй промпт в сессии не доходит до провайдера; первый дублируется (похоже на retry OpenCode) | CONFIRMED (live) | T-02 | OPEN |
| B-10 | P1 | Процесс: при live-проверке был остановлен PM2 `itinvent-backend` рабочей установки на этой машине (порт 8001). Восстановлен лидом сразу. Правило: dev-backend только на отдельном порту и изолированных тестовых БД, PM2 не трогать | CONFIRMED | — | FIXED |

