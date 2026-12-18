## FE-0085 [Low/Confirmed (код)] После применения SW-обновления соседние вкладки остаются на старом бандле
file: WEB-itinvent/frontend/src/lib/pwaInstall.js | lines: (none)
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0086 [Low/Confirmed (код)] Поздний suppressed-401 всё равно стирает localStorage.user → вкладки расходятся в auth-состоянии
file: WEB-itinvent/frontend/src/api/http.js | lines: (none)
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0087 [Low/Confirmed (код)] SW: фоновая ревалидация runtime-кэша не обёрнута в waitUntil — может не завершиться
file: WEB-itinvent/frontend/public/sw.js | lines: 608-626
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0088 [Medium/Confirmed (код)] Scan Center: вкладки не синхронизированы с URL — нет deep-link, ломаны Back/Forward и reload
file: WEB-itinvent/frontend/src/pages/scan-center/ScanCenterPage.jsx | lines: 522 (useState overview),2062-2076 (onChange/onNavigate без searchParams)
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0089 [Low/Confirmed (код)] Dashboard: ошибка ручного обновления стирает все карточки в empty-state
file: WEB-itinvent/frontend/src/pages/Dashboard.jsx | lines: 736-745
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0090 [Low/Confirmed (код)] Dashboard: ошибка загрузки показана дважды (верхний Alert + warning секции)
file: WEB-itinvent/frontend/src/pages/Dashboard.jsx | lines: 1046,1537
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0091 [Low/Confirmed (код)] Dashboard: ошибка сохранения раскладки невидима за диалогом редактирования
file: WEB-itinvent/frontend/src/pages/Dashboard.jsx | lines: 998-1008
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0092 [Low/Confirmed] Dashboard импортирует hubAPI через legacy client.js-баррель (нарушение конвенции api/)
file: WEB-itinvent/frontend/src/pages/Dashboard.jsx | lines: 50
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0093 [Low/Confirmed (код)] scanSSE-pulse перезапускает эффект активности → лишний getAgentsActivity на каждый SSE-event
file: WEB-itinvent/frontend/src/pages/scan-center/ScanCenterPage.jsx | lines: 1423-1467
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0094 [Low/Confirmed (код)] Scan Center: cleanup при unmount абортирует только 3 семейства запросов — остальные завершаются в фоне
file: WEB-itinvent/frontend/src/pages/scan-center/ScanCenterPage.jsx | lines: 1339-1343
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0095 [Low/Confirmed (код)] SharedFolder: download-guard молча глотает ошибку скачивания
file: WEB-itinvent/frontend/src/pages/SharedFolder.jsx | lines: 60,77
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0096 [Low/Confirmed (код)] SharedFolder: ошибка скачивания мапится в «не удалось связаться» (неверное сообщение)
file: WEB-itinvent/frontend/src/pages/SharedFolder.jsx | lines: 29-36,66-67,84-85
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0097 [Low/Confirmed (код)] SharedFolder: состояние ошибки без кнопки повтора
file: WEB-itinvent/frontend/src/pages/SharedFolder.jsx | lines: 137-139
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0098 [Low/Suspected] SharedFolder: полный список файлов рендерится без ограничений (лимит сервера неизвестен)
file: WEB-itinvent/frontend/src/pages/SharedFolder.jsx | lines: 93,207
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0099 [Low/Confirmed (код)] Почта: двойной GET /mail/bootstrap на свежей вкладке (scope pending → resolved → повторная выборка)
file: WEB-itinvent/frontend/src/pages/Mail.jsx | lines: (none)
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0100 [Medium/Confirmed (код)] Почта: ссылки без target уводят внешний сайт ВНУТРИ sandbox-iframe чтения
file: WEB-itinvent/frontend/src/components/mail/mailHtmlContent.js | lines: (none)
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0101 [Low/Confirmed (код)] Почта: превью вложения без индикатора загрузки; повторный клик молча проглатывается; abort нет
file: WEB-itinvent/frontend/src/components/mail/useMailMessageFileActions.js | lines: 237-252,373-394
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0102 [Low/Confirmed (код)] Почта: optimistic-откат mark-read опирается только на refetch — при его сбое счётчики расходятся
file: WEB-itinvent/frontend/src/components/mail/useMailReadMutations.js | lines: (none)
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0103 [Low/Confirmed (код)] Почта: «Сохранить черновик?» спрашивается даже при синхронизированном состоянии → дубль upsert
file: WEB-itinvent/frontend/src/components/mail/MailComposeHost.jsx | lines: 484-561,641-677
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0104 [Low/Confirmed (код)] Почта: черновик быстрого ответа теряется при переключении писем
file: WEB-itinvent/frontend/src/components/mail/MailQuickReplyDraftField.jsx | lines: (none)
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0105 [Low/Confirmed (код)] Почта: автосохранение черновика multipart без AbortSignal и индикации прогресса
file: WEB-itinvent/frontend/src/components/mail/MailComposeHost.jsx | lines: 505-521
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0106 [Medium/Confirmed (код)] /my-files/edit/:fileId без hubBare: портальный хром + рабочая область 100dvh уходит под фолд
file: WEB-itinvent/frontend/src/App.jsx | lines: (none)
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0107 [Medium/Confirmed (код)] Повторный ?compare= молча игнорируется для уже открытого документа
file: WEB-itinvent/frontend/src/components/myFiles/MyFilesEditorWorkspace.jsx | lines: (none)
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0108 [Medium/Confirmed (код)] Desktop: isValidWorkspaceEditorRoute отклоняет ?compare= → деградация до in-window диалога
file: WEB-itinvent/frontend/src/lib/desktopBridge.js | lines: (none)
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0109 [Medium/Confirmed (код)] Desktop: нативная лента вкладок отклоняется целиком при >16 документов или заголовке >128 символов
file: WEB-itinvent/frontend/src/lib/desktopBridge.js | lines: (none)
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0110 [Medium/Suspected] Закрытие редактора может зависнуть, если iframe DocSpace упал — editor.requestClose() не отвечает
file: WEB-itinvent/frontend/src/components/myFiles/useMyFilesEditorSession.js | lines: 436-440
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0111 [Medium/Suspected] Восстановление версии при открытом редакторе — живой сеанс может перезаписать восстановленную версию
file: WEB-itinvent/frontend/src/components/myfiles/MyFilesVersionHistory.jsx | lines: (none)
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0112 [Low/Confirmed (код)] Устаревший DocsAPI SDK переиспользуется при смене settings.public_path
file: WEB-itinvent/frontend/src/components/myFiles/useMyFilesEditorSession.js | lines: 22-24,259
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0113 [Low/Confirmed (код)] officeUiTheme зафиксирован на mount на весь сеанс — смена темы во время редактирования не применяется
file: WEB-itinvent/frontend/src/components/myFiles/useMyFilesEditorSession.js | lines: 69,459
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0114 [Low/Confirmed (код)] Почтовый office-просмотр не передаёт ui_theme — превью игнорирует тёмную тему
file: WEB-itinvent/frontend/src/components/mail/useMailMessageFileActions.js | lines: (none)
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0115 [Low/Confirmed (код)] Синхронный revokeObjectURL сразу после click — хрупко на iOS Safari (5 мест)
file: WEB-itinvent/frontend/src/components/mail/useMailMessageFileActions.js | lines: (none)
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0116 [Low/Confirmed (код)] block() не снимает readyTimer → устаревшее предупреждение «редактор грузится долго»
file: WEB-itinvent/frontend/src/components/myFiles/useMyFilesEditorSession.js | lines: 147-152
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0117 [Low/Confirmed (код)] Почтовый office-view: цепочка fetch без AbortSignal (контроллер страницы абортит, путь почты — нет)
file: WEB-itinvent/frontend/src/components/mail/useMailMessageFileActions.js | lines: (none)
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0118 [Low/Confirmed (код)] MyFilesVersionHistory: async-действия без защиты от unmount
file: WEB-itinvent/frontend/src/components/myfiles/MyFilesVersionHistory.jsx | lines: 107-135
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0119 [Low/Confirmed (код)] Начальный конфиг редактора не валидирует key/token (путь refresh — валидирует)
file: WEB-itinvent/frontend/src/components/myFiles/useMyFilesEditorSession.js | lines: 263-266 vs 311-335
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0120 [Info/Confirmed] Мёртвый код: MailOfficeAttachmentInlinePreview + buildOfficeInlinePreviewState не используются
file: WEB-itinvent/frontend/src/components/mail/MailOfficeAttachmentInlinePreview.jsx | lines: (none)
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0121 [Low/Confirmed (код)] History-view: проверка аккаунта строже, чем у сессии — user без id всегда «invalid»
file: WEB-itinvent/frontend/src/components/myfiles/MyFilesOfficeHistoryView.jsx | lines: 13,82
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0122 [Info/Confirmed (код)] Deep-link ?edit= обходит проверки preferredWindow/opening
file: WEB-itinvent/frontend/src/pages/MyFiles.jsx | lines: 365-372
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0123 [Medium/Confirmed (код)] MyFiles: drop файлов на строку папки во время активной загрузки запускает параллельную очередь
file: WEB-itinvent/frontend/src/pages/MyFiles.jsx | lines: (none)
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0124 [Low/Suspected] MyFiles: выделение не сбрасывается при смене библиотеки — действия применяются к невидимым файлам
file: WEB-itinvent/frontend/src/pages/MyFiles.jsx | lines: 1097-1099,1153-1155
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0125 [Low/Suspected] MyFiles: deep-link на удалённую/чужую папку — только тост; ?folder= остаётся → повторные ошибки
file: WEB-itinvent/frontend/src/pages/MyFiles.jsx | lines: 320-322
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)
