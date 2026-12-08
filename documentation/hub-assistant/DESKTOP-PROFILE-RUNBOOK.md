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
- Сразу после появления composer вставить уникальный маркер. Пока он заблокирован, проверить Enter, доступность текста и отсутствие prompt/session POST; в состоянии готовности нажать Enter или кнопку **ровно один раз**. Не посылать повторно при задержке ответа. Сверить один видимый user turn и один ожидаемый assistant reply, один prompt POST и один tool-bearing mock request. Вызов title generation без tool catalog — отдельная нормальная операция, не дубль отправки.
- Faults: задержать только ответ `/api/model` на уровне QA iframe, проверить сохранность текста, вставку синтетического документа / PNG и разблокирование после доставки каталога. Сымитировать конечный HTTP 503 и settled HTTP 200 без модели; проверить различимые состояния, сохранность черновика, явный retry **каталога**, отсутствие автосабмита и последующую ручную отправку. Это интерфейсная инъекция; реальный server activation timeout и cancellation проверяются на HTTP route seam ниже. Прерывание навигацией, недоступность session binding и переключение с администратора на fixture пользователя без прав проверяются независимо.
- Сохранить `input-hashes.json`, `runs.jsonl`, `summary.json`, `browser.json` и `desktop-timing.jsonl`. `profiles/`, fixture DB, Desktop/backend logs и payload остаются локальными; наружу помещать только проверенные агрегаты. Отдельно указать число запусков с реально наблюдавшейся блокировкой до readiness, число неожиданных 200 пустых каталогов, полный список fault outcomes. p50/p95 считать на успешных запусках с явно указанным `n`; все неуспешные запуски входят в знаменатель acceptance. `openToReadyMs` — от клика до enabled у кнопки с непустым черновиком; `sendToResponseMs` — от ручной активации до видимого synthetic reply. Не смешивать с time-to-composer и timing исторического mock с инструментами. Для отдельного startup/cleanup resource-прогона включить `--sample-interval 1`; sampler пишет только своё дерево в `processes.jsonl`, без путей и аргументов. Не включать sampler для сравнения latency с запусками, где он был выключен.
- HTTP seam: в отдельном upstream checkout пина 2.4.3 применить shim patch chain и выполнить из `packages/server` `bun test test/provider.test.ts test/model.test.ts`. Проверки не заменяют WebView2. Каталоги при этом не опрашиваются приложением в цикле; ожидания в QA runner — только наблюдение.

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
