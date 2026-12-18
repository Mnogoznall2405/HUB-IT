## FE-0290 [Low/Confirmed (код)] Statistics: немедленный revokeObjectURL после anchor.click() при экспорте Excel
file: WEB-itinvent/frontend/src/pages/Statistics.jsx | lines: 324-331 (нет задержки, у useTransferActJob:147-148 — 60 с)
evidence: статическая проверка по file:line (цикл 11, агент Computers/Transfer/DLP)

## FE-0291 [Low/Confirmed (код)] ItObjects: loadFree в диалоге мониторинг-устройств без abort/seq — stale список
file: WEB-itinvent/frontend/src/components/itObjects/ObjectMonitoringDevicesDialog.jsx | lines: 24-38
evidence: статическая проверка по file:line (цикл 11, агент Computers/Transfer/DLP)

## FE-0292 [Low/Confirmed (код)] ItObjects: тихий провал загрузки филиалов в диалоге создания → объект создаётся без привязки
file: WEB-itinvent/frontend/src/components/itObjects/ObjectCreateDialog.jsx | lines: 22-24: catch→setBranches([])
evidence: статическая проверка по file:line (цикл 11, агент Computers/Transfer/DLP)

## FE-0293 [Low/Confirmed (код)] Database: unhandled rejection при провале копирования расхождений
file: WEB-itinvent/frontend/src/pages/database/useDiscrepanciesCopy.js | lines: 55-64 + lib/clipboard.js:28: handleCopy без try/catch
evidence: статическая проверка по file:line (цикл 11, агент Computers/Transfer/DLP)

## FE-0294 [Low/Confirmed (код)] Database: список ошибок перемещения обрезан до 5 без пометки «и ещё N»
file: WEB-itinvent/frontend/src/pages/database/TransferActionContent.jsx | lines: 344: result.failed.slice(0,5)
evidence: статическая проверка по file:line (цикл 11, агент Computers/Transfer/DLP)

## FE-0295 [Low/Confirmed (код)] Database: ошибка поиска принтеров неотличима от «не найдено»
file: WEB-itinvent/frontend/src/pages/database/useConsumableQrPrinterPicker.js | lines: 161-163: catch→setSearchResults([])
evidence: статическая проверка по file:line (цикл 11, агент Computers/Transfer/DLP)

## FE-0296 [Low/Confirmed (код)] DLP: «Обновить»/«Актуальный отчёт» без busy-guard — дубли запросов/отчётов
file: WEB-itinvent/frontend/src/pages/FileEgress.jsx | lines: 163-178,253-262,308
evidence: статическая проверка по file:line (цикл 11, агент Computers/Transfer/DLP)

## FE-0297 [Low/Confirmed (код)] DLP: тихий провал загрузки скриншота браузерного визита
file: WEB-itinvent/frontend/src/components/dlp/BrowserVisitsPanel.jsx | lines: 205-206: catch{setUrl("")}
evidence: статическая проверка по file:line (цикл 11, агент Computers/Transfer/DLP)

## FE-0298 [Low/Confirmed (код)] DLP: строки таблицы хостов/доменов доступны только мышью (без tabIndex/onKeyDown)
file: WEB-itinvent/frontend/src/components/dlp/DlpHostList.jsx | lines: 412-416 + BrowserVisitsPanel.jsx:629-635
evidence: статическая проверка по file:line (цикл 11, агент Computers/Transfer/DLP)

## FE-0299 [Low/Confirmed (код)] Statistics: setItems после cancelled в reloadRemaining — запись на размонтированном диалоге
file: WEB-itinvent/frontend/src/pages/statistics/PcRemainingDialog.jsx | lines: 82-90: .then пишет без проверки cancelled (есть только в catch/finally)
evidence: статическая проверка по file:line (цикл 11, агент Computers/Transfer/DLP)

## FE-0300 [Low/Suspected] DLP: список telegram/max-чатов обрезан limit=200 без индикатора
file: WEB-itinvent/frontend/src/pages/FileEgress.jsx | lines: 220-235
evidence: статическая проверка по file:line (цикл 11, агент Computers/Transfer/DLP)

## FE-0301 [Low/Suspected] Database: поиск получателя/сотрудника без AbortController + устаревшие options при ошибке
file: WEB-itinvent/frontend/src/pages/database/useTransferEmail.js | lines: 50-58 + useTransferFormState.js:129-144
evidence: статическая проверка по file:line (цикл 11, агент Computers/Transfer/DLP)

## FE-0302 [Low/Confirmed (код)] Database: экспорт оборудования без листа перемещений при падении prefetch — только console.warn
file: WEB-itinvent/frontend/src/pages/database/useEmployeeEquipmentExport.js | lines: 41-53
evidence: статическая проверка по file:line (цикл 11, агент Computers/Transfer/DLP)

## FE-0303 [Low/Suspected] Чат: groupActionBusy — единый слот на все действия группы; повторный запуск в одном кадре проходит
file: WEB-itinvent/frontend/src/components/chat/ChatContextPanel.jsx | lines: 1660,1931-1944: runGroupAction не проверяет busy перед стартом; кнопки disabled в UI, но два вызова до ре-рендера возможны
evidence: статическая проверка по file:line (цикл 11, ручная)

## FE-0304 [Low/Confirmed (код)] Чат: loadAddMembersUsers без seq-guard — устаревшие результаты поиска при быстром вводе
file: WEB-itinvent/frontend/src/components/chat/ChatContextPanel.jsx | lines: 1957-1967: getUsers без requestId/abort
evidence: статическая проверка по file:line (цикл 11, ручная)

## FE-0305 [Medium/Confirmed (код)] Database: crypto.randomUUID() без fallback — перенос в другую БД падает на HTTP-развёртывании
file: WEB-itinvent/frontend/src/pages/database/useDatabaseDbTransfer.js | lines: 58: crypto.randomUUID() внутри try — нет в не-secure context (HTTP IIS); useTransferActJob.js:32-37 имеет fallback — несогласованность
evidence: статическая проверка по file:line (цикл 11, агент Scan/Database)

## FE-0306 [Medium/Confirmed (код)] Database: storm-ретрай догрузки списка при падении эндпоинта — бесконечный поток запросов без backoff
file: WEB-itinvent/frontend/src/pages/database/useDatabaseEquipmentData.js | lines: 344-349,407-414: catch только console.error; nextEquipmentPage не сдвигается → sentinel пересоздаётся и вызывает onLoadMore снова
evidence: статическая проверка по file:line (цикл 11, агент Scan/Database)

## FE-0307 [Medium/Confirmed (код)] Database: тот же storm-ретрай для универсального поиска (осознанный механизм без предохранителя)
file: WEB-itinvent/frontend/src/pages/database/useDatabaseSearch.js | lines: 313-315: .catch(()=>{}) «next sentinel retries» без backoff/лимита/ошибки в UI
evidence: статическая проверка по file:line (цикл 11, агент Scan/Database)

## FE-0308 [Medium/Confirmed (код)] Database: метаданные (типы/статусы/филиалы) без generation-защиты — чужие справочники под новой БД
file: WEB-itinvent/frontend/src/pages/database/useDatabaseEquipmentData.js | lines: 168-232: setEquipmentTypes/Branches/Statuses без isCurrent; refreshCurrentDbData:430-441 проверяет generation только для fetchAllEquipment
evidence: статическая проверка по file:line (цикл 11, агент Scan/Database)

## FE-0309 [Medium/Confirmed (код)] Database: ошибка первичной загрузки проглатывается — пустая база без индикации
file: WEB-itinvent/frontend/src/pages/database/useDatabaseEquipmentData.js | lines: 416-418: fetchAllEquipment catch только console.error; состояния ошибки нет
evidence: статическая проверка по file:line (цикл 11, агент Scan/Database)

## FE-0310 [Medium/Confirmed (код)] Database: «недавние карточки» без scope-защиты — чужие карточки при смене БД
file: WEB-itinvent/frontend/src/pages/database/useDatabaseRecentCards.js | lines: 30-50,52-72,99-130: refreshRecentCards/touchRecentCard без requestId; список не чистится при dbName (в recentActs есть)
evidence: статическая проверка по file:line (цикл 11, агент Scan/Database)

## FE-0311 [Medium/Confirmed (код)] Database: смена БД без busy-guard + откат селекта к stale-значению при ошибке
file: WEB-itinvent/frontend/src/pages/database/useDatabaseSelection.js | lines: 79-99: параллельные switchDatabase → двойной database-changed-рефетч; catch откатывает к захваченному previousDbId
evidence: статическая проверка по file:line (цикл 11, агент Scan/Database)

## FE-0312 [Medium/Confirmed (код)] ScanCenter: ошибка observations кэшируется как «пусто» — ретрай навсегда заблокирован
file: WEB-itinvent/frontend/src/pages/scan-center/ScanCenterPage.jsx | lines: 1130,1148-1155: не-append ошибка пишет {total:0,items:[]}; входной dedupe по currentBucket блокирует повтор
evidence: статическая проверка по file:line (цикл 11, агент Scan/Database)

## FE-0313 [Low/Confirmed (код)] Database: transfer-job поллинг продолжается ~10 мин после unmount страницы
file: WEB-itinvent/frontend/src/pages/database/useTransferActJob.js | lines: 155-229,39-44: хук без useEffect; seq инвалидируется только reset/новым poll
evidence: статическая проверка по file:line (цикл 11, агент Scan/Database)

## FE-0314 [Low/Confirmed (код)] Database: setTimeout(300мс) setSelectedItems без cleanup — галочки на чужой контекст
file: WEB-itinvent/frontend/src/pages/database/useDatabaseWorkspaceIdentity.js | lines: 30-32
evidence: статическая проверка по file:line (цикл 11, агент Scan/Database)

## FE-0315 [Low/Confirmed (код)] Database: long-press таймер карточки без unmount-cleanup — «призрачное» выделение
file: WEB-itinvent/frontend/src/pages/database/ModernEquipmentCard.jsx | lines: 184-200: 500мс таймер не очищается
evidence: статическая проверка по file:line (цикл 11, агент Scan/Database)

## FE-0316 [Medium/Confirmed (код)] Database: мёртвый prefetch чанков диалогов — guard !allEquipment?.length всегда истинен
file: WEB-itinvent/frontend/src/pages/database/useDatabaseListController.js | lines: 154-168: allEquipment — grouped-объект, .length===undefined → import() никогда не выполняется
evidence: статическая проверка по file:line (цикл 11, агент Scan/Database)

## FE-0317 [Low/Confirmed (код)] ScanCenter: busyIncident/busyTaskAgent — одиночный слот без входного guard
file: WEB-itinvent/frontend/src/pages/scan-center/ScanCenterPage.jsx | lines: 1486-1508,1773-1823: finally первого снимает busy второго
evidence: статическая проверка по file:line (цикл 11, агент Scan/Database)

## FE-0318 [Low/Confirmed (код)] Scan: refreshFirstPage без AbortSignal — запросы наслаиваются на медленном бэкенде
file: WEB-itinvent/frontend/src/hooks/useScanIncidentInbox.js | lines: 121-152 vs 95-104 (loadFirstPage/loadMore с signal)
evidence: статическая проверка по file:line (цикл 11, агент Scan/Database)

## FE-0319 [Low/Confirmed (код)] ScanCenter: drawer-запросы (host incidents/runs) без abort — живут после закрытия
file: WEB-itinvent/frontend/src/pages/scan-center/ScanCenterPage.jsx | lines: 992-997,1034-1047,1090-1093 + scanIncidents.js:20-25 (getHostScanRuns без options)
evidence: статическая проверка по file:line (цикл 11, агент Scan/Database)

## FE-0320 [Low/Confirmed (код)] Database: загрузчики истории обслуживания без canceled-флага — чужая история при переоткрытии
file: WEB-itinvent/frontend/src/pages/database/useDatabaseMaintenanceData.js | lines: 86-141,162-197: loadWorkConsumables/loadCartridgeHistory и далее пишут после await
evidence: статическая проверка по file:line (цикл 11, агент Scan/Database)

## FE-0321 [Low/Confirmed (код)] Database: deep-link openLinkedConsumable без отмены — модалка не того deeplink
file: WEB-itinvent/frontend/src/pages/database/useConsumableCard.js | lines: 242-289
evidence: статическая проверка по file:line (цикл 11, агент Scan/Database)

## FE-0322 [Info/Confirmed (код)] Scan/UI: таймеры вспышек без cleanup (flash 120мс, pathCopied 1500мс)
file: WEB-itinvent/frontend/src/pages/scan-center/HostDrawer.jsx | lines: 192; QuickCameraDialog.jsx:71; IncidentsInboxSection.jsx:122
evidence: статическая проверка по file:line (цикл 11, агент Scan/Database)

## FE-0323 [Low/Suspected] API: getHostsFallbackFromIncidents молча усекает список хостов до incidentLimit (латентный)
file: WEB-itinvent/frontend/src/api/scanHosts.js | lines: 123-148: метод в проде не вызывается (только тесты) — латентный риск подключения
evidence: статическая проверка по file:line (цикл 11, агент Scan/Database)

## FE-0324 [Low/Suspected] Database: справочники departments/movements с limit 500/1000 — переполнение зависит от данных
file: WEB-itinvent/frontend/src/pages/database/useDatabaseLookups.js | lines: 28-39 + useTransferFormState.js
evidence: статическая проверка по file:line (цикл 11, агент Scan/Database)
