# Python backend чата — изолированный pytest

Первичный срез до исправлений. [Итоговая перепроверка](CHAT_OPT_RESULTS.md#контрольные-наборы): 2 025 прошли, 0 ошибок, 23 пропуска; 22 из них дополнительно проверены на PostgreSQL.

**1 992 прошли, 33 упали, 23 пропущены** из 2 048 в 158 файлах. Полный запуск `r5`: 976,5 с, код выхода 1, без ошибок сбора, setup или teardown.

| Набор | Прошли | Упали | Пропущены |
| --- | ---: | ---: | ---: |
| `tests/test*chat*.py` (87 файлов) | 872 | 9 | 1 |
| `WEB-itinvent/backend/tests/test*chat*.py` (5) | 20 | 1 | 0 |
| Смежные: AI, retrieval, HTTP, outbox, push, realtime, задачи и миграции (66) | 1 100 | 23 | 22 |

Все 38 проверок групп, 68 `test_chat_realtime_*`, 34 `test_chat_ws_*`/`test_chat_websocket_*`, 11 `test_chat_async_api` и 22 смежные проверки `test_ai_kb_retrieval` прошли. В семи `test_e2e_chat_*` — 116 прошли, один условный пропуск.

## Снимок и повтор

- Рабочее дерево на `fbf007217b6cb7fa1dd5dd794c3a815c65894e60`, а не чистый checkout: учтены локальные изменения и новые тесты. Снимок в `C:\Project\HUB-IT-main\.codex_tmp\chatpy11\src`, SHA-256 `WEB-itinvent/backend/chat/realtime_side_effects.py` — `d2deb5128af48c3a0a0a22eaf31bfbd8bb4ad26c4e4bda2059bf5c6215fb5446`. Изменения после копирования не подхватываются.
- Из корня репозитория в PowerShell, на этой машине с сохранённой временной копией:

```powershell
# Исходный запуск: python -I -B .codex_tmp/chatpy11/run.py r5 main extra related
python -I -B .codex_tmp/chatpy11/run.py ("repeat_"+[guid]::NewGuid().ToString('N')) main extra related
```

`run.py` проверяет `sha256.txt`, создаёт новый каталог запуска, передаёт списки `main.txt`, `extra.txt`, `related.txt` в `pytest.main` с `-p pytest_asyncio.plugin -p _hypothesis_pytestplugin -q --tb=short --show-capture=no --disable-warnings --continue-on-collection-errors`. Результаты первого полного прогона — `r5/result.json`, `r5/stats.json`, `r5/status.txt` рядом с `src`. Копия и обвязка локальные, в Git не входят. Windows, Python 3.12.10, pytest 9.2.0, pytest-asyncio 1.4.1.post1, SQLAlchemy 2.0.48, FastAPI 0.129.0, HTTPX 0.28.1.

`tests/conftest.py:38–43,202,270` задаёт временные SQLite и сбрасывает движки. Дополнительно: дочерний процесс без унаследованных настроек приложения, отдельные TEMP и профиль, `APP_ENV=development`, `CHAT_MODULE_ENABLED=1`, `CHAT_REALTIME_TRANSPORT=local`. Загрузка dotenv отключена, попытка создать пустой `.env` при импорте `env_settings_service.py:454` поглощена в памяти. Сеть, DNS, внешние процессы, ODBC, PostgreSQL и Redis блокировались; для пробуждения asyncio вместо Windows TCP socketpair использован Proactor с локальным каналом. HTTP/WS выполнялись внутри процесса. Сценарии Postgres/Redis — с заменителями, нагрузочные и живые интеграции не запускались.

Обвязка пресекла один `socket.bind` при импорте, один вызов ODBC и четыре DNS-запроса в `test_ai_self_service_tools.py`. После прогона контрольные суммы всех 977 файлов совпали со снимком.

## Диагностика

Пути тестов ниже относительно `tests/`, если не указан другой каталог. Повторы не суммируются с полным прогоном. На свежих копиях `retry_a` из 9 упавших проверок прошло 2 (метрики и выбор БД неадминистратором), в `retry_b` повторились все 7 падений AI/outbox, в `retry_c` — все 16 HTTP. Синтетический каталог БД в `catalog_a` использовался только при дополнительном повторе 8 тестов AI/миграции (2 прошли, 6 упали).

- **AI, 7** — `test_ai_chat_runtime.py:1598,1606,3551,3638,3779,4019,4282`. Два сценария выбора БД не получили ожидаемый каталог, включая одну заблокированную попытку ODBC. Оба прошли с синтетическим каталогом (`catalog_a`, без подключения). На 3779 не совпал выбор БД; с каталогом тест дошёл до 3784 и упал на заголовке результатов. На 3551/3638 и 4019/4282 проверки ищут старые заголовки вложений/результатов: `WEB-itinvent/backend/ai_chat/service.py:6771,7217,7319` помечает блоки как недоверенные данные. При отдельном запуске 4019 остановился раньше, на 4006 (вызовы поиска сотрудника).
- **Миграция, 1** — `test_chat_calls_migration.py:130`: на минимальной SQLite-схеме без таблиц чата переход до `head` доходит до `WEB-itinvent/backend/alembic/versions/20261103_0160_my_file_libraries.py:44,79` и падает с `NoSuchTableError` при проверке колонок отсутствующей `my_files`. Повторилось отдельно.
- **Конфигурация, 1** — `test_chat_runtime_split.py:160,163` ищет литерал размера пула в `scripts/pm2/ecosystem.chat.scale.config.js`, но на строках 3,24 параметры подключены через `dbPool(name)` из `scripts/pm2/db-pools.js:48–49`. Повторилось отдельно; сам бюджет этим падением не опровергнут.
- **Метрики, 1** — `WEB-itinvent/backend/tests/test_chat_request_metrics.py:18` ожидает ровно один вызов `thread_bootstrap` после предыдущих HTTP-тестов. Счётчики общие для процесса (`WEB-itinvent/backend/chat/request_metrics.py:8–10`); без предшествующих запросов тест прошёл.
- **Смежные AI, 3** — `test_e2e_ai_smart_memory.py:136,294` получает `IndexError` при разборе старых заголовков памяти и состояния (`ai_chat/service.py:6759,6761`). `test_e2e_ai_draft_reliability.py:561` — в сценарии с имитацией Claude нет ожидаемой карточки черновика (0 вместо 1); причина не установлена.
- **Восстановление outbox, 4** — `test_outbox_crash_recovery.py:113,139`, варианты `chat_event` теста `test_stale_worker_cannot_finalize_a_new_attempt`: ожидание входа в доставку истекает через 10 с. Тестовая замена `publish(payload)` не принимает `wait_for_relay` и `retry`, которые передаёт `WEB-itinvent/backend/chat/event_outbox_service.py:679–690`. До проверки гонки тест не дошёл.
- **Смежные HTTP, 16** — `test_e2e_smoke.py:131,190,214,259` (4) и `test_e2e_user_devices.py:41` (12) получили 400 вместо 200 при тестовом входе. Это не ответы маршрутов чата. Первопричина в изолированной конфигурации не подтверждена.

**Пропуски:** `test_e2e_chat_reader_compatibility.py:18` — только для промежуточной стадии выпуска; `test_ai_run_serialization_pg.py:41` — 22 случая требуют выделенной PostgreSQL-схемы.
