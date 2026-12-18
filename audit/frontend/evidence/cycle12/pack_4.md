## FE-0126 [Low/Confirmed (код)] MyFiles: массовые delete/move — по запросу на элемент, последовательно, без прогресса
file: WEB-itinvent/frontend/src/pages/MyFiles.jsx | lines: 1292-1309,1354-1371
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0127 [Medium/Confirmed (код, перепроверено)] Tasks: добавление пункта чек-листа идёт в обход очереди мутаций → гонка toggle/add теряет обновления
file: WEB-itinvent/frontend/src/pages/tasks/hooks/useTaskDetails.jsx | lines: 729-767
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0128 [Low/Confirmed (код)] Tasks: чекбокс чек-листа без optimistic-отклика; мёртвый проп updatingItemId
file: WEB-itinvent/frontend/src/components/hub/TaskChecklist.jsx | lines: (none)
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0129 [Medium/Confirmed (код)] Tasks: ensureTaskDiscussion с устаревшим completion → переход к ранее активной задаче
file: WEB-itinvent/frontend/src/pages/tasks/hooks/useTaskDetails.jsx | lines: 483-495
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0130 [Medium/Confirmed (код)] Tasks: устаревший ответ getTaskComments затирает только что добавленный комментарий
file: WEB-itinvent/frontend/src/pages/tasks/hooks/useTaskDetails.jsx | lines: 161-163,462
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0131 [Low/Confirmed (код)] Tasks: openTaskDetails без зависимости visibleTaskItems → открывает устаревшую позицию списка
file: WEB-itinvent/frontend/src/pages/tasks/hooks/useTaskDetails.jsx | lines: 329,353
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0132 [Low/Suspected] Tasks: несохранённые изменения canvas теряются при unmount во время in-flight save
file: WEB-itinvent/frontend/src/components/hub/tasks/TaskCanvasWorkspace.jsx | lines: 332-340
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0133 [Low/Confirmed (код)] Tasks: handleDeleteTask без busy-guard → двойной confirm даёт ложный тост ошибки; ref мутируется в render
file: WEB-itinvent/frontend/src/pages/tasks/hooks/useTaskWorkflowActions.js | lines: 158-176
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0134 [Low/Suspected] Tasks: переключение вкладок деталей задачи пушит записи в history — Back циклит по вкладкам
file: WEB-itinvent/frontend/src/pages/tasks/hooks/useTaskDetails.jsx | lines: 373-378
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0135 [Low/Suspected] Statistics: текст ошибки blob-ответа нечитаем в тосте экспорта
file: WEB-itinvent/frontend/src/pages/Statistics.jsx | lines: 333-335
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0136 [Low/Confirmed (runtime)] E2E auth-guards: ожидание редиректа оператора из /admin устарело — техдолг теста, не дефект приложения
file: WEB-itinvent/frontend/e2e/auth-guards.spec.js | lines: (none)
evidence: E2E_LOCAL=1 auth-guards: 5/6 pass; «non-admin is redirected out of the admin area» FAIL — /admin доступен operator легитимно (scan.tasks в ADMIN_AREA_PERMISSIONS)

## FE-0137 [Info/Confirmed (код)] Маршрутизация доверяет кэшированному localStorage.user до валидации сессии — вспышка чужого экрана
file: WEB-itinvent/frontend/src/contexts/AuthContext.jsx | lines: (none)
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0138 [Info/Confirmed (runtime)] Попытка запуска hubit:// протокола при браузерном входе — console-ошибка «scheme does not have a registered handler»
file: WEB-itinvent/frontend/src/lib/desktopProtocolHandoff.js | lines: (none)
evidence: console capture cycle9: "Failed to launch hubit://open/dashboard …" на веб-логине

## FE-0139 [Medium/Confirmed (код, перепроверено)] Drawio-редактор: при ошибке сохранения диалог закрывается и несохранённые правки теряются
file: WEB-itinvent/frontend/src/components/itObjects/ObjectNetmapTab.jsx | lines: 104-108: save(pending) возвращает false при ошибке, но onCloseRef.current() вызывается безусловно; saveError видна уже закрытому диалогу
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0140 [Medium/Confirmed (код)] Networks: «Отмена» редактирования точки карты не откатывает локальные изменения mapPoints
file: WEB-itinvent/frontend/src/pages/Networks.jsx | lines: 2576-2603,3106-3108,3226-3228: поля мутируют mapPoints на каждый ввод; Отмена делает только setPointEditMode(false)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0141 [Medium/Confirmed (код)] Networks: мобильный режим размещения точки не работает — клики по карте игнорируются
file: WEB-itinvent/frontend/src/pages/Networks.jsx | lines: 2872-2873 (onPointDrop/onCanvasClick только при mobileMapEditMode); 1340-1352,337-347 ставят placingMarker, но не mobileMapEditMode; InteractiveMapCanvas.jsx:311
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0142 [Medium/Confirmed (код)] Networks: первый жест панорамы карты после касания маркера «съедается»
file: WEB-itinvent/frontend/src/components/networks/InteractiveMapCanvas.jsx | lines: 519/646 (isPointPointerDownRef на marker down),305-307 (сброс только в container pointerup),547/677 (stopPropagation у маркера),205
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0143 [Medium/Confirmed (код, перепроверено)] Networks: автосинк MAC/ФИО дёргает write-эндпоинт у read-only пользователей → 403-тосты
file: WEB-itinvent/frontend/src/pages/Networks.jsx | lines: 1562-1590: syncSocketHostContext без проверки canEdit; backend networks.py:410 требует PERM_NETWORKS_WRITE
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0144 [Medium/Confirmed (код)] Networks: устаревшее изображение карты при смене/ошибке загрузки — точки новой карты поверх старой
file: WEB-itinvent/frontend/src/pages/Networks.jsx | lines: 1079-1112: mapBlobUrl/mapIsPdf/mapRenderedFrom не сбрасываются до завершения downloadMapFile; при ошибке остаётся прежний URL
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0145 [Medium/Confirmed (код)] Networks: нет busy-guards на saveMap/commitPendingPoint/saveSelectedPoint/removeSelectedPoint/removeMap
file: WEB-itinvent/frontend/src/pages/Networks.jsx | lines: 1259-1290,1354-1390,1413-1448; кнопки MapDialog.jsx:77,:2467-2475,:2605-2607,:3110-3113,:3230-3232
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0146 [Medium/Confirmed (код)] Networks: site_name карты захардкожен в «Первомайская 19/21»
file: WEB-itinvent/frontend/src/pages/Networks.jsx | lines: 1267,1278: site_name = p21 ? Первомайская 21 : Первомайская 19 — для любого другого site пишется неверное имя
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0147 [Medium/Confirmed (код)] Networks: Escape глобально отменяет редактирование порта поверх любых диалогов
file: WEB-itinvent/frontend/src/pages/Networks.jsx | lines: 2055-2074: window keydown Escape→cancelEditPort без проверки открытых Dialog/Drawer; Ctrl+S аналогично; listener перевешивается каждый рендер
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0148 [Medium/Confirmed (код)] Networks: read-only пользователь попадает в режим размещения точки → серия 403
file: WEB-itinvent/frontend/src/pages/Networks.jsx | lines: 1477-1492,2086-2114 → startSocketPointCreation:1450-1475 → applySocketPointDraft:1340-1352 — ни один не проверяет canEdit
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0149 [Medium/Confirmed (код)] Networks: гонка загрузки db-mapping при быстром переоткрытии диалога филиала
file: WEB-itinvent/frontend/src/pages/Networks.jsx | lines: 1737-1753: openEditBranchDialog грузит getBranchDbMapping без seq/abort-guard
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0150 [Medium/Suspected] Networks/SWR: протухшие данные показываются бессрочно — фоновая ревалидация не доходит до UI
file: WEB-itinvent/frontend/src/lib/swrCache.js | lines: 151-165: stale-запись → фоновой fetch пишет только в кэш; loadBranchContext применяет только синхронный data
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0151 [Medium/Confirmed (код)] Networks: панорама карты не ограничена — карту можно утащить за экран
file: WEB-itinvent/frontend/src/components/networks/InteractiveMapCanvas.jsx | lines: 274-277 (setOffset без clamp),463; zoomBy:161 клампит только scale
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0152 [Medium/Suspected] Networks: виртуализация — stale scrollTop после размонтирования контейнера → «пустая» таблица
file: WEB-itinvent/frontend/src/components/networks/useVirtualizedTableWindow.js | lines: 41-67 + EquipmentTab.jsx:339-344: state scrollTop переживает размонтирование TableContainer
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0153 [Medium/Confirmed (код)] Networks: удаление точки карты и устройства без подтверждения
file: WEB-itinvent/frontend/src/pages/Networks.jsx | lines: 1436-1448 (removeSelectedPoint DELETE сразу),1989-2009 (deleteDevice без confirm); у карты/розетки/филиала подтверждения есть
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0154 [Medium/Confirmed (код)] Networks: CSV-экспорт портов — data-URI без кавычек/экранирования; возможна CSV formula-injection
file: WEB-itinvent/frontend/src/components/networks/EquipmentTab.jsx | lines: 180-201: encodeURI не кодирует # ; + & =; поля без кавычек; значения =/+/- в начале → формулы в Excel
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0155 [Low/Confirmed (код + runtime)] Networks: вложенные <button> внутри CardActionArea — невалидный DOM
file: WEB-itinvent/frontend/src/components/networks/BranchList.jsx | lines: 50-88 (IconButton ×2 внутри CardActionArea=button); SocketsTab.jsx:241-301; EquipmentTab.jsx:376-430
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0156 [Low/Confirmed (код)] Networks: маркеры карты недоступны с клавиатуры
file: WEB-itinvent/frontend/src/components/networks/InteractiveMapCanvas.jsx | lines: 516-565,644-695: <Box onClick> без role/tabIndex/onKeyDown
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0157 [Low/Suspected] Networks: клик после перетаскивания точки может «просочиться» на canvas
file: WEB-itinvent/frontend/src/components/networks/InteractiveMapCanvas.jsx | lines: 530-544 (pointDragRef.moved но не dragRef.moved),310-329 (handleCanvasClick проверяет только dragRef)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0158 [Low/Confirmed (код)] Networks: openMapDialogCreate игнорирует default_site_code филиала
file: WEB-itinvent/frontend/src/pages/Networks.jsx | lines: 1217: setMapSiteCode(p19) жёстко vs диалог устройства :1895 использует selectedBranch.default_site_code
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0159 [Low/Confirmed (код)] Networks: город филиала захардкожен в «tmn» + мёртвый createBranchCity
file: WEB-itinvent/frontend/src/pages/Networks.jsx | lines: 217 (createBranchCity без UI),1637 (city_code fallback tmn),747 (getBranches tmn)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0160 [Low/Confirmed (код)] Networks: пакет мёртвого кода (ImportDialog, mobilePortEditorOpen, equipmentLoading, hasBranchDbChanges, focusPointId, containerWidth)
file: WEB-itinvent/frontend/src/components/networks/ImportDialog.jsx | lines: весь файл не импортируется; Networks.jsx:204,302-304,491-494,1714-1735,732-742; SocketsTab prop pointEditMode; useVirtualizedTableWindow.js:35
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0161 [Low/Suspected] Networks: молчаливое усечение выборок по limit (10000/5000) — неверные счётчики и «не найдено»
file: WEB-itinvent/frontend/src/pages/Networks.jsx | lines: 765 (sockets limit 10000),871 (ports limit 10000),1059/2030 (поиск limit 5000) — UI не сигнализирует о неполноте
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0162 [Low/Suspected] Networks: мелкие хронометражи — setTimeout(0) без очистки, expectedRef безусловный, setPointerCapture без try, ключ AuditTab
file: WEB-itinvent/frontend/src/pages/Networks.jsx | lines: 1467-1468; ObjectNetmapTab.jsx:72 (expectedVersion безусловно → lost-update); InteractiveMapCanvas.jsx:528,657; AuditTab.jsx:84
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0163 [Medium/Confirmed (код)] KnowledgeBase: клик по элементу списка перезагружает весь список и дублирует загрузку детали
file: WEB-itinvent/frontend/src/pages/KnowledgeBase.jsx | lines: 679,710,742 (selectedXId в deps useCallback),749-759 (эффекты перезапускаются),666-669,697-700,729-732
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0164 [Medium/Confirmed (код)] Feed: автосохранение создаёт пустой черновик при простом открытии композера
file: WEB-itinvent/frontend/src/components/feed/FeedComposerDialog.jsx | lines: 318-335 (эффект без dirty-проверки),183,326
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0165 [Medium/Confirmed (код)] Feed: параллельные автосохранения плодят дубли черновиков
file: WEB-itinvent/frontend/src/components/feed/FeedComposerDialog.jsx | lines: 320-334: таймер читает draftId из замыкания без отмены in-flight запроса
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0166 [Low/Confirmed (код)] Docflow: objectURL предпросмотра утекает при уходе; out-of-order ответ ломает учёт URL
file: WEB-itinvent/frontend/src/pages/Docflow.jsx | lines: 1225-1226,1665-1670,1745-1758: нет unmount-cleanup; .current присваивается ДО проверки sequence
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)
