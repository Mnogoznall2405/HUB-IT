# HUB Desktop 0.1.54: baseline ассистента

## Происхождение замеров

Это исходный baseline **до readiness fix**. База `7840f3eb843816714192701a6d679df7997d989c` (merge PR #130), MSI SHA-256 `A7B4FFBA021BE9DFFBFB661553000BA871A1C80938A6889A0FF0AFF8BFCC01C3`, ProductCode `{4065B0BB-F06F-4E3A-8B0A-C9CC661C4780}`. QA запускался с PerfBench (WebView2), со сверенными по SHA-256 287 файлами установленного runtime, установленным GUI, синтетическими аккаунтами в SQLite и loopback Gateway. Это не тест production Release shell, доменного входа или скорости DeepSeek. Windows Server 2022 build 20348, 16 логических CPU, 32 ГиБ RAM, Tesla T4 и RDP-адаптеры.

Первичные записи с машины разработки: `HUB-IT-assistant-final-qa/.pytest_runtime/main-installed-profile/`. Сохранять вне репозитория, не публиковать рабочие папки, cookie, тела запросов или сетевые адреса. Воспроизводимая методика: [Windows QA и VM](DESKTOP-PROFILE-RUNBOOK.md).

## Компоненты

В ячейках: медиана private MiB / средний CPU в процентах **одного** логического ядра. Источник — `desktop-baseline.json` (`fresh`, семплинг ~1 Гц); «после закрытия» означает уход с `/ai-agent`, не выход из Desktop. «—» означает отсутствующий процесс или отсутствие раздельной атрибуции, не нулевую стоимость. Суммарный private не равен физической RAM; суммы working set могут считать одни и те же разделяемые страницы.

| Компонент | Портал | Ассистент | После закрытия | Что известно |
|---|---:|---:|---:|---|
| Дерево HUB Desktop | 213.75 / 0.71% | 824.65 / 3.24% | 222.91 / 0.26% | Working set 550 / 1 077 / 587 МиБ; PerfBench, короткие окна. |
| Desktop WPF + Broker | 40.95 / 0.28% | 57.12 / 0.33% | 56.24 / 0.13% | Один PID. Отдельных цифр RAM/CPU брокера нет; нужна атрибуция CPU и фаз по стеку/маркерам. |
| WebView2 renderers | 92.50 / 0.00% | 162.97 / 0.46% | 84.82 / 0.00% | Сумма рендереров, не профиль конкретного iframe. |
| WebView2 browser | 35.24 / 0.14% | 39.91 / 0.07% | 37.21 / 0.07% | Остаётся для портала. |
| WebView2 GPU process | 21.78 / 0.00% | 31.64 / 0.66% | 21.12 / 0.07% | Это CPU и private memory процесса, **не** GPU utilization/VRAM. Редкие GPU-сэмплы под RDP не дают верхней оценки. |
| WebView2 utility / crashpad | 20.94 / 0.28%; 2.34 / 0.00% | 21.43 / 0.07%; 3.13 / 0.00% | 20.49 / 0.00%; 2.91 / 0.00% | До двух не-loopback TCP соединений у utility при открытии; адреса/байты не записывались, источник не установлен. |
| OpenCode / Bun | — | 465.04 / 1.65% | — | В отдельном soak медиана 376.80 → 355.11 МиБ; CPU 0.264%. Отдельной памяти Photon здесь нет. |
| AgentTools / Document MCP | — | 31.20 / 0.00% | — | Один процесс: не суммировать. `initialize` 2.14 с, закрытие stdin → выход 42 мс; 124/124 успешных MCP-вызовов. Warm medians (n=30 на операцию): read_pages 1.62 мс; create_xlsx 17.90; extract_tables 3.38; validate_artifact 10.64. |
| OCR worker | — | — | — | Не idle-процесс. Реальный brokered test: 2 PID одновременно 11.13 с, оба завершились за 12.28 с; отдельно проверены отмена и сохранность ACL. Изолированного ряда CPU/RAM и точного количества disk bytes нет. |
| Photon | — | — | — | Bun Worker, а не отдельный PID; нужен image vs text CPU/heap delta. Историческая live Vision приёмка picker/paste/drop 4.93/4.03/2.94 с end-to-end не измеряет Photon. |
| Loopback QA backend | 839.48 / 0.43% | 839.22 / 0.59% | 839.21 / 0.39% | Отдельный процесс, не входит в Desktop. Нагрузка 1/5/10 клиентов: 154 запроса, 109 tool calls, без ошибок; p95 38.20 мс на 10 клиентах. Это не production capacity. |
| Loopback Vite | 155.23 / 0.00% | 155.00 / 0.00% | 155.21 / 0.00% | Стендовый процесс, не входит в Desktop. |

В повторном профиле дерево Desktop: 208.53 → 778.43 → 223.90 МиБ; CPU 0.57% → 24.41% → 0.98%. Окно 24.41% захватило старт рантайма, поэтому это **не** steady-state CPU. В 40-минутном soak (20 минут открыт, 20 после ухода, 487 сэмплов) медиана Desktop 693.72 → 681.96 МиБ и handles 4 517 → 4 414 за окно видимого простоя (после исключения первой минуты), CPU 1.40%. Длинных активных диалогов здесь нет.

Закрытие: в коротких прогонах освободилось около 555–602 МиБ private; Bun и AgentTools впервые отсутствовали в выборке за 1.15–1.48 с. В одном soak через ~6 мин 50 с появились **новые** Bun/AgentTools PID; в контрольном 600.023-секундном повторе с отслеживанием маршрута и 300 сэмплами этого не произошло. Полный штатный выход PerfBench ~5.2 с; все принадлежащие прогону процессы завершились. Утечка не доказана. Источники: `soak-steady-state.json`, `soak-admin-40m-detached/`, `release-recheck-10m/`. Отдельный backend fault test: 12 отмен (6 cooperative / 6 disconnect), обе проверки восстановления HTTP 200, остатка in-flight не было.

## Холодный запуск

Точки отсчёта — клик по ассистенту, если не указано иначе. Стадии частично перекрываются (GUI и runtime), поэтому их нельзя складывать. Физический диск, атрибуция GPU и полные сетевые байты не измерены.

| Стадия | Что наблюдали | Что считать нужным / что проверить |
|---|---|---|
| Сессия портала и привязка | В инструментированном прогоне клик → идентичная session binding 122 мс. Вход — один HTTP 200; `auth/me` проверял идентичность. | Нужны идентификация и грант. Не включать время ручного ввода логина в latency ассистента. |
| Проверка runtime-манифеста (`OpenCodeBrokerHost` → `ResolveAndValidate`) | Выполняется при создании новой broker session; доля в секундах неизвестна. | Проверка доверенной цепочки обязательна. Измерить хеширование и повторную валидацию отдельно; не удалять проверку ради benchmark. |
| Создание внешнего AppContainer и copy/seal | Создание контейнера → копирование внешнего runtime **без** OCR. На свежем открытии WPF/Broker суммарно 1 767 МиБ process reads и 611 МиБ writes; не физический диск и не чистое копирование. | Изоляция нужна. Разделить создание профиля, copy и ACL/seal. Не приписывать все счётчики AppContainer. |
| OCR scratch: отдельный профиль, copy и проверка | При OCR-enabled `TryCreate` делает отдельную копию/проверку; по assembly кода примерно 422 МиБ non-executable payload, не копируется в наружный контейнер. Точного времени нет. | Сами проверки и отдельный ACL обязательны; выполнение этой работы в критическом пути **до первой OCR задачи** — главный кандидат на перенос. |
| GUI / WebView2 | Composer стал интерактивным через 13.38 / 2.93 с в свежем/повторном профиле; отдельный mock-прогон 11.90 с. Это UI milestone, а не время рендера и не готовность модели. | Измерить iframe navigation, загрузку bundle и первый editable отдельно; не считать их последовательными с Bun. |
| Bun / AgentTools | Первое появление PID: 10.67 / 14.00 с в свежем, 9.72 / 12.32 с в повторном. Точность — интервал семплинга. | `initialize` ≠ первый запрос модели; снять время `server.connected`, `tools/list`, регистрацию tools и пересечение со стартом каталогов. |
| Agent / provider / model | `assistant-e2e-1796572522`: сначала 7 агентов и 200 с двумя пустыми каталогами; примерно через 1.9 с refresh дал 1 provider / 4 models. | Ожидание доступной модели необходимо. Преждевременный успешный снимок и ложный submit rejection — подтверждённая лишняя работа/ошибка UX, не 1.9 с доказанного выигрыша latency. |
| Первый ответ | После принятия prompt, 2 mock smoke: первый tool-bearing LLM 535–538 мс, финальный текст с двумя вызовами Document Tools 1.851–1.854 с. | Предыдущие 7.216–7.247 с до принятия — задержка вместе с ретраями **старого harness**, не latency ответа и не чистое время readiness. Новый harness не повторяет submit. |

Отрицательный контроль нового harness на прежних артефактах: 1 fresh launch, 1 login POST, 0 foreign auth; composer 13.606 с, кнопка уже enabled на 13.630 с при первом ответе 7/0/0. Проверка остановилась до submit, Desktop exit 0, потомков и QA CDP после выхода не осталось. Это повторное доказательство ложного ready, не запуск исправления и не latency модели.

## Измеренная стоимость pre-launch фаз на этом железе (2026-12-06, warm page cache, один прогон — порядок величин, не статистика)

| Операция | Объём | Время | Скорость | Вывод |
|---|---|---|---|---|
| SHA-256 всех 286 файлов runtime-манифеста | 769 020 741 байт | **4 256 мс** | 172 МБ/с | Доминирующая измеренная фаза bind; выполняется на каждый broker bind без кэша |
| SHA-256 OCR-дерева (оценка по той же скорости) | ~575 МиБ | ~3,3 с | 172 МБ/с | Второй доминант при OCR-enabled |
| Копия top-level runtime файлов (Copy-Item, same volume, warm) | 136,7 МБ | 55 мс | 2 341 МБ/с | Копирование в ~40–80 раз быстрее хеширования |
| Копия OCR-дерева (same volume, warm) | 575,6 МБ | 473 мс | 1 159 МБ/с | То же: не копия, а хеширование стоит время |

Следствие для waterfall: при OCR-enabled сессии потенциально ~7,5 с одной только криптографии (validation 4,2 с + OCR rehash 3,3 с) на критическом пути до запуска `bun.exe` — сопоставимо со всем измеренным `openToComposerMs` ~11,7–12,2 с. **QA harness запускает desktop с `HUB_DOCUMENTS_OCR_ENABLED=1` (run_assistant_readiness.py:188), значит обе крипто-фазы входят в измеренные QA-замеры.** Подтверждено по коду: `OpenCodeRuntimeArtifactValidator.ValidateFile` хеширует файлы строго последовательно синхронным `SHA256.HashData(stream)` — ни параллелизма, ни кэша. Направления (не реализация): параллельное хеширование по файлам (16 logical cores при однопоточных ~172 МБ/с), перекрытие validation с независимыми фазами, ленивый OCR (убирает OCR-фазы с пути не-OCR сессий полностью), validation cache с явной trust-моделью — только после PerfBench-маркеров и A/B. Хеширование нужно для tamper-evidence; скорость не оправдывает ослабление.

## Waterfall broker bind: ИЗМЕРЕНО PerfBench-маркерами (2026-12-07, commit 2e80317fe, kit-20261206-183448, OCR enabled)

Первый полный замер слепой зоны; прогон `readiness-waterfall1` одновременно green по acceptance-probe (ok, openToComposer 11768 мс) — инструментация поведение не меняет. t_ms от старта desktop-процесса; bind начался после логина/клика, сам bind = 6898→15931 мс (**9033 мс**):

| Фаза | Длительность | Доля bind | Комментарий |
|---|---|---|---|
| `grant_binding` + `grant_profile` fetch | 40 + 19 мс | ~1% | последовательны, но параллелить бессмысленно — шум |
| lifecycle lock | ~1 мс | — | конкуренции нет |
| **manifest validation, 286 файлов SHA-256** | **4022 мс** | **45%** | последовательное хеширование 769 МБ; совпадает с прямым замером (~4,2 с) |
| storage prep + AppContainer + copy+seal runtime | 8+26+92 мс | 1% | копирование НЕ узкое место |
| OCR AppContainer + copy+seal | 12+187 мс | 2% | то же |
| **OCR payload rehash, 30 файлов** | **3000 мс** | **33%** | второй полный SHA-256 ~422+МиБ payload подряд |
| spawn `bun.exe` | 799 мс | 9% | создание изолированного процесса |
| pipe handshake → shim ready | 772 мс | 9% | server object сконструирован; activation/каталоги ещё идут после |
| **Итого bind** | **9033 мс** | | крипто-фазы суммарно **7022 мс = 78%** |

После `bind_end` (15,9 с) до composer-ready (~12,5 с от клика) остаются: shim activation (CPU decode models.dev), SSE connect, catalog round, GUI render — измеряются browser-side маркерами probe.

Доказанные измерением выводы для оптимизации: (1) параллельное хеширование validation — главный рычаг (16 logical cores против однопоточных ~172 МБ/с); (2) lazy OCR снимает ~3,2 с (rehash+copy+appcontainer) с пути сессий без OCR-вызовов; (3) validation cache по manifest-hash устраняет 4 с на повторных bind при неизменном kit — требует явной trust-модели; (4) grant-фазы и копирование оптимизировать бессмысленно — измеренный шум. Всё — только через A/B 30+30 по методике runbook, без ослабления tamper-evidence/ACL/AppContainer.

## Waterfall запуска: статическая декомпозиция (доказано по коду, миллисекунды требуют маркеров)

Источник — read-only анализ связки `DesktopBridgeHost` → `OpenCodeBrokerHost` → `OpenCodeBrokerSession` → `AppContainerSession` → pipe-shim → SSE → каталоги. Байты точные по `artifact-manifest.json`; время каждой фазы на этой машине пока не размечено — PerfBench покрывает только запуск shell (`app_onstartup` → `navigation_completed` ≈ 1,3 с, first paint 1,345 с в QA), дальше до `openResult bound` маркеров нет.

Порядок фаз (каждая строго после предыдущей, если не указано):

1. Клик `/ai-agent` → lazy chunk → `GET /assistant/session-binding` — iframe не существует до binding (`AiAgent.jsx:435-520`).
2. Iframe static load (виртуальный хост, sync `File.ReadAllBytes`, `no-store` вне `_assets`) параллельно с созданием parent controller; hello retry 250/900 мс маскирует гонку слушателя.
3. hello → `POST /assistant/grant` → `opencode.open` в WebView2 host.
4. Desktop: lifecycle queue (`_tail`) → валидация → **`GET /grant/binding` затем `GET /grant/profile` последовательно**, хотя оба зависят только от grant и независимы друг от друга (`DesktopBridgeHost.cs:1133-1144`).
5. Broker lifecycle lock → dispose старой сессии → **полная валидация манифеста на каждый bind: 286 файлов, ~769 050 530 байт SHA-256, включая всё OCR-дерево** (`OpenCodeBrokerHost.cs:151`, `OpenCodeRuntimeArtifactValidator.cs:129-207`). Кэша результата нет.
6. Persistent storage → AppContainer mutex (process-wide, до 120 с) → **копия внешнего runtime без OCR: 17 файлов / 193 451 370 байт** (bun 115,3 МиБ; AgentTools 52,4 МиБ; pipe-shim 19,5 МиБ) + ACL seal.
7. OCR-enabled: отдельный scratch AppContainer + **копия ~422 МиБ + повторный SHA-256 тех же ~422 МиБ** — всё синхронно до запуска `bun.exe` (`OpenCodeBrokerSession.cs:183-207`, `OpenCodeBrokeredOcrExecutor.cs:86-108`). OCR worker при этом **не** пре-spawn'ится; функциональный дедлайн копии — первый OCR-вызов, а не старт сессии.
8. Запуск `bun.exe pipe-shim.js` → pipe Init → shim `ready` = server object сконструирован; activation/MCP/каталоги к этому моменту **не** завершены.
9. `opencode.ready` в iframe → SSE `GET /api/event` → `server.connected` → broad `location.sync` (~12 ресурсов, composer-ready нужны только agent/config/provider/model) + прямые `api.location.get()` вне `createSync` (минимум 2 лишних чтения `/api/location`).
10. Catalog responses полностью буферизуются в Desktop projection (streaming формально есть, фактически off для каталогов); base64 +33% на каждом из двух browser-hop'ов; один мелкий GET = 8 postMessage + 4 pipe frame.

Механизм ~1,9 с пустых каталогов (доказано анализом upstream 2.4.3): последовательная plugin activation; доминирует CPU — декод/нормализация bundled multi-MB models.dev snapshot + повторный replay state transforms при каждом чтении. **Не сеть** (`models.fetch:false` в shim), не MCP (стартует асинхронно), не таймер (начальная активация немедленная, debounce только на повторные триггеры). Агенты регистрируются ранним плагином, hub-provider — поздним `ConfigProviderPlugin`, поэтому agent виден раньше provider/model. Штатный рычаг внутри stock-механизмов: `models: { fetch:false, snapshot:false }` — HUB задаёт провайдера и все модели явно в embedded config, публичный каталог не нужен; отдельно требует security review вопрос точечного `-opencode.models.dev` (shim validator сейчас требует пустой `plugins`).

Тёплый рестарт процесса не избегает decode/normalize — нормализованный каталог кэшируется только in-process; KV cache хранит raw JSON и в HUB (`fetch:false`) почти не relevant.

## Ресурсы в acceptance-матрице (2026-12-07, kit-20261206-183448, 60/60 green прогонов)

WebView2-сторона дерева Desktop, сэмплы на маркерах probe в каждом прогоне матрицы (p50/p95, МБ private). Не включает Bun/OpenCode и AgentTools — они отдельные процессы вне WebView2-дерева (их steady-state — в таблице «Компоненты» выше: OpenCode/Bun ~465 МиБ медиана).

| Сэмпл | fresh p50/p95 | resume p50/p95 | Комментарий |
|---|---|---|---|
| renderer private @ открытие ассистента | 50,0 / 56,1 | **94,4 / 101,0** | resume удваивает renderer — стоимость восстановленной истории диалога |
| renderer + host private @ открытие ассистента | 92,3 / 98,9 | 137,4 / 143,9 | сумма private host-процесса и renderer'ов |
| renderer @ завершение навигации портала | 31,7 / 37,5 | 43,2 / 44,3 | до открытия ассистента |

## Upstream и пределы сравнения

Pin OpenCode `4e517ca4987fd57daffef1b47dd16c31c165b114` (2.4.3), Bun 1.4.4. Upstream контракт позволяет reads во время plugin activation и публикует update events; это полезно при наличии модельного селектора. В HUB выбор скрыт, а брокер проецирует каталоги. Из текущих данных известно отличие **семантики** и наличие дополнительных стадий HUB (WPF/WebView2, pipe, pinning, AppContainer и OCR); сопоставимой пары RAM/CPU/startup с чистым upstream нет. Не вычитать desktop-tree из произвольного upstream CLI/TUI процесса. Протокол сравнения в runbook; кандидаты и критерии — в [backlog](HUB_ASSISTANT_OPTIMIZATION_BACKLOG.md).

## Post-optimization waterfall (2026-12-07, ветка perf/assistant-startup-waterfall, kit kit-20261206-233109-5d0f1900 + overlap frontend)

Измерено теми же PerfBench-маркерами на матрицах M4/M5 (30+30 прогонов каждая). Декомпозиция broker bind p50, мс:

| Фаза bind | baseline (kit-183448) | M4 final | Изменение | Рычаг |
|---|---|---|---|---|
| grant binding+profile | 59 | ~60 | 0 | — |
| validate manifest | 4022 | **627** | −3395 | parallel hashing (M1), затем deferred OCR payload hashing (M4): 269 файлов OCR не хешируются на bind; copied-tree rehash при provisioning сохранён — это другой объект проверки |
| copyseal runtime | ~90-290 | 93 | ~0 | — |
| OCR preflight | 3237 (copy+rehash) | **3-6** | −3230 | lazy OCR provisioning на первое использование; bind-time pin MANIFEST.json по SHA-256 — TOCTOU строже исходного |
| spawn broker | 799 | 883 | ~0 | плато — bun.exe process creation |
| pipe handshake | 772 | 1187 | смещение | models.dev snapshot strip убрал ~213 мс parse из handshake; baseline цифра 772 мс замерена при несопоставимом контексте, прямое сравнение в M2: 1400→1187 |
| **bind total** | **9033** | **2841** | **−6192** | |

Prebind-gap (bench_ready → opencode_open_request_received) составлял 3538 мс p50 и полностью принадлежал GUI boot (openreq→grant = 1 мс). Overlap bind с iframe boot (commit 53dbfd477) выполняет bind параллельно с загрузкой GUI; security-инвариант сохранён: stale-generation grant никогда не открывает broker, защита в dispose/verify цепочке, а не в timing.

### openToReady p50 по полным матрицам (30+30), мс

| baseline | M1 | M2 | M4 | M5 final |
|---|---|---|---|---|
| 12504 / 12652 | 9524 / 9736 | 6977 / 7210 | 5986 / 6169 | **3708 / 3812** |

### Ресурсные дельты оптимизаций (все net-positive или neutral)

- lazy OCR: не-OCR сессии больше не создают scratch-копию 422 МиБ вообще — устранены copy+rehash диска и IO на каждую сессию; OCR-сессии платят provisioning один раз на первом вызове
- snapshot strip: pipe-shim bundle 19,53→8,82 МБ — минус 10,7 МиБ parse+heap на broker-процесс, минус 10,7 МиБ на kit и на каждую session copy
- parallel hashing: суммарный CPU работы тот же, compressed в ~4x меньшее время; transient CPU peak выше на ~1 с — честный tradeoff
- deferred hashing: validation не читает 269 файлов payload на bind
- постоянное потребление RAM/CPU/handles не выросло ни в одном изменении; новых фоновых процессов не добавлено

### Остаток критического пути (floor)

pipe handshake 1187 + spawn 883 ≈ 2,1 с внутри bind; validate 627 мс — остаток bun.exe/agent-tools хеширования. Дальнейшее сокращение требует prewarming broker-процесса — конфликтует с ресурсным ограничением цели (постоянный тяжёлый процесс в фоне) и не делалось. GUI boot ~3 с остаётся параллельным bind и частично скрыт; его оптимизация (bundle splitting ~3 МБ uncompressed JS) — отдельная независимая возможность за пределами этой ветки.
