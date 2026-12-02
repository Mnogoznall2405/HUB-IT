# Ревизия ограничений OpenCode 2.4.3

Область: HUB Assistant Desktop/WebView2, Broker, pipe-shim и корпоративный Gateway.
Ветка `feat/oc-opencode-desktop-integration`, рабочая база `447091f3`, сверенный
`origin/main` — `0e3527a2`. Upstream: `4e517ca4987fd57daffef1b47dd16c31c165b114`.
Матрица API 2.4.2 — исторический источник, не контракт для 2.4.3.
Ревизия не меняет production, не даёт разрешения на merge и не заменяет независимое
ревью изменений полномочий.

## Что сохранить и что вернуть

| Механизм | Решение и обоснование | Условие приёмки |
| --- | --- | --- |
| AppContainer, Job Object, ACL, проверка sealed kit | Сохранить. Это независимые границы процесса, файловой системы, времени жизни и целостности; настройки модели их не заменяют. | При отказе и выходе останавливается дерево; нельзя читать контрольные файлы вне workspace; несовместимый kit явно отклоняется. |
| Shell, PTY, Git-команды пользователя, произвольный spawn | Сохранить запреты на tool/API и в runtime. Ограниченный spawner разрешает только зафиксированный MCP-документный воркер, а не произвольную команду. | Ни напрямую из GUI, ни через tool, подагента, skill или automation не появляется произвольный запуск. |
| Плагины, установка MCP, pairing, debug, credential, raw config | Сохранить deny. Это управление кодом, доверенными подключениями, секретами и конфигурацией. Штатный read-only MCP-каталог оставить; не показывать команды и сырые ошибки в GUI. | `hub`/`docs` подключаются; записи подключения, управление секретами и отладочные маршруты недоступны. |
| `question` | Вернуть штатный tool и dock. Broker сейчас разрешает только список форм; для reply/cancel нужен узкий допуск к ожидающей форме `question` в принадлежащей сессии. Не расширять на permission reply, интеграции и произвольные формы. | Ответ и отказ через WebView2 доводят тот же запрос до конца; повторный ответ, неверная сессия, неизвестная/не-`question` форма отклоняются. Не показывать сохранённые ответы в каталоге форм. |
| `subagent`, General, Explore | Вернуть штатный `subagent` после `question`, начать с глубины 1. `Session.create` наследует session permissions; этого недостаточно: Explore upstream отдельно объявляет allow для shell, чтения вне workspace и веба. Настроить явное пересечение эффективных прав родителя и кандидата; не принимать от GUI `parentID`, overrides прав или произвольную модель. Штатную регистрацию дочерней сессии Broker сохранить. | General/Explore выполняют ограниченную задачу; ребёнок не может расширить права/квоту, создать внука или продолжить чужую сессию; отмена и выход освобождают все jobs. Проверить лимиты одновременно активных детей и общий бюджет запросов/токенов, а не только глубину. |
| `read`/`grep`/`glob` | Оставить скрытыми, пока нет согласованной workspace FS. В текущем профиле `read` каталога и `grep` воспроизводимо падают; ripgrep не настроен. Explore не должен обещать эти инструменты до рабочего ограниченного пути. | Возврат только для собственных синтетических копий при доступном поиске; отсутствие поиска не компенсируется shell. |
| Code Mode (`execute`) | Базовый запрос модели уже получает `execute` и `skill`, хотя `shell` и `skill.use` закрыты. Каталог не доказывает, что операции разрешены. Раздельно проверить состав вложенного каталога и проверки исполнения. Не включать `full_codemode`; при удалении `execute` проверить, какие инструменты upstream переносит в прямой каталог. | Зафиксировать прямые/вложенные инструменты и проверить, что через них недоступны shell, установка skills, несогласованные операции и расширение прав. |
| `edit`/`write`/`patch` | У upstream общий permission action `edit`; разрешение этого action затрагивает все три инструмента. Использовать штатные редакторы только над рабочими копиями, с проверкой канонического назначения на записи и независимой защитой `input/`, конфигов и runtime. AppContainer ограничивает workspace в целом, но не гарантирует неизменность оригиналов внутри него. Для DOCX/XLSX сохранить документные инструменты. | Правка и undo копии в `output/` или отдельной рабочей области; SHA-256 оригинала неизменен; ссылки, повторное разрешение пути и запись вне разрешённого каталога отклоняются. Не открывать `/api/experimental/fs/write` целиком. |
| `webfetch` | В штатном tool оставить схему, преобразование и permission, но исходящий HTTP исполнять только через Gateway. Не давать runtime прямого выхода и не превращать Gateway в общий прокси. | Проверяются назначения и все переходы; запрещены private/link-local/loopback, секреты и неутверждённые методы; ограничены MIME, объём, время и число переходов. Недоверенное содержимое не получает полномочий. |
| `websearch` | Upstream использует `WebSearch.Service` и выбранного провайдера. Привязать интерфейс к одному утверждённому Gateway-провайдеру с квотами и аудитом; не разрешать пользовательское подключение провайдера и не отправлять документы/секреты поисковику. | Результат с источниками через тестовый Gateway; ошибки/лимиты видны; без маршрута и действующего гранта вызов закрыт. |
| Утверждённые Skills | Использовать штатные `SKILL.md` и реестр, но только из закреплённого неизменяемого источника. Upstream умеет сканировать локальные каталоги и загружать URL; allow по имени без закрепления источника недостаточен. Не разрешать пользовательские и удалённые источники, runtime-установку, код и повышение доступа. | Одинаковое имя из workspace не подменяет утверждённый skill; посторонний skill не виден и не вызывается; отметка GUI не заменяет серверную проверку. |
| Automations | Не включать глобально: штатная реализация поддерживает prompt, shell и code, выполняется без пользователя. Исследовать opt-in prompt-only после `subagent`, с контролем исполнения на сервере, идемпотентностью расписаний, отзывом гранта и аудитом. | Неподдерживаемые типы не проходят ни API, ни восстановление существующей записи; при отзыве/выходе не появляется новый запуск. |
| Snapshots | Upstream `snapshot.ts` требует Git worktree, а `git.ts` использует `ChildProcess`. Сохранить off в текущем workspace. Оценивать отдельно только для изолированных рабочих копий с контролем состава, объёма и восстановления, без общего Git/shell. | Реальный restore меняет только копию, не возвращает удалённые секреты/вложения и не исполняет hooks/filters; измерены память, диск и задержка. |
| Обновления, sharing, модели и интеграции | Сохранить запрет самоуправляемого update/share и пользовательской конфигурации. Runtime разрешает корпоративный provider/model alias; учётные данные и квоты принадлежат Gateway. | Отзываемый грант, маскированные каталоги, отсутствие прямого provider egress, пользовательские настройки не переопределяют закреплённый маршрут. |

## Broker, SSE и Shim: что похоже на дублирование

- `DesktopBridgeHost.cs` и `OpenCodePipeBroker.Api.cs` вызывают общую `OpenCodeApiPolicy`.
  Это не два расходящихся allowlist. Сохранить окончательный gate у Broker для любого
  вызывающего; отдельно оценить, нужны ли повторные парсинг/нормализация в Desktop для
  раннего отказа и привязки origin. Убирать только после сравнения вызовов и отказов.
- Проверка минимальной конфигурации pipe-shim и AppContainer/spawner защищают разные
  границы. При возвращении конкретного tool заменить соответствующий обязательный
  `deny` узким требованием, а не удалить проверку конфигурации целиком.
- `OpenCodeApiResponseProjection.cs` ограничивает ответы и SSE по типу и владельцу.
  Сохранить обе проверки: API-авторизация не защищает асинхронные события.
  Убирать синтетические заглушки только по одной, предъявив реальный контракт 2.4.3,
  безопасную проекцию и E2E. Например, `worktree/refresh` не нужен успешному офисному
  чату; подавление неподходящего запроса GUI предпочтительнее открытия маршрута.
- Не расширять общие `session`, `form`, `permission`, `integration` и `filesystem`
  семейства ради одного widget. Ввод UI, загрузки, пределы SSE, хеши и таймауты имеют
  разные потребители и сценарии отказа; не считать их дублирующими по совпадению имён.

## Очерёдность

1. Baseline: свежий PerfBench kit, синтетический loopback provider и реальные Desktop/
   WebView2, Broker и AppContainer. Проверить ответ и Markdown из предыдущего бага,
   фактический tool catalog, MCP readiness и отмену. Не считать Edge-only тест этой
   приёмкой.
2. `question`; затем General/Explore с отдельным проверяемым бюджетом и отрицательными
   E2E. Использовать UI, tool и lifecycle upstream; собственный код только на границе
   доверия.
3. Рабочие копии и edit; утверждённые Skills; Gateway web. На каждый этап отдельная
   проверка прав и воспроизводимый Desktop E2E. Automations/Snapshots — отдельные решения
   после стабилизации этих возможностей.

Основные первоисточники: `desktop/Hub.Desktop/OpenCode/OpenCodeAssistantRuntime.cs`,
`desktop/Hub.AgentIsolation/OpenCodeApiPolicy.cs`, `OpenCodeApiResponseProjection.cs`,
`OpenCodePipeBroker.Api.cs`, `OpenCodePipeBroker.Egress.cs`, патчи pipe-shim `0001`/`0002`;
upstream `core/src/session.ts`, `core/src/plugin/agent.ts`, `core/src/tool/plugin/`,
`core/src/config/plugin/skill.ts`, `core/src/automation.ts`, `core/src/snapshot.ts`,
`core/src/git.ts` и `app/src/session/requests/question-controller.ts`.

---

## Ревизия модели: «запретить всё» против штатного OpenCode в AppContainer (2026-12-02)

### Две модели

**Модель A (текущая):** deny-all + точечные разрешения. Shim загружает OpenCode в
«workerd»-режиме без локальной execution plane. API Policy перечисляет разрешённые
endpoint'ы, SSE-проектор перечисляет разрешённые события, permission-конфиг запрещает
большинство tool actions.

**Модель B (целевая):** штатный OpenCode внутри существующего AppContainer. Защита
сосредоточена на реальных границах: файловая система (ACL AppContainer), сеть (egress
Broker), запуск процессов (restricted spawner), секреты (host-side инъекция гранта),
принадлежность сессий (Broker), корпоративные права (Gateway).

### Ключевой довод по угрозам

Агент внутри песочницы (модель, в том числе prompt-injected) **не использует HTTP API** —
он уже внутри сервера и исполняет tools напрямую. Поэтому API Policy не является границей
безопасности для тех возможностей, которыми агент и так обладает. API Policy ограничивает
только renderer и пользователя, чьи возможности — подмножество возможностей модели
(сотрудник может попросить модель сделать то же самое). Реальные границы для внутрипесочного
противника — только AppContainer (FS), spawner (процессы), egress (сеть), отсутствие
секретов в песочнице.

Отсюда — классификация ограничений.

### Границы, которые являются реальными и сохраняются

| Контроль | Угроза | Почему не дубль |
| --- | --- | --- |
| AppContainer + ACL + Job Object | Чтение чужих файлов, повышение привилегий, утечка процессов | Единственная FS-граница; ничем не заменяется |
| Restricted spawner (только pinned argv) | Произвольный shell/код в обход permission | Единственная process-граница; permission — UX, не барьер |
| Отсутствие PTY-binary в runtime | PTY как обход spawner | Дубль spawner'а, но zero-cost; оставить как defense-in-depth |
| Broker egress exact-URI + инъекция гранта | Неконтролируемая сеть, кража секретов, SSRF | Единственная network/secret-граница |
| Session-family ownership в Broker | Confused deputy: renderer обращается к чужой/чуждой сессии | Единственный контроль принадлежности; не дублируется |
| Лимиты размеров/времени в Broker | Истощение памяти/диска host-процесса | Гигиена ресурсов, не дубль |
| Gateway: auth, модели, квоты, аудит | Корпоративные права и расход | Единственная corporate-граница |
| Запрет plugin/credential/integration/provider-write API | Установка кода, управление секретами, новый egress | Эти возможности вне плоскости агента; без API-запрета renderer получил бы то, чего нет даже у модели. Не дубль |
| Запрет shell/PTY tool-permission | Произвольный shell — корпоративная политика | Дубль spawner'а, но fail-closed по defence-in-depth; оставить |
| Запрет external_directory | Чужие файлы через lexical paths | Дубль AppContainer ACL, но дешёвый и явный; оставить как вторую линию |

### Избыточные или контрпродуктивные ограничения Model A

| Контроль | Почему избыточен/вреден | Решение |
| --- | --- | --- |
| «workerd» no-local execution plane в shim | Ломает штатные read/edit/write/search/skills/snapshots. Не является FS-границей: доступ к файлам уже определяет ACL AppContainer, а не деградация драйвера | Заменить настоящим local driver внутри workspace; spawn при этом остаётся restricted |
| Запрет read/grep/glob в permission | Был добавлен только чтобы скрыть сломанные no-local инструменты. При local driver инструменты штатные и нужны Explore | Убрать; проверка — E2E в workspace, отказ вне workspace |
| Запрет question в permission + узкая валидация форм | Чисто in-process UX, не crossing границы | Разрешить; Broker валидирует shape/размер ответа как API-гигиену, kind не ограничивает |
| Запрет subagent, disabled General/Explore, depth=0 | In-process orchestration; наследование прав штатное. Опасность — только ресурсы (глубина/параллелизм/токены) | Разрешить с ресурсными лимитами; upstream permission inheritance + parent-depth; негативный E2E на эскалацию |
| Запрет edit в permission | Workspace уже ограничен ACL. «Не перезаписывать оригиналы» — продуктовая политика копий, реализуется prompt/copy-layout, а не запретом редактора | Разрешить edit в workspace; input/ защитить read-only ACL или копиями — это FS-граница, не permission |
| automations=false, snapshots=false в config | Config-флаги дублируют то, что уже решают границы: shell-actions automation fail-closed через shell-permission; snapshots падают без git-spawn | Решать по фактам эксперимента: prompt-automations штатны; snapshots требуют pinned git.exe — отдельное решение о spawn-allowlist |
| SSE allowlist по типам событий | Не граница: те же данные доступны через GET API того же пользователя. Реальная роль — структурная валидация и owner-фильтр | Расширить до полного штатного набора 2.4.3, сохранив owner-фильтр, размеры, UTF-8/JSON-валидацию |
| Endpoint allowlist для чтения собственных сессий/сообщений/form/skill/catalog | Renderer читает только своё; агент имеет больше. Запрет ничего не защищает, ломая штатный GUI | Сохранить denied только для server-global мутаций (plugin/credential/integration/provider-write/config-write) и shell-семейства; остальное — штатный API |
| Запрет webfetch/websearch в permission | Запрет не реализует цель «через Gateway», а просто отключает функцию | Заменить маршрутизацией: egress-правило на Gateway-прокси endpoint'ы (их нужно создать), tool остаётся штатным |
| Дублированная валидация в DesktopBridgeHost и Broker | Один и тот же OpenCodeApiPolicy вызывается дважды — не расходящиеся списки, но двойная стоимость сопровождения | Оставить один авторитетный gate в Broker; в Desktop — только ранний UX-отказ без полного парсинга либо ничего |

### Что требует новых граничных механизмов (не ограничений)

1. **webfetch/websearch через Gateway** — нужны два pinned endpoint'а в assistant gateway
   (fetch с проверкой назначения/redirect/размера/MIME и search через утверждённого
   провайдера с квотой) + egress-правила exact-URI + перенаправление tools на них.
   Перенаправление без патча upstream: штатный механизм — plugins в upstream заменяют
   websearch-провайдера, но plugins запрещены; оценить config-механизм выбора провайдера
   либо pinned plugin, встроенный в sealed kit (не пользовательский).
2. **grep/glob** — ripgrep при `environment.local` использует встроенный rg-binary и
   `environment.spawner.spawn`. Нужен pinned rg.exe в sealed runtime и запись в spawner
   allowlist — тот же механизм, что Hub.AgentTools.exe. Альтернатива: upstream fallback
   без rg — проверить экспериментально.
3. **snapshots** — git.ts использует AppProcess → spawn git.exe. Решение о pinned git.exe
   (read-only операции capture/diff) отдельно; restore — только после оценки рисков.
4. **skills** — встроенные skills вшиты в bundle. Пользовательские читаются из config/
   workspace-путей; утверждённый корпоративный набор — размещать в sealed runtime и
   подавать через config path, не давая workspace-подмены выше по приоритету.

### План эксперимента (доказательство модели B)

1. Вариант shim с настоящим local driver (spawn по-прежнему restricted) — измерить,
   что из read/edit/write/question/subagent/skills/search работает штатно в workspace
   и что отклоняется вне workspace (негативные тесты ACL).
2. Матрица «функция × граница»: для каждой восстановленной функции указать, какая
   граница защищает её misuse, и негативный тест, доказывающий границу.
3. Только после зелёной матрицы — снятие соответствующих permission/config/API/SSE
   ограничений одним согласованным изменением, а не точечно.

## Lexical containment security analysis (2026-12-02, Model B)

### Mechanism inventory (evidence: upstream filesystem.ts, AppContainerDirectorySecurity.cs)

1. `FileSystem.read` always enforces lexical containment: resolve + FSUtil.contains
   rejects traversal and absolute/UNC injection before any I/O. With environment.local
   false, symlink canonicalization is skipped - upstream documents this as correct when
   isolation lives at the sandbox boundary.
2. `FileSystem.write` is NOT confined even in stock upstream (staging use case). Write
   containment therefore rests entirely on the AppContainer ACL and tool-level permission
   checks, never on the filesystem service - in ANY environment composition, including
   stock local:true.
3. Runtime tree: sealed read-execute for the package SID, recursively validated free of
   reparse points at seal time (ValidateNoReparsePoints).
4. Profile root: ACL protected, inheritance broken, only package SID + creating user.
5. Workspace: package SID granted Modify; created empty per session.

### Vector-by-vector verdict

- `../` traversal, absolute paths, UNC `\\?\`/`\\.\`: rejected lexically under win32 host
  path rules. posix rules would mis-handle these - one more reason win32 is mandatory
  (independently proven by the MCP bisect).
- Junction/reparse inside workspace pointing outside: lexical check passes, the OS
  follows the reparse point. This is THE residual gap vs stock realpath canonicalization.
  Mitigations: (a) junction creation needs a write+execute primitive the agent does not
  have - shell denied, write/edit tools create regular files only, zip transfer cannot
  carry reparse points; (b) the target object must still pass the AppContainer access
  check - user-private files outside the package are inaccessible regardless of the path
  taken; (c) runtime tree itself is reparse-free by validation.
- Hardlinks: same ACL boundary; creating one needs an execution primitive the agent lacks.
- World-readable host objects via a junction: the open question. Whether Everyone-ACEs
  apply to AppContainer tokens without ALL APPLICATION PACKAGES must be established
  EMPIRICALLY, not from documentation - see test plan below. If yes, sensitive corporate
  trees must not be world-readable regardless of the agent model.
- TOCTOU: single writer per session workspace; broker owns lifecycle. Residual risk low.
- Write outside workspace: ACL-confined. ProgramData/Public world-writable subdirs are a
  residual write surface; impact limited to non-private locations.

### Required empirical proof (next session, harness exists)

1. Probe process (bun.exe + script) inside the AppContainer:
   a. read user-private file directly and through a preplanted junction -> expect denial
   b. read world-readable system file directly and through junction -> record behavior
   c. traversal/UNC/absolute inputs against FileSystem API -> expect NotFound
   d. write to workspace (allow), ProgramData, Public, user profile (deny expected)
2. Preplanted junction must be created by the broker-side test code before sealing, since
   the agent itself cannot create one - this is the worst-case posture.

Verdict so far: lexical containment is sound against path manipulation; reparse-point
chase is bounded by ACL for private data; the Everyone-semantics question is the one
open empirical item.
