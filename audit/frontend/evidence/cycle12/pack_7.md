## FE-0249 [Low/Confirmed (код)] Аккаунт: confirm «Отключить ящик…» при фактическом удалении ящика
file: WEB-itinvent/frontend/src/pages/account/profile/ProfileTab.jsx | lines: 311-314: текст «Отключить», а deleteMailbox удаляет
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0250 [Low/Confirmed (код)] Аккаунт: мёртвая конфигурация adminOnlyFallback + test-only resolveAvailableSettingsTabs
file: WEB-itinvent/frontend/src/components/account/accountNavigationConfig.jsx | lines: 93,122,179-180; accountConstants.jsx:32
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0251 [Low/Confirmed (код)] Аккаунт: пакет пропусков подтверждений/гардов (avatar delete, mailbox busy, AiBalance threshold wipe, Enter-during-saving, syncFromAD, shared savingBotId, NaN fontScale)
file: WEB-itinvent/frontend/src/pages/account/profile/ProfileTab.jsx | lines: 150,282-307; AiBalanceCard.jsx:42-45,95; MyFilesAdminTab.jsx:58-60,88-95; DepartmentsTab.jsx:144-159; BotSettingsWorkspace.jsx:48+useAccountSectionData.js:925,955; AppearanceTab.jsx:63+useAccountSectionData.js:113
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0252 [Medium/Confirmed (runtime)] Database: горизонтальное переполнение ~400px при масштабе 200%
file: WEB-itinvent/frontend/src/pages/Database.jsx | lines: страница /database
evidence: runtime-замер локального стека (цикл 11)

## FE-0253 [Medium/Suspected] JS heap растёт при повторных переключениях страниц: 85→85→143MB за 3 раунда по 8 маршрутов
file: WEB-itinvent/frontend/src | lines: роутинг
evidence: runtime-замер локального стека (цикл 11)

## FE-0254 [Info/Confirmed (runtime)] hubit://open/dashboard protocol launch вызывает console-ошибку в обычном браузере
file: WEB-itinvent/frontend/src/lib/desktopProtocolHandoff.js | lines: запуск hubit:// при загрузке
evidence: runtime-замер локального стека (цикл 11)

## FE-0255 [Low/Confirmed (код)] Чат: revealMessage().then без .catch — unhandled rejection при падении поиска сообщения
file: WEB-itinvent/frontend/src/pages/chat/useChatActiveConversationLifecycleEffects.js | lines: 129: void revealMessage().then((found)=>...) без .catch
evidence: статическая проверка по file:line (цикл 11, ручная)

## FE-0256 [Low/Suspected] Voice: loadMeetings().then без .catch в эффекте фильтров
file: WEB-itinvent/frontend/src/pages/voice-video/VoiceVideoPage.jsx | lines: 495: .then((ok)=>{if(ok===true)loadExportCount()}) без catch
evidence: статическая проверка по file:line (цикл 11, ручная)

## FE-0257 [Low/Suspected] mobileOfflineCache: JSON.parse расшифрованного payload без обработки повреждённой записи
file: WEB-itinvent/frontend/src/lib/mobileOfflineCache.js | lines: 192: decryptPayload → JSON.parse без try
evidence: статическая проверка по file:line (цикл 11, ручная)

## FE-0258 [Low/Suspected] Чат: decodeTgsPayload JSON.parse без fallback — битый TGS-стикер
file: WEB-itinvent/frontend/src/components/chat/ChatStickerMedia.jsx | lines: 35: JSON.parse(strFromU8(jsonBytes))
evidence: статическая проверка по file:line (цикл 11, ручная)

## FE-0259 [High/Confirmed (код)] Construction-workspace: нет beforeunload — черновики недельной сводки теряются при F5/закрытии
file: WEB-itinvent/frontend/src/components/construction/ConstructionWorkWorkspace.jsx | lines: dirty/useConstructionWorkLeaveGuard(dirty||saving) без beforeunload; в Panel.jsx:163-168 и TaskCanvasWorkspace.jsx:342-350 он есть
evidence: статическая проверка по file:line (цикл 11, агент Tasks/Construction/Company)

## FE-0260 [Medium/Suspected] Construction: data.items.find(id).version без fallback → TypeError при числовом id/исчезнувшем item
file: WEB-itinvent/frontend/src/components/construction/ConstructionWorkPanel.jsx | lines: 193-195; аналог в save workspace
evidence: статическая проверка по file:line (цикл 11, агент Tasks/Construction/Company)

## FE-0261 [Medium/Suspected] Construction-panel: эффект перезагрузки при смене scope не проверяет dirty → осиротевшие ключи черновика
file: WEB-itinvent/frontend/src/components/construction/ConstructionWorkPanel.jsx | lines: 157-160 (нет if(dirty) return в отличие от workspace)
evidence: статическая проверка по file:line (цикл 11, агент Tasks/Construction/Company)

## FE-0262 [Medium/Confirmed (код)] Tasks: закрытие диалога создания молча стирает выбранные файлы и чек-лист (несогласованно с createData)
file: WEB-itinvent/frontend/src/pages/tasks/hooks/useTaskCreateForm.js | lines: 343-357 (Escape/backdrop/X чистит createFiles/createChecklistItems); useTaskEditForm.js:90-91 (pending-файлы чистятся на editOpen)
evidence: статическая проверка по file:line (цикл 11, агент Tasks/Construction/Company)

## FE-0263 [Medium/Suspected] Tasks: workflow-конфликт по задаче B перебивает открытую деталь задачи A (detailsTask=B)
file: WEB-itinvent/frontend/src/pages/tasks/hooks/useTaskWorkflowActions.js | lines: 43-55 → useTaskDetails.jsx:187-200: handleWorkflowConflict зовёт loadTaskDetails для любой конфликтной задачи
evidence: статическая проверка по file:line (цикл 11, агент Tasks/Construction/Company)

## FE-0264 [Medium/Confirmed (код)] Tasks: loadTaskActivity глотает ошибку пустым catch — лента активности молча пуста
file: WEB-itinvent/frontend/src/pages/tasks/hooks/useTaskDetails.jsx | lines: 180-181: catch{} без индикации
evidence: статическая проверка по file:line (цикл 11, агент Tasks/Construction/Company)

## FE-0265 [Low/Suspected] Tasks: единый Suspense(fallback=null) на весь dialogs-слой — suspend размонтирует все открытые диалоги
file: WEB-itinvent/frontend/src/pages/tasks/TasksDialogsLayer.jsx | lines: 28
evidence: статическая проверка по file:line (цикл 11, агент Tasks/Construction/Company)

## FE-0266 [Medium/Suspected] CompanyStructure: loadTree без seq/abort-guard — устаревшее дерево побеждает и делает replaceState
file: WEB-itinvent/frontend/src/pages/CompanyStructure.jsx | lines: 144-178: параллельные вызовы применяются в порядке resolve
evidence: статическая проверка по file:line (цикл 11, агент Tasks/Construction/Company)

## FE-0267 [Medium/Suspected] CompanyStructure: updateUrlState через сырой history.pushState мимо роутера — ломаный back-стек
file: WEB-itinvent/frontend/src/pages/CompanyStructure.jsx | lines: 117-125: pushState + window.history.state со старым idx
evidence: статическая проверка по file:line (цикл 11, агент Tasks/Construction/Company)

## FE-0268 [Medium/Confirmed (код)] CompanyStructureOverview: ошибка layout/импорта ELK → перманентно пустой граф без ошибки и retry
file: WEB-itinvent/frontend/src/pages/company-structure/CompanyStructureOverview.jsx | lines: 45-52,316-381: .catch только гасит спиннер; elkInstancePromise остаётся rejected навсегда
evidence: статическая проверка по file:line (цикл 11, агент Tasks/Construction/Company)

## FE-0269 [Low/Confirmed (код)] CompanyStructure: ошибка getNodePeople → setPeople([]) — ложное «нет сотрудников»
file: WEB-itinvent/frontend/src/pages/CompanyStructure.jsx | lines: 228-231
evidence: статическая проверка по file:line (цикл 11, агент Tasks/Construction/Company)

## FE-0270 [Low/Suspected] CompanyStructure: автокомплит — isOptionEqualToValue по kind+title, key без node_id → коллизия тёзок
file: WEB-itinvent/frontend/src/pages/CompanyStructure.jsx | lines: 348,370
evidence: статическая проверка по file:line (цикл 11, агент Tasks/Construction/Company)

## FE-0271 [Medium/Confirmed (код)] Construction-workspace: Escape/backdrop молча сбрасывает форму бригады (при этом входит в dirty)
file: WEB-itinvent/frontend/src/components/construction/ConstructionWorkWorkspace.jsx | lines: 163: onClose=setCrewEditor(null) без confirm
evidence: статическая проверка по file:line (цикл 11, агент Tasks/Construction/Company)

## FE-0272 [Low/Confirmed (код)] Construction-workspace: рендер истории без optional chain → TypeError на битой записи
file: WEB-itinvent/frontend/src/components/construction/ConstructionWorkWorkspace.jsx | lines: 164: entry.after.targets.length без guard (асимметрично entry.before?)
evidence: статическая проверка по file:line (цикл 11, агент Tasks/Construction/Company)

## FE-0273 [Low/Suspected] Construction-panel: data?.items.length===0 при необязательном data.items; entry.after.date без guard
file: WEB-itinvent/frontend/src/components/construction/ConstructionWorkPanel.jsx | lines: 101,110
evidence: статическая проверка по file:line (цикл 11, агент Tasks/Construction/Company)

## FE-0274 [Info/Confirmed (код)] AddressBook: onComposeEmail продублирован в JSX — dev-предупреждение о дубле prop
file: WEB-itinvent/frontend/src/pages/AddressBook.jsx | lines: 958-963,993-998
evidence: статическая проверка по file:line (цикл 11, агент Tasks/Construction/Company)

## FE-0275 [Low/Confirmed (код)] Construction-workspace: нет лимита 300 записей на batch (в Panel есть с сообщением)
file: WEB-itinvent/frontend/src/components/construction/ConstructionWorkWorkspace.jsx | lines: editDay/setAttendance vs Panel.jsx:184-187
evidence: статическая проверка по file:line (цикл 11, агент Tasks/Construction/Company)

## FE-0276 [Medium/Suspected] useConstructionWorkLeaveGuard: activePopGuard — модульный синглтон → гард достаётся последнему подписчику
file: WEB-itinvent/frontend/src/components/construction/useConstructionWorkLeaveGuard.js | lines: 14,129: push/replace/go мультиплексируются через Set, а popstate-гарда — только последний
evidence: статическая проверка по file:line (цикл 11, агент Tasks/Construction/Company)

## FE-0277 [Info/Confirmed (код)] TaskCanvas: disabled читает pendingSceneRef.current в рендере — нереактивный ref
file: WEB-itinvent/frontend/src/components/hub/tasks/TaskCanvasWorkspace.jsx | lines: 764: disabled={!pendingSceneRef.current} — работает лишь из-за парного setSaveState
evidence: статическая проверка по file:line (цикл 11, агент Tasks/Construction/Company)

## FE-0278 [Low/Suspected] TaskCanvas: forbidden/error выставляет can_edit=false, но pendingSceneRef не чистится → вечный dirty
file: WEB-itinvent/frontend/src/components/hub/tasks/TaskCanvasWorkspace.jsx | lines: 545-549
evidence: статическая проверка по file:line (цикл 11, агент Tasks/Construction/Company)

## FE-0279 [Low/Suspected] TaskCanvas: inert выставляется один раз — поздние порталы остаются фокусируемыми вне aria-modal
file: WEB-itinvent/frontend/src/components/hub/tasks/TaskCanvasWorkspace.jsx | lines: 367-398
evidence: статическая проверка по file:line (цикл 11, агент Tasks/Construction/Company)

## FE-0280 [Info/Suspected] AddressBook: scope-ключ request-guard конкатенирует cityFilter+listMode без разделителя
file: WEB-itinvent/frontend/src/pages/AddressBook.jsx | lines: 213-214
evidence: статическая проверка по file:line (цикл 11, агент Tasks/Construction/Company)

## FE-0281 [Medium/Confirmed (код)] Computers: незащищённые localStorage.getItem в инициализаторах useState → крах страницы при заблокированном storage
file: WEB-itinvent/frontend/src/pages/Computers.jsx | lines: 883,884,887,888,889; EmployeeHistoryPanel.jsx:155 — useState(()=>localStorage.getItem()) без try
evidence: статическая проверка по file:line (цикл 11, агент Computers/Transfer/DLP)

## FE-0282 [Low/Confirmed (код)] Computers: незащищённые localStorage.setItem в эффектах (флаги/seen-карта до 500 записей)
file: WEB-itinvent/frontend/src/pages/Computers.jsx | lines: 1405,1409,1413,1417,1427,1455; EmployeeHistoryPanel.jsx:157
evidence: статическая проверка по file:line (цикл 11, агент Computers/Transfer/DLP)

## FE-0283 [Medium/Confirmed (код)] Database: гонка openActFile — нет seq-guard + утечка blob-URL при клике по акту B во время загрузки A
file: WEB-itinvent/frontend/src/pages/database/useEquipmentActFilePreview.js | lines: 47-165: objectUrlRef перетирается без revoke; ответ A может перезаписать preview чужим файлом
evidence: статическая проверка по file:line (цикл 11, агент Computers/Transfer/DLP)

## FE-0284 [Medium/Confirmed (код)] ItObjects: тихая потеря несохранённых правок матрицы доступа при сохранении соседней строки
file: WEB-itinvent/frontend/src/components/itObjects/ObjectAccessMatrix.jsx | lines: 45-46: useEffect сбрасывает values при новой ссылке person.sections (каждый load создаёт новый)
evidence: статическая проверка по file:line (цикл 11, агент Computers/Transfer/DLP)

## FE-0285 [Low/Confirmed (код)] ItObjects: отзыв всего доступа пользователя одним кликом без подтверждения
file: WEB-itinvent/frontend/src/components/itObjects/ObjectAccessMatrix.jsx | lines: 61-70: IconButton → onSave(userId, all NONE)
evidence: статическая проверка по file:line (цикл 11, агент Computers/Transfer/DLP)

## FE-0286 [Low/Confirmed (код)] ItObjects: «Снять» ответственного объекта без подтверждения
file: WEB-itinvent/frontend/src/pages/ItObjectDetail.jsx | lines: 298-308: немедленный clearOwner (удаление объекта — через диалог)
evidence: статическая проверка по file:line (цикл 11, агент Computers/Transfer/DLP)

## FE-0287 [Medium/Confirmed (код)] Database: stale loc_no остаётся в состоянии при «пустом» поле локации после смены филиала
file: WEB-itinvent/frontend/src/pages/database/useTransferFormState.js | lines: 232-261 + LocationAutocompleteField.jsx:79-82: options.find→null (поле пустое), а transferLocationNo держит старый id → уходит в payload
evidence: статическая проверка по file:line (цикл 11, агент Computers/Transfer/DLP)

## FE-0288 [Low/Confirmed (код)] ItObjects: панель паролей объекта тихо обрезана до 100 записей без индикатора
file: WEB-itinvent/frontend/src/components/itObjects/ObjectPasswordsPanel.jsx | lines: 17,52: limit=100 без «показано N из M»
evidence: статическая проверка по file:line (цикл 11, агент Computers/Transfer/DLP)

## FE-0289 [Low/Confirmed (код)] Statistics: обновление статистики после чистки обходит seq-guard → данные не того периода
file: WEB-itinvent/frontend/src/pages/Statistics.jsx | lines: 598 (loadPcStats с isCurrent=()=>true) + :239-242
evidence: статическая проверка по file:line (цикл 11, агент Computers/Transfer/DLP)
