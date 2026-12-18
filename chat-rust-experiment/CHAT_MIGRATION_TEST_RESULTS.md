# Звонки: проверка миграции `20261005_0126` на SQLite

**После исправления прошли 7 тестов звонков и 54 смежные проверки.** Исходное падение из `CHAT_PYTEST_RESULTS.md` воспроизведено. Причина — переход к подвижному `head` на пустой БД, помеченной как уже мигрированная до `20261002_0125`. Сама `0126` на этой БД работает в обе стороны. Полная цепочка от пустой базы имеет отдельную проблему SQLite в `0013` (ниже).

## Почему выполнялась миграция My Files

`tests/test_chat_calls_migration.py:127–132` создаёт SQLite без `chat_conversations` с `scope="app"`. `stamp` записывает версию, но не выполняет предыдущие миграции. В частности, пропущено создание `my_files` в `20260603_0040_my_files.py:76–78`. Пути к ревизиям здесь и ниже относительны `WEB-itinvent/backend/alembic/versions/`.

- До исправления: `stamp 20261002_0125 → upgrade head` (строка 130) выбирает путь из **52** ревизий до единственного `head` графа `20261118_0176`. `20261005_0126_chat_calls.py:57–60` возвращается без DDL, но Alembic продолжает обход. В `20261103_0160_my_file_libraries.py:48–49,79,44` исключён только `scope="chat"`; инспекция колонок отсутствующей таблицы даёт `sqlalchemy.exc.NoSuchTableError: my_files`. До утверждения о звонках тест не доходил.
- Теперь `upgrade` ограничен `REVISION` (`20261005_0126`), как в остальных проверках файла. Сохранены `scope="app"`, отсутствие чата, проверка отсутствия **обеих** таблиц звонков и отдельная проверка вхождения `0126` в историю единственной вершины. Нет заглушек таблиц, пропусков тестов или перехвата ошибок миграций в тесте.

## Отдельные прогоны Alembic

Каждая строка — новая файловая SQLite, `build_alembic_config(url, scope="app")`, настоящие `alembic.command.stamp/upgrade/downgrade`. В таблице номера сокращены до суффиксов ревизий.

| Последовательность | Наблюдение |
| --- | --- |
| `stamp 0125 → upgrade 0126 → downgrade 0125` | На каждом шаге проверена версия, единственная таблица — `alembic_version`. Продолжение `upgrade 0159` проходит, `upgrade 0160` падает на `my_files`. |
| `stamp 0160 → downgrade 0159` без `my_files` | Та же `NoSuchTableError: my_files`, `20261103_0160_my_file_libraries.py:87,44`. |
| `stamp 0039 → upgrade 0040 → stamp 0125 → upgrade 0159 → upgrade 0160 → downgrade 0159` | С настоящей `my_files` добавлены и затем удалены колонка `uploaded_by_user_id` и обе таблицы библиотек. Далее `upgrade head` останавливается в `20261113_0171_mail_draft_context_forward_refs.py:40`: `no such table: mail_draft_context`. |
| `stamp 0004 → upgrade 0005 → stamp 0039 → upgrade 0040 → stamp 0125 → upgrade head` | Почта и файлы присутствуют, но `20261117_0175_browser_probe_day_lookup.py:54` даёт `NoSuchTableError: browser_probe_visits`. |
| Та же подготовка с дополнительным `stamp 0074 → upgrade 0075` перед `stamp 0125` | `upgrade head` прошёл до `20261118_0176`. В БД нет `chat_conversations`, `chat_calls`, `chat_call_participants`. Это контроль с частичной схемой, **не** миграция с нуля. |
| Без `stamp`: отдельно `upgrade 20261002_0125` и `upgrade head` с нуля | Оба падают раньше звонков: `sqlalchemy.exc.OperationalError: (sqlite3.OperationalError) unknown database "app"` при `PRAGMA "app".table_xinfo("users")`. В `20260330_0013_auth_security_stack.py:35,21` явно передаётся схема `app`. |

## Изолированные проверки pytest

Новая временная копия `.codex_tmp/chatcalls-sqlite-f4c59c19`, Windows, Python 3.12.10, SQLite 3.49.1, SQLAlchemy 2.0.48, Alembic 1.20.1, pytest 9.2.0. Целевые тесты используют только `tmp_path` или `:memory:`. Запуски через `python -I -B`, `pytest.main` с `--noconftest -p no:cacheprovider`, без автозагрузки плагинов и с раздельными временными каталогами. Окружение приложения очищено, заданы локальные SQLite, чтение `.env`, сетевые вызовы, внешние процессы и драйверы внешних БД заблокированы.

| Выборка | Результат после изменения |
| --- | --- |
| `tests/test_chat_calls_migration.py` | 7 прошли, включая `app`/`chat`, ORM, уникальность открытого звонка и участника, идемпотентность, откат с сохранением бесед и повторный upgrade |
| `tests/test_chat_migrations_scope_independent.py` | 49 прошли, включая upgrade и downgrade 21 ревизии без таблиц чата |
| `tests/test_chat_scheduled_messages.py -k "test_alembic_migration or test_0125"` | 5 прошли, 25 не выбраны; проверены `0124` и `0125` |

Другие тесты и миграции не изменялись. PostgreSQL, внешние сервисы и production не проверялись. Результат не означает, что весь набор из `CHAT_PYTEST_RESULTS.md` перезапущен или что полная история совместима с SQLite.
