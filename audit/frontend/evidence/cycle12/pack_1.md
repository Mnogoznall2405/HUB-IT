## FE-0001 [Medium/Confirmed] Ошибка входа на английском при русском интерфейсе
file: WEB-itinvent/frontend/src/pages/Login.jsx | lines: 593-616
evidence: a11y snapshot 2026-11-22: баннер «Incorrect username or password» || POST /auth/login -> 401 || строка отсутствует в src фронтенда (rg) — приходит из backend detail

## FE-0002 [Medium/Confirmed] Вложенные live-регионы role=status в уведомлении входа (двойное объявление)
file: WEB-itinvent/frontend/src/pages/Login.jsx | lines: 282-294,416-439
evidence: a11y snapshot: status x2 (InfoBanner role=status внутри обёртки role=status aria-live=polite)

## FE-0003 [Low/Confirmed] Кнопка показа пароля 25x25px (< минимума 36px)
file: WEB-itinvent/frontend/src/pages/Login.jsx | lines: 1919-1936
evidence: DOM measurement: w:25 h:25 при соседних полях 376x56; норматив дизайн-системы: >=36px desktop / >=44px mobile

## FE-0004 [Medium/Suspected] Анонимный /shared-folders/:invalid показал экран входа вместо ошибки — в одном долгоживущем профиле Chrome; в чистом профиле НЕ воспроизводится
file: WEB-itinvent/frontend/src/pages/SharedFolder.jsx | lines: 47-57
evidence: 17:16/17:18: a11y-снапшоты login UI на /shared-folders/invalid (x2) || 23:5x: чистый профиль — корректная ошибка (a11y + innerText) || IIS site files: последняя публикация 20.11 15:10 (без изменений в окне наблюдения) || контроль /shared-files/:invalid PASS в обоих окружениях

## FE-0005 [Low/Confirmed] Дубли идентичных poll-запросов уведомлений на загрузке
file: WEB-itinvent/frontend/src/components/layout/MainLayout.jsx | lines: 1413-1611 (tick 1577-1588, onVisible 1589-1593)
evidence: resource timing: 2x GET /hub/notifications/poll?since=…&limit=20 (841B, 51/50ms) за одну загрузку; in-flight guard (1431) сериализует, но не дедуплицирует

## FE-0006 [Medium/Confirmed] Мёртвый whitelist публичных my-files URL в 401-перехватчике
file: WEB-itinvent/frontend/src/api/http.js | lines: 176-184
evidence: isMyFilesPublicRequestUrl матчит только /my-files/public/ и /my-files/public? — реальные папочные эндпоинты /my-files/public-folders/ не матчатся; folder-запросы идут без suppressAuthRequired; тест client.test.js:200 про

## FE-0007 [Medium/Confirmed] Сломанные вложения публикаций ленты (410 Gone) — 8 шт. за загрузку, UI не показывает заглушку
file: WEB-itinvent/frontend/src/components/feed/FeedPostCard.jsx | lines: 40-82
evidence: console capture 2026-11-22: 8x GET /api/v1/hub/announcements/{id}/attachments/{id}/file -> 410 за одну загрузку /feed

## FE-0008 [Medium/Confirmed] Computers: поиск scope=all 3.2 c на загрузке; дубли имён в алерте изменений
file: WEB-itinvent/frontend/src/api/equipmentComputers.js | lines: 84
evidence: network: GET /inventory/computers/search?scope=all 3250ms (1001 ПК) || a11y snapshot: BELG-ENRGY-0001-D x2 в алерте «Новые изменения…: 40»

## FE-0009 [Medium/Confirmed] Безымянные combobox-фильтры (ZWSP) на нескольких страницах
file: WEB-itinvent/frontend/src/components/tickets/TicketRequestList.jsx | lines: 151-166
evidence: a11y snapshots: combobox "​" / group "​" на 6+ страницах || код: FormControl + InputLabel без явной связи с Select (representative TicketRequestList.jsx:151-166)

## FE-0010 [Low/Confirmed] Английские MUI-лейблы/aria в русском UI («Open», «Loading...», «toggle password visibility»)
file: WEB-itinvent/frontend/src/pages/Login.jsx | lines: 1930 (aria-label "toggle password visibility")
evidence: a11y snapshots: button "Open" на /database, /scan-center, /company-structure, /warehouse-1c; на /address-book — «Открыть» (непоследовательно) || Login.jsx:1930 — английский aria-label у кнопки показа пароля

## FE-0011 [Low/Confirmed] Scan Center: переполнение 12px при 1920 и 1536 (=125% масштаб) -> горизонтальный скролл; при 1366/1280 чисто
file: WEB-itinvent/frontend/src/pages/scan-center/ScanCenterOverview.jsx | lines: 159-160
evidence: scrollWidth 1922 vs vw 1910; воспроизведено при 1920 и 1536; MuiGrid-spacing-xs-1.5 (Grid container spacing 1.5, item lg=8) без компенсации отрицательных margin || screenshot evidence/screenshots/scan-center-1920-overflow.png || cycle9 runtime (local stack): docW=1930@zoom0.8, 1932@1.0, 1938@1.5 при vw=1920 — overflow на всех масштабах; probe-zoom-results.json, zoom-scan-center-*.png

## FE-0012 [Low/Confirmed] Docflow: дубль идентичных tasks?scope=inbox на загрузке
file: WEB-itinvent/frontend/src/pages/Docflow.jsx | lines: 1296
evidence: network: 2x GET /docflow/tasks?scope=inbox&limit=50 (222+195ms) за одну загрузку; два триггера вызывают один loader (требует трассировки эффектов для точечного фикса)

## FE-0013 [Medium/Confirmed] Address book: два запроса docflow/absences по 3.4-3.8 c на загрузке (общий + по сотруднику)
file: WEB-itinvent/frontend/src/components/addressBook/useDocflowAbsenceMarks.js | lines: 15
evidence: network: /docflow/absences 3841ms + /docflow/absences?employee_code=… 3359ms || два независимых компонента делают по запросу (общие отметки + панель отсутствий) — дубль объяснён

## FE-0014 [Medium/Confirmed] Панель уведомлений без семантики диалога (role=presentation на корне Drawer)
file: WEB-itinvent/frontend/src/components/layout/MainLayout.jsx | lines: 2810-2870 (Drawer-блоки)
evidence: DOM открытого Drawer: корень role=presentation; Paper без role=dialog/aria-modal/aria-label; фокус-менеджмент при этом корректен (фокус внутри, Tab не уходит, Esc, возврат на колокольчик)

## FE-0015 [Low/Suspected] Сессия сброшена при смене UA (mobile-эмуляция) — вероятнее всего экземпляр FE-0059 (ротация в окне перезагрузки)
file: WEB-itinvent/frontend/src/contexts/AuthContext.jsx | lines: 171-174,256-258
evidence: после emulate(mobile UA) все роуты -> /login, localStorage user удалён; 401-шторм me/refresh в консоли; grace-механика FE-0059 объясняет без UA-пиннинга (UA-пиннинг не подтверждён)

## FE-0016 [Low/Suspected] Транзиентные 5x401 в консоли при rapid-switch вкладок /tasks (при повторе не воспроизведены)
file: (none) | lines: (none)
fileNote: источник 401 НЕ УСТАНОВЛЕН: первая проба прочитала console без поля url (записи израсходованы до сохранения адресов), кодовая привязка невозможна без выдумывания пути; повторная проба с полным захватом console+network — ошибок нет
evidence: console capture 2026-11-22: 5x «Failed to load resource: 401» во время rapid-switch вкладок /tasks; URL ресурсов не сохранён || повтор с захватом network — без 4xx/5xx || вероятно связано с окном разлогина FE-0059

## FE-0017 [Low/Confirmed] ESLint: 1 error + 1143/735 warnings (chat/mail)
file: WEB-itinvent/frontend/src/components/chat/chatRegressionFlows.test.jsx | lines: 426:1
evidence: npm run lint: 1144 problems (1 error 'describe' no-undef — нет vitest-globals в ESLint-конфиге); lint:mail — 735 warnings (в основном no-unused-vars в Mail.jsx)

## FE-0018 [Low/Confirmed] Voice: три медленных запроса ~1.2-1.3 c на загрузку
file: WEB-itinvent/frontend/src/pages/voice-video/VoiceVideoPage.jsx | lines: 146,151,178,220
evidence: network: /voice/jobs?limit=100 1296ms, /voice/meetings?limit=20 1263ms, /voice/meetings?limit=1 1237ms

## FE-0019 [Low/Confirmed] Admin: 30 API-вызовов на загрузку, auth/sessions 1.1 c
file: WEB-itinvent/frontend/src/api/authSessions.js | lines: 5
evidence: network capture: 30 API-вызовов за загрузку /admin; GET /auth/sessions 1090ms; GET /auth/users 285ms

## FE-0020 [Low/Confirmed] Возраст снимка 1С в сырых секундах; интеграция отстаёт на ~2 дня
file: WEB-itinvent/frontend/src/pages/ConstructionObjects.jsx | lines: 604
evidence: alert: «…снимок возрастом {formatNumber(cache.age_seconds)} сек.» (169 979 сек) || «Обновлено 20.11.2026, 23:15» при текущей дате 22.11

## FE-0022 [High/Confirmed] Warehouse1C: кликабельные строки недоступны с клавиатуры (desktop)
file: WEB-itinvent/frontend/src/pages/Warehouse1C.jsx | lines: 2163-2216,1975-1980
evidence: TableRow onClick + cursor:pointer без role/tabIndex/onKeyDown (2163-2167) || TableCell onClick handleOpenHubMatch без клавиатуры (1975-1980) || мобильный рядок (:487) корректно имеет role/tabIndex/Enter — асимметрия

## FE-0023 [High/Confirmed] Networks: мобильная вкладка «Оборудование» без виртуализации (до 10000 карточек); SocketsTab аналогично
file: WEB-itinvent/frontend/src/components/networks/EquipmentTab.jsx | lines: 351-433
evidence: isMobile-ветка: displayedPorts.map -> Card без виртуализации (351-433) || desktop виртуализируется (rowHeights:203, slice(startIndex,endIndex):218) || лимит 10000 подтверждён (Networks.jsx:871,765)

## FE-0024 [Medium/Confirmed] Networks: 16+ IconButton без aria-label
file: WEB-itinvent/frontend/src/pages/Networks.jsx | lines: 2132,2214,2704,2712,2748,3006
evidence: перечисленные IconButton не имеют aria-label (у части только Tooltip)

## FE-0025 [Medium/Confirmed] TaskCard: Открыть/Редактировать/Скопировать без доступного имени
file: WEB-itinvent/frontend/src/components/hub/tasks/TaskCard.jsx | lines: 322,335,363
evidence: «Удалить» (:352) подписан — непоследовательность

## FE-0026 [Medium/Confirmed] Невидимый фокус: ChatBubble (кнопка выделения), ToastHistoryList (role=button)
file: WEB-itinvent/frontend/src/components/chat/ChatBubble.jsx | lines: 1820-1856 (outline none: 1853-1856)
evidence: sx: outline:'none' и '&:focus, &:focus-visible': { outline:'none' } (1853-1856); aria-label при этом есть (1825)

## FE-0027 [Medium/Confirmed] VoiceLogViewer: «Загрузка…» тёмное на тёмном
file: WEB-itinvent/frontend/src/pages/voice-video/VoiceLogViewer.jsx | lines: 240-242
evidence: DialogContent bgcolor #1a1b23; loading Box color text.secondary; соседний empty-state корректно использует rgba(255,255,255,0.4)

## FE-0028 [Medium/Confirmed] Mfu: Drawer 360px шире экранов <360px
file: WEB-itinvent/frontend/src/pages/Mfu.jsx | lines: 1297-1298
evidence: Drawer Box width:{xs:360, sm:480}

## FE-0029 [Medium/Confirmed] Networks: keydown-листенер переустанавливается на каждый рендер
file: WEB-itinvent/frontend/src/pages/Networks.jsx | lines: 2055-2074
evidence: deps — незамемоизированные cancelEditPort/savePortEdit + displayedPorts

## FE-0030 [Medium/Confirmed] Networks.jsx: ~80 useState (3300 строк) — god-component
file: WEB-itinvent/frontend/src/pages/Networks.jsx | lines: 138-311
evidence: любой ввод перерисовывает всю страницу с картой

## FE-0031 [Medium/Confirmed] InteractiveMapCanvas: полный ре-рендер карты на каждый pointermove
file: WEB-itinvent/frontend/src/components/networks/InteractiveMapCanvas.jsx | lines: 530-544,55-105
evidence: setDraggedPoint без троттлинга -> пересчёт кластеризации всех точек

## FE-0032 [Medium/Confirmed] MyFiles: массовое скачивание без очереди/лимита параллельности
file: WEB-itinvent/frontend/src/pages/MyFiles.jsx | lines: 1332-1337
evidence: выбор десятков файлов -> десятки параллельных загрузок

## FE-0033 [Medium/Confirmed] Warehouse1C: списки 200-1000 строк без виртуализации/memo
file: WEB-itinvent/frontend/src/pages/Warehouse1C.jsx | lines: 903,923,1922,1970,2121,2162
evidence: статический анализ субагента; цитаты кода в audit/frontend/evidence/agent-C-perf-report.md (позиции перепроверены: файл/строки указаны выше)

## FE-0034 [Medium/Confirmed] IconButton без aria-label: SharedFolder (публичная!), Mail, Voice, Passwords, Vcs, Mfu, UsersTab
file: WEB-itinvent/frontend/src/pages/SharedFolder.jsx | lines: 231,248
evidence: статический анализ субагента; цитаты кода в audit/frontend/evidence/agent-A-uiux-report.md (позиции перепроверены: файл/строки указаны выше)

## FE-0035 [Medium/Confirmed] Networks: кликабельные TableRow без клавиатуры
file: WEB-itinvent/frontend/src/pages/Networks.jsx | lines: 2243
evidence: статический анализ субагента; цитаты кода в audit/frontend/evidence/agent-A-uiux-report.md (позиции перепроверены: файл/строки указаны выше)

## FE-0036 [Low/Confirmed] Мёртвые состояния loading в Networks (сеттеры не вызываются)
file: WEB-itinvent/frontend/src/pages/Networks.jsx | lines: 302-304
evidence: статический анализ субагента; цитаты кода в audit/frontend/evidence/agent-A-uiux-report.md (позиции перепроверены: файл/строки указаны выше)

## FE-0037 [Low/Confirmed] Вечно disabled кнопка-индикатор «Установлена»
file: WEB-itinvent/frontend/src/pages/account/admin/HubDesktopDeploySection.jsx | lines: 422
evidence: статический анализ субагента; цитаты кода в audit/frontend/evidence/agent-A-uiux-report.md (позиции перепроверены: файл/строки указаны выше)

## FE-0038 [Low/Confirmed] Двойная система стилей: Tailwind (Login/чат) vs MUI sx (остальное)
file: WEB-itinvent/frontend/vite.config.js | lines: 3 (import), ~30 (plugins: tailwindcss())
evidence: Login.jsx/чат — Tailwind-разметка; остальной портал — MUI sx + переменные --chat-*

## FE-0039 [Low/Confirmed] Тема light-only; AGENTS.md требует dark theme — противоречие
file: WEB-itinvent/frontend/src/theme/index.js | lines: 31
evidence: статический анализ субагента; цитаты кода в audit/frontend/evidence/agent-A-uiux-report.md (позиции перепроверены: файл/строки указаны выше)

## FE-0040 [Low/Confirmed] qrcode статически в чанке Login/Passwords (нужен только для TOTP-QR)
file: WEB-itinvent/frontend/src/pages/Login.jsx | lines: 3
evidence: статический анализ субагента; цитаты кода в audit/frontend/evidence/agent-C-perf-report.md (позиции перепроверены: файл/строки указаны выше)

## FE-0041 [Low/Confirmed] SharedFile: ежесекундный setNowMs безусловно
file: WEB-itinvent/frontend/src/pages/SharedFile.jsx | lines: 576-579
evidence: статический анализ субагента; цитаты кода в audit/frontend/evidence/agent-C-perf-report.md (позиции перепроверены: файл/строки указаны выше)

## FE-0042 [Low/Confirmed] Statistics: повторный fetch при переключении вкладки/периода (без swrCache)
file: WEB-itinvent/frontend/src/pages/Statistics.jsx | lines: 290-296
evidence: статический анализ субагента; цитаты кода в audit/frontend/evidence/agent-C-perf-report.md (позиции перепроверены: файл/строки указаны выше)
