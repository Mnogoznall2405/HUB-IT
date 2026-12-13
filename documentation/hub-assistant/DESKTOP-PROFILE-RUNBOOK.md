# Assistant QA и Windows VM

## Изоляция

- Нужен интерактивный Windows-сеанс, WebView2, отдельная QA-учётка ОС, Python с `psutil` и зависимостями существующего локального E2E backend, Node и локальные пакеты Vite/Playwright. В разработке не трогать системный MSI, `.env`, реестр, рабочие службы или production. В отдельной VM использовать только синтетические файлы и запросы; не соединять её с рабочими БД/AD FS. По возможности закрыть egress VM, оставив loopback.
- Использовать свежий checkout без `.env` и без production frontend build. Собирать оптимизированный **PerfBench** из того же исходника и отдельно подготовить runtime и GUI по pinned manifests (`desktop/build-assistant-kit.ps1`, либо локальные shim/GUI build scripts). Одинаковые kit/manifest bytes и происхождение фиксировать для всей серии. Не обходить проверку подписей/ACL. Если точный Release нельзя присоединить к тестовому origin штатной утверждённой сборкой, не перенаправлять его; пометить Release-only сценарий недоступным.
- Собрать портал в отдельную директорию из QA worktree без production-конфигурации. Vite `--outDir` должен быть отдельным/новым; запуск матрицы не собирает портал и не пишет в исходную директорию frontend build. Не переносить установленный пользовательский WebView profile или реальные токены.
- Все fixture listeners используют `127.0.0.1`: backend `18081`, frontend `15181`, mock `18199`, CDP `19447`. Сценарии прекращаются при занятых портах, не останавливают чужие процессы и не включают host-wide telemetry. CDP подключается только к потомку запущенного QA Desktop.

## Матрица

В выделенном QA checkout установить тестовые пароли из документации `WEB-itinvent/frontend/e2e/stack/local_backend.py` через переменные процесса `HUB_QA_SYNTHETIC_ADMIN_PASSWORD` и `HUB_QA_SYNTHETIC_OPERATOR_PASSWORD` (только fixture, не CLI). Создать пустой короткий каталог результатов, чтобы общий путь профиля оставался коротким. Пример, где `$Repo` — абсолютный QA checkout, `$PerfBench`, `$Runtime`, `$Gui`, `$Portal`, `$Vite`, `$Playwright` и `$Evidence` — абсолютные пути существующих локальных артефактов:

```powershell
python "$Repo/scripts/perf/run_assistant_readiness.py" `
  --repo "$Repo" --desktop "$PerfBench" `
  --artifact-root "$Runtime" --gui-public "$Gui" `
  --frontend-dist "$Portal" --vite-entry "$Vite" --playwright-module "$Playwright" `
  --out "$Evidence" --pairs 30 --faults --stop-on-failure
```

`--artifact-root` содержит `runtime/` и лежит под checkout с проверяемым `desktop/opencode-shim/artifact-manifest.json`. `$Gui` — public root с `opencode-gui/index.html` (вывод GUI preview build размещать в подкаталоге `opencode-gui`); `$Vite` — `vite/bin/vite.js`; `$Playwright` — путь к пакету `playwright`. Первый прогон: `--pairs 1 --stop-on-failure`; отдельно `--pairs 0 --faults --stop-on-failure`. Не заменять неудачные прогоны успешными, сохранять оба результата. Перед повторным большим прогоном сверить input hashes и свободное место.

- Fresh: новый browser profile и assistant workspace, вход через форму один раз с проверкой `/auth/me` на fixture user. Resume: тот же профиль и durable диалог при новом процессе Desktop, без повторного login POST. Это **fresh profile**, не отключение OS file cache. В каждой паре способы отправки чередуются.
- Для обычного диалога, документа и напоминания `tabsOnExit.activeSaved` должен подтвердить сохранение вкладки с ID открытой беседы, а `initialTabs.activeSaved` — её восстановление. В отчёт попадают только признаки, не сами ID. Если исходный ответ не появляется автоматически, `restoreFallback` и снимок сохраняются для диагностики. Переход из боковой панели не засчитывается как восстановление.
- Сразу после появления composer вставить уникальный маркер. Пока он заблокирован, проверить Enter, доступность текста и отсутствие prompt/session POST; в состоянии готовности нажать Enter или кнопку **ровно один раз**. Не посылать повторно при задержке ответа. Сверить один видимый user turn и один ожидаемый assistant reply, один prompt POST и один tool-bearing mock request. Вызов title generation без tool catalog — отдельная нормальная операция, не дубль отправки.
- Faults: задержать только ответ `/api/model` на уровне QA iframe, проверить сохранность текста, вставку синтетического документа / PNG и разблокирование после доставки каталога. Сымитировать конечный HTTP 503 и settled HTTP 200 без модели; проверить различимые состояния, сохранность черновика, явный retry **каталога**, отсутствие автосабмита и последующую ручную отправку. Это интерфейсная инъекция; реальный server activation timeout и cancellation проверяются на HTTP route seam ниже. Прерывание навигацией, недоступность session binding и переключение с администратора на fixture пользователя без прав проверяются независимо.
- Сохранить `input-hashes.json`, `runs.jsonl`, `summary.json`, `browser.json` и `desktop-timing.jsonl`. `profiles/`, fixture DB, Desktop/backend logs и payload остаются локальными; наружу помещать только проверенные агрегаты. Отдельно указать число запусков с реально наблюдавшейся блокировкой до readiness, число неожиданных 200 пустых каталогов, полный список fault outcomes. p50/p95 считать на успешных запусках с явно указанным `n`; все неуспешные запуски входят в знаменатель acceptance. `openToReadyMs` — от клика до enabled у кнопки с непустым черновиком; `sendToResponseMs` — от ручной активации до видимого synthetic reply. Не смешивать с time-to-composer и timing исторического mock с инструментами. Для отдельного startup/cleanup resource-прогона включить `--sample-interval 1`; sampler пишет только своё дерево в `processes.jsonl`, без путей и аргументов. Не включать sampler для сравнения latency с запусками, где он был выключен.
- HTTP seam: в отдельном upstream checkout пина 2.4.3 применить shim patch chain и выполнить из `packages/server` `bun test test/provider.test.ts test/model.test.ts`. Проверки не заменяют WebView2. Каталоги при этом не опрашиваются приложением в цикле; ожидания в QA runner — только наблюдение.

## Повторное открытие в одном окне

К параметрам путей из матрицы добавьте `--pairs 0 --cycles 20` вместо пар и сценариев ошибок.
Это один процесс PerfBench, одно синтетическое поручение и 20 переходов на главную и обратно.
На каждом возврате проверяются тот же маршрут беседы, исходный вопрос и ответ без повторной
отправки. В `browser.json` сохраняются границы каждого цикла в миллисекундах UTC без текста беседы.
`runs.jsonl` содержит `teardown.checks`: в активном окне ожидаются по одному Bun и AgentTools,
в последние 1,5 секунды пятисекундной паузы вне ассистента не должно оставаться ни одного из них
или процесса обработки документов. Для каждого окна нужны минимум две выборки с тем же процессом
Desktop. Тест измеряет переключение страниц, а не установку Release, запуск с нуля или сон Windows.

Активное окно — три секунды начиная через 1,5 секунды после восстановления ответа: история
может появиться раньше AgentTools. Повторные экземпляры рабочих процессов проверяются
на всём интервале перехода. Для диагностического прогона добавьте `--cycles-gc`: только
на главной QA-стенда CDP снимает `beforeGc` и `afterGc` для рендерера портала. Не объединяйте
эти результаты с обычной серией. Освобождайте `ElementHandle` сразу после `contentFrame()`:
иначе сам Playwright удерживает удалённые iframe и искажает счётчики DOM и обработчиков.

## Бланк Word в WebView2

Для двух запусков без обычной матрицы используйте те же параметры путей и
`--pairs 0 --documents` вместо `--pairs 30 --faults`. Для проверки обычного
диалога и документа в разных профилях — `--pairs 1 --documents`.
Нужен заново собранный PerfBench с изолированным экспортом в
`profiles/documents/desktop/QA-Documents/HUB Assistant`. В режиме PerfBench
не регистрируются системные уведомления, пункты меню Проводника и ярлык «Отправить».

1. На первом запуске сотрудник через клавиатуру выбирает опубликованный тестовый
   `Приказ.docx` и подтверждает передачу. После `docs_inspect_template` появляется
   штатный вопрос. Выбор «Снабжение» позволяет продолжить заполнение.
2. В рабочей области создаются `report.docx` и `final-report.docx`. В ответе должна
   появиться только карточка второго файла. Проверяются исходные байты бланка,
   заполненные поля и строка таблицы в DOCX, совпадение экспорта с результатом.
3. Новый процесс с прежним профилем открывает диалог и повторно сохраняет файл.
   Требуются `verifiedCopy`, `noRewrite`, `noNewModelRequests` в `runs.jsonl`:
   одна копия, неизменные SHA-256 и время записи, без новых обращений к модели.

Снимки `question.png` и `final-card.png` содержат только тестовую беседу и остаются
в локальной папке `01-fresh-documents`. Это реальные WebView2, OpenCode, брокер и
инструменты документов, но не установка MSI и не оценка выбора инструментов:
ответы модели задаёт `assistant_readiness_mock.py` на loopback.

### Проверка отправки сохранённого документа

`--pairs 0 --document-delivery` включает `--documents`, локальный обработчик
«Моих файлов», тестовую беседу двух пользователей SQLite и приёмник почты
вместо Exchange. Используйте только изолированный стенд, описанный выше.

1. В WebView2 сохранить итоговую копию в «Мои файлы» без ручного выбора файла.
   Проверить завершение загрузки и статус `ready` у того же ID.
2. В поручении указать «Отправь документ на office@example.com. Тема: Приказ.
   Текст: Проверьте заполненный приказ.». Проверить предложенные поля, отсутствие
   отправки и затем заменить адрес на адрес с зарезервированным доменом `.test`. После 422
   проверить фокус, сохранение темы и текста, исправить адрес. В карточке
   сверить адресата, тему, текст, имя и отпечаток вложения. До подтверждения
   приёмник пуст, программный клик не отправляет письмо.
3. Отдельно выбрать личную беседу и подтвердить отправку в чат. До этого
   сообщения нет. Оба черновика должны ссылаться на один ID и SHA-256.
   Сверить байты почтового вложения и SHA-256 скачанного файла чата с DOCX.
4. После перезапуска ещё раз проверить одну копию, одно письмо, одно сообщение,
   `verifiedCopy`, `verifiedMail`, `browser.verifiedChat`, `noRewrite` и
   `noNewModelRequests` в `runs.jsonl`. На первом запуске требуются
   `browser.mailPrefilled`, `browser.addressCorrected`, `browser.pendingBeforeConfirm`
   и `browser.mailConfirmed`. Снимки `document-mail-prefill.png`, `document-mail-review.png`
   и `document-chat-review.png` находятся в `01-fresh-documents`.

Подсказка для письма берётся из единственного пользовательского поручения в
завершённом ходе, содержащем нужный результат. Это локальное чтение максимум
32 сообщений (512 КиБ, 3 с) при открытии формы. При неоднозначности, неполном
ходе или старом клиенте без `receiptId` поля заполняют вручную. Ответ модели не
определяет адресата. Проверяется доставка только по исправленному адресу в
локальный приёмник, не в Exchange. Получателя чата сотрудник выбирает вручную.

Дополнительные режимы `--pairs 0 --document-delivery` (каждый в новом профиле):

- `--document-recipient surname`: «Отправь документ Орловой». В тестовый справочник
  уходит только `q=орлова`; в форме должны появиться имя и адрес единственного совпадения.
- `--document-recipient namesakes`: «Отправь документ Иванову». До выбора одного из двух
  сотрудников «Кому» пусто. Выбрать второго клавишей Enter, проверить фокус и
  `browser.recipientChosen`. Снимок выбора — `document-mail-namesakes.png`.
- Без параметра используется явный адрес без обращения к справочнику. Для обоих
  вариантов с фамилией проверить `browser.directoryMatch`, затем те же исправление адреса,
  подтверждение, содержимое вложений и отсутствие повторной доставки после перезапуска.

При `--sample-interval 1 --soak-seconds 15` для каждого процесса тестового дерева пишутся
`private` (выделенная частная память), `rss` и `uss` (уникальные резидентные страницы по
psutil). Сначала суммировать процессы одного замера. Отсутствующий `uss` не считать нулём.
Не смешивать USS с `WorkingSetPrivate` из WMI или временем запуска без сэмплера.

## Напоминание после закрытия Desktop

В команде матрицы используйте `--pairs 0 --reminder` без `--soak-seconds`.
Нужны актуальные PerfBench и GUI с патчем `0020-hub-reminder-origin.patch`.
Для общей проверки чата, документов и напоминания — `--pairs 2 --documents --reminder`.
У каждого сценария свой профиль. Проверка напоминания запускает Desktop трижды:

1. `enter`: отправить поручение через обычное поле ввода. Тестовая модель вызывает
   `automation.list`, затем `automation.create` для разового `at` через 20 секунд
   (`Europe/Moscow`). До срока Desktop должен завершиться, таймер — остаться `active`
   с нулём запусков. Сценарий ждёт наступления срока, не меняя часы и базу.
2. `deliver`: открыть прежний диалог. В `runs.jsonl` требуются `sameOrigin`,
   `sameDeadline`, `runs: 1`, `notices: 1`, `done` и `fired` либо `late`.
   Время в заголовке отображается в локальном часовом поясе, сравнивается сам
   момент времени. Исходное поручение не должно получить отметку таймера.
3. `reopen`: проверить `sameDelivery` и `noNewModelRequests`. Идентификаторы
   сообщения планировщика и ответа не меняются. Снимки `reminder.png` и
   `reminder-320.png` находятся в `01-resume-reminder` и `02-resume-reminder`.

После каждого выхода проверяются отсутствие дочерних процессов, свободный порт CDP,
`leaseReleased` и `onlyTimerTools`. Последние два признака читаются из локальной
SQLite только после остановки Desktop. Если `leaseReleased: false`, не удаляйте
блокировку вручную: это сбой штатного завершения. Если открылся пустой диалог,
сверьте `tabsOnExit`, `initialTabs`, `restoreFallback` и снимок `restore-fallback.png`.
Не публикуйте профили или содержимое базы.

Доставка происходит после запуска ассистента, а не в закрытом приложении.
Сценарий не проверяет сон Windows, установленный MSI и выбор инструментов живой моделью.

## Ресурсы и сравнение

1. Записать stable Windows build, WebView2 version, pin Bun/OpenCode, manifest hashes, CPU count, флаг OCR, разрешённый egress и сценарий. Не смешивать startup, portal idle, assistant idle, busy ответ, wake/resume и post-close. Тайминг — монотонные часы процесса; для межпроцессной корреляции записать UTC + PID и creation time на границе.
2. На выделенной VM повторить сценарии: по 60 с portal idle и assistant idle после стабилизации, 20+20 минут soak после unmount с наблюдением маршрута/активации, 10 и 100 реплик, OCR on/off, один/два OCR, изображение против текста, сравнимый отменённый запрос. На каждую ветку — одинаковое число холодных и повторных входов, одинаковый synthetic prompt и мок. Из исходных измерений вычитать только сравнимые фазы.
3. Для stage decomposition нужны отдельные start/end: manifest lookup/hash, AppContainer create, outer runtime copy/seal, OCR scratch create/copy/verify, relay Init → event connected, GUI navigation → composer, каталог GET start/end + `200` count, valid selection, MCP initialize/tools/list, prompt post → first response. Не изменять Release код ради трассы; использовать временную PerfBench сборку/VM с целевыми отметками длительности и счётчиками файлов/байтов, без путей внутри payload. Когда нет маркера, записать «не измерено», а не оценивать его вычитанием из общего времени.
4. Сэмплировать только свою ветку процессов, связывая PID с creation time. Private bytes, working set, CPU core-seconds, handles, и логические process I/O — доступные счётчики; P95 короткоживущего OCR по 1 Гц ненадёжен. PID брокера совпадает с WPF; поток Photon — часть Bun. В отдельной VM Windows Performance Recorder/WPA могут атрибутировать file/disk, GPU engines, объёмы TCP и стеки к этим PID. Не запускать WPR/ETW или пакетный capture на общей машине. Одно RDP наблюдение 0% GPU не является доказательством.
5. A/B с **чистым upstream** на том же commit/Bun: запускать loopback `opencode serve` с отдельным homedir/workspace и конфигом одного локального OpenAI-compatible провайдера и одного инструмента; отключить внешние auto-connect/download в изолированной VM. Тот же mock и той же длины диалоги, затем отдельно повторить с тем же Document MCP. Раздельно сравнивать runtime/SDK и GUI; upstream native/window shell не равен HUB WPF. Записать разницу catalog semantics (ранний пустой снимок у upstream — ожидаемый), число запросов/событий, activation latency, first valid model и load averages. До такой пары численные дельты с upstream не заявлять.

## Что остаётся вне общей машины

Exact Release minimize-to-taskbar/tray, сон/возобновление, GPU/VRAM attribution, физический диск, полный per-process network-byte budget, чистый upstream A/B и длинные активные диалоги. Для Release допускается только штатная QA сборка с разрешённым origin или иной утверждённый release validation surface; никаких переопределений production URL/egress. Текущие достоверные замеры и ограничения разнесены в [baseline](DESKTOP-PROFILE-BASELINE.md).

## Startup UX: раздельные метрики и запись запуска

`scripts/perf/run_assistant_startup_ux.py` поднимает тот же loopback-стенд, что и readiness-матрица (PerfBench, синтетические пользователи, mock-модель), и на каждую пару fresh/resume пишет `startup.json`, кадры CDP screencast (`frames/`) и, если импортируется `imageio-ffmpeg` (только dev-окружение, не зависимость репозитория), `startup.mp4`. Короткий `--out` обязателен: путь профиля AppContainer копирует runtime, и длинный путь ломает copy/seal (`opencode_bind_copy_seal_error`). Перед запуском нужно не меньше ~2 ГиБ свободного места на системном диске.

```powershell
$env:HUB_QA_SYNTHETIC_ADMIN_PASSWORD = '<fixture password из e2e/stack/local_backend.py>'
python scripts/perf/run_assistant_startup_ux.py --repo $Repo --desktop $PerfBench --artifact-root $Runtime `
  --gui-public $Gui --frontend-dist $Portal --vite-entry $Vite --playwright-module $Playwright `
  --out C:\Temp\sux --label after --pairs 5 --video
```

Все значения в мс от клика по пункту «HUB Assistant»; часы общие (epoch ms документа портала, документа GUI и screencast).

| Метрика | Поле | Что означает |
|---|---|---|
| time to first paint | `productMarksMs.first-paint` | первый кадр маршрута `/ai-agent` (два `requestAnimationFrame` после mount) |
| time to visible assistant shell | `hostShell`; для stock GUI — `guiRendered`/`guiComposerMounted` | видна startup-поверхность HUB; затем отрисован первый stock composer (`gui-shell`) |
| time to interactive composer | `hostComposer`; stock — `guiComposerEditable` | поле принимает ввод: черновик на поверхности, затем stock composer |
| time to runtime ready | `runtimeBound` | native `opencode.openResult` со статусом `bound` |
| time to send ready | `guiSendEnabled` | у stock composer есть текст, отправка разрешена (каталог готов) |
| time to first response | `firstResponseMs` | от Enter до видимого ответа mock-модели |

Probe печатает текст в первую доступную для ввода поверхность и проверяет, что в stock composer он оказался ровно один раз (`composerTextAfterHandoff: exact`). Для сравнения со штатным OpenCode Desktop той же версии нужен его packaged build с изолированным `OPENCODE_DESKTOP_TEST_ROOT`. CDP в release-канале выключен (`debuggingSwitches`), поэтому сравнивается запись окна и main-process marks из его лога (`visible`, `service.ready`), а не DOM-маркеры. Точки старта разные: у HUB это клик по разделу при уже запущенном Desktop, у upstream — запуск приложения.
