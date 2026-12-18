## FE-0043 [Low/Confirmed] FeedCommentsPanel: опрос 15 c -> K+1 запрос при K раскрытых ветках
file: WEB-itinvent/frontend/src/components/feed/FeedCommentsPanel.jsx | lines: 130-138
evidence: статический анализ субагента; цитаты кода в audit/frontend/evidence/agent-C-perf-report.md (позиции перепроверены: файл/строки указаны выше)

## FE-0044 [Low/Confirmed] Безымянные tablist («Tab list») на страницах с несколькими наборами вкладок
file: WEB-itinvent/frontend/src/pages/Tasks.jsx | lines: n/a (Tab-наборы без aria-label)
evidence: a11y snapshots: два tablist с именем «Tab list» на /tasks и др.

## FE-0045 [Low/Confirmed] Tasks: каждая вкладка перезабирает список (rapid-switch: 7 кликов -> 10 запросов, 3x sort_by=due_at)
file: WEB-itinvent/frontend/src/pages/tasks/hooks/useTasksListQuery.js | lines: 169 (focus_mode; перезапрос при смене режима)
evidence: network capture: 7 кликов по вкладкам -> 10 запросов; все 200, гонок не видно (последовательные)

## FE-0046 [Medium/Confirmed] ItObjectDetail: сводка «Пароли» без AbortSignal; passwordsAPI.getEntries не поддерживает signal
file: WEB-itinvent/frontend/src/pages/ItObjectDetail.jsx | lines: 58-60
evidence: loadSectionSummary принимает signal, но ветка passwords не передаёт его в getEntries; getEntries вообще без signal — дублирование при remount, не отменяется при смене :objectRef

## FE-0047 [Low/Confirmed] «Эпоха отказа auth» не сбрасывается входом passkey/trusted-device (окно <=12 мин)
file: WEB-itinvent/frontend/src/api/http.js | lines: 61-64,281-283
evidence: resetAuthRejectionEpoch только после /auth/login и /auth/verify-2fa*; passkey (/auth/passkey-login/verify) и trusted-device (/auth/trusted-devices/auth/verify) её не сбрасывают

## FE-0048 [Low/Confirmed] swrCache: force-чтение присоединяется к уже идущему обычному запросу — «Обновить» не гарантирует fetch
file: WEB-itinvent/frontend/src/lib/swrCache.js | lines: 114-117
evidence: статический анализ субагента; цитаты кода в audit/frontend/evidence/agent-D-state-report.md (позиции перепроверены: файл/строки указаны выше)

## FE-0049 [Low/Confirmed] Computers: loadChangesDeferred без abort/cancelled (setState после unmount)
file: WEB-itinvent/frontend/src/pages/Computers.jsx | lines: 950-960
evidence: статический анализ субагента; цитаты кода в audit/frontend/evidence/agent-D-state-report.md (позиции перепроверены: файл/строки указаны выше)

## FE-0050 [Low/Suspected] ChatOpen: createDirectConversation дважды в StrictMode dev
file: WEB-itinvent/frontend/src/pages/ChatOpen.jsx | lines: 56
evidence: статический анализ субагента; цитаты кода в audit/frontend/evidence/agent-D-state-report.md (позиции перепроверены: файл/строки указаны выше)

## FE-0051 [Low/Suspected] swrCache: потребитель может применить «отсоединённый» ответ без перепроверки
file: WEB-itinvent/frontend/src/lib/swrCache.js | lines: 63-77 (invalidateSWRCacheByPrefix: отсоединение in-flight), 120-129 (runDedupedFetch: отсоединённый fetch всё равно резолвится данными вызвавшему — публикация в кэш блокируется, возврат данных нет)
evidence: статический анализ субагента; цитаты кода в audit/frontend/evidence/agent-D-state-report.md (позиции перепроверены: файл/строки указаны выше)

## FE-0052 [Low/Confirmed] Мобильный заголовок /scan-center — «Scan Center» (английский), десктоп — «Контроль документов»
file: WEB-itinvent/frontend/src/pages/scan-center/ScanCenterPage.jsx | lines: 2028
evidence: mobile a11y snapshot: heading «Scan Center»; остальные MobileShellPageHeader — русские

## FE-0053 [Medium/Confirmed] Диалог создания задачи: пустой заголовок (ZWSP), доступное имя — дефолтное «Dialog»
file: WEB-itinvent/frontend/src/components/hub/tasks/TasksCreateDialog.jsx | lines: n/a (DialogTitle отсутствует/пуст)
evidence: a11y snapshot: dialog "Dialog", текст начинается с ZWSP || контраст: «Новая папка»/«Удалить папку»/«Удалить сообщение?» — с корректными заголовками

## FE-0054 [Low/Confirmed] При открытии диалога создания задачи — 2 идентичных GET /hub/users/controllers
file: WEB-itinvent/frontend/src/components/hub/TaskWorkspacePanel.jsx | lines: 235
evidence: network: 2x GET /hub/users/controllers при открытии диалога; два независимых fetch-сайта без дедупа

## FE-0056 [Medium/Confirmed] Удаление/перемещение черновика письма: API 400; путь ошибки в UI существует, но исходная проба его не зафиксировала
file: WEB-itinvent/frontend/src/api/mailMessageActions.js | lines: 28-29
evidence: network: POST /mail/messages/{id}/delete -> 400 и POST /mail/messages/{id}/move -> 400 (черновик, сохранённый из композера) || черновик исчез из папки только после ресинка || console: «Failed to load resource: 400»

## FE-0057 [Low/Confirmed] Панель чтения письма: noWrap-дата наезжает на кнопки «Удалить»/«Ещё действия»
file: WEB-itinvent/frontend/src/components/mail/MailPreviewHeader.jsx | lines: 398-400 (дата noWrap), 403-474 (тулбар)
evidence: геометрия: блок даты 76x42 @ (708,168), pointer-events:auto, перекрывает центры кнопок; клик по центру «Удалить» попадает в дату (потребовался force) || левый мета-блок без minWidth:0 — noWrap-дата расширяется под тулбар

## FE-0058 [Low/Confirmed] Нативные window.confirm для удалений (задачи и др.) vs MUI-диалоги в других местах — непоследовательный паттерн
file: WEB-itinvent/frontend/src/components/hub/TaskWorkspacePanel.jsx | lines: 356
evidence: native confirm перехвачен при удалении тестовой задачи; паттерн встречается в 6+ местах (область шире, чем заявлено изначально)

## FE-0059 [High/Confirmed] Обрыв сети >15 с во время ротации refresh-токена принудительно разлогинивает
file: WEB-itinvent/backend/api/v1/auth.py | lines: 135,1648,1656-1687
evidence: live: офлайн 5+ c на /chat при сессии ~50 мин -> post-online auth/me 401 + auth/refresh 401 -> logout -> /login; localStorage user удалён || консоль: ERR_INTERNET_DISCONNECTED xN, WS failed xN || AUTH_SECURITY_STACK.md:18-19 — задокументированный компромисс («recovered only within the configured grace window»)

## FE-0060 [Low/Suspected] Чат: индикатор потери связи — исходное утверждение «не появляется» вероятно ошибочно
file: WEB-itinvent/frontend/src/components/chat/ChatThreadHeader.jsx | lines: 37-61
evidence: resolveChatConnectionLabel: offline -> «Нет сети» (:40); слушатели online/offline (:46-61) || исходная offline-проба: banner:null — проба с нерелевантным regex

## FE-0061 [Low/Confirmed] Страница входа без landmark <main> (axe landmark-one-main)
file: WEB-itinvent/frontend/src/pages/Login.jsx | lines: n/a (корень рендера Login — div-сеть без <main>)
evidence: Lighthouse a11y 0.9: landmark-one-main; SharedFile.jsx:732 имеет component=main — login (Tailwind) нет

## FE-0062 [Medium/Confirmed] Viewport-мета запрещает масштабирование (maximum-scale=1.0, user-scalable=no) — WCAG 1.4.4
file: WEB-itinvent/frontend/index.html | lines: 7
evidence: Lighthouse meta-viewport failure || закреплено тестом indexHtml.test.js:10-11 — осознанное решение; предложить пересмотр (напр., 16px+ inputs против iOS-зума вместо запрета)

## FE-0063 [Low/Confirmed] /robots.txt отдаёт SPA index.html (IIS fallback)
file: WEB-itinvent/frontend/public/web.config | lines: 150-161
evidence: live GET /robots.txt -> 200 text/html; Lighthouse: robots-txt invalid

## FE-0064 [Medium/Confirmed] Self-XSS через вставку: contentEditable редактор описания задачи (моб.) без перехвата paste
file: WEB-itinvent/frontend/src/components/hub/tasks/MobileCreateDescriptionEditor.jsx | lines: 27-33,81-91
evidence: единственный contentEditable в кодовой базе без onPaste (81-91); начальное значение санируется (:30 markdownToEditorHtml), чтение безопасно (:37 editorHtmlToMarkdown), вставка из буфера — сырой HTML в DOM origin до конве || почтовый редактор paste перехватывает и санирует (sanitizeComposePasteHtml -> DOMPurify)

## FE-0065 [Low/Confirmed] CSP только Report-Only; enforce сломает drawio (нет frame-src)
file: WEB-itinvent/frontend/public/web.config | lines: 186
evidence: Content-Security-Policy-Report-Only; drawio iframe наследует default-src 'self'

## FE-0066 [Low/Confirmed] Почтовые вложения: нет клиентских лимитов размера/типа/количества (IIS 64 МБ режет с неявной ошибкой)
file: WEB-itinvent/frontend/src/components/mail/MailComposeHost.jsx | lines: 993-1008
evidence: файлы добавляются без проверок; web.config maxAllowedContentLength=67108864; в чате лимиты есть (chatHelpers.js:10-11, FeedComposerDialog.jsx:345, ImportDialog.jsx:34)

## FE-0067 [Low/Confirmed] VoiceMeetingSummary: ReactMarkdown без rehype-sanitize
file: WEB-itinvent/frontend/src/pages/voice-video/VoiceMeetingSummary.jsx | lines: 301
evidence: MarkdownRenderer.jsx:12 использует [rehypeSanitize] — здесь нет; прямого XSS нет (react-markdown v9 без rehype-raw), защита держится на дефолтах библиотеки

## FE-0068 [Low/Confirmed] target=_blank из HTML-подписи без гарантированного rel=noopener
file: WEB-itinvent/frontend/src/components/mail/mailHtmlContent.js | lines: 23-24,80-92
evidence: applySafeBlankLinkRel есть только в buildRenderedMailHtml; sanitizeMailHtmlFragment его не добавляет; современные браузеры неявно изолируют opener

## FE-0069 [Info/Confirmed] Клиентские права — UX-слой; обязательна серверная сверка (alwaysGrantedPermissions, rolePermissionFallback, admin-bypass)
file: WEB-itinvent/frontend/src/contexts/AuthContext.jsx | lines: 17-34,132-141,698-707
evidence: hasPermission: role==='admin' -> true; alwaysGrantedPermissions даёт всем ролям mail.access/my_files.write/tasks.create и др.; при отсутствии permissions от сервера — rolePermissionFallback || требует серверной проверки всех routePermissions/adminOnly эндпоинтов (вкл. персональные данные: tickets.personal_data.read, address_book.*)

## FE-0070 [Low/Confirmed] Нет глобального сбора ошибок (window.onerror/unhandledrejection) — только chunk-ошибки
file: WEB-itinvent/frontend/src/main.jsx | lines: 44-54
evidence: unhandledrejection обрабатывает только 'Failed to fetch dynamically imported module'

## FE-0071 [Low/Confirmed] Сырые axios-сообщения могут попасть в UI (fallback)
file: WEB-itinvent/frontend/src/components/mail/mailErrorModel.js | lines: 16-24,72-74
evidence: «Request failed with status code 500»/«Network Error» в fallback; не-HTML не-JSON текст ответа показывается целиком

## FE-0072 [Low/Suspected] 403 приравнен к «сессия отклонена» -> лишние logout
file: WEB-itinvent/frontend/src/api/http.js | lines: 186-189
evidence: isDefinitiveAuthRejection: 401 ИЛИ 403; если сервер отдаёт 403-из-за-прав на auth-цепочке — незапланированный logout

## FE-0073 [Info/Confirmed] quill 2.0.2 pin (история XSS); обвязка безопасна; npm audit не проводился
file: WEB-itinvent/frontend/package.json | lines: 42
evidence: все входы/выходы quill обёрнуты DOMPurify-санитайзерами (MailRichTextEditor.jsx:161-192 и др.)

## FE-0074 [Info/Confirmed] MyFiles: window.open same-origin без noopener (единственное исключение из ~20 вызовов)
file: WEB-itinvent/frontend/src/pages/MyFiles.jsx | lines: 401
evidence: статический анализ субагента; цитаты кода в audit/frontend/evidence/agent-E-security-report.md (позиции перепроверены: файл/строки указаны выше)

## FE-0075 [Info/Suspected] drawio postMessage: при невалидном конфиге ответ на '*' (fail-open edge)
file: WEB-itinvent/frontend/src/components/itObjects/ObjectNetmapTab.jsx | lines: 122-135
evidence: event.source-чек остаётся; при дефолтном embed.diagrams.net origin валиден

## FE-0076 [Low/Suspected] AI-письмо: plain-text body с is_html=true
file: WEB-itinvent/frontend/src/pages/chat/AiMailActionEditDialog.jsx | lines: 119-129
evidence: тело из TextField (plain) отправляется с is_html:true — если сервер не экранирует, пользовательские < станут разметкой у получателя

## FE-0077 [Low/Confirmed] Почта: сохранение черновиков с вложениями (POST /drafts/upsert-multipart) местами 7-26 c (http.slow в логах backend)
file: WEB-itinvent/backend/services/mail_service.py | lines: 4777-4856 (save_draft -> upsert_draft)
evidence: pm2-лог itinvent-backend (http.slow): /drafts/upsert-multipart 7213ms, 7629ms, 7574ms, 26032ms, 22487ms за 19-20.11; 1827ms 22.11

## FE-0078 [High/Confirmed (runtime)] Чат: авто-реотправленное после офлайна сообщение исчезает из ленты отправителя до перезагрузки
file: WEB-itinvent/frontend/src/lib/chatSocket.js | lines: 657,1107-1186 (offline queue + flushQueue); слияние в ленте — useChatThreadMessageMerge.js
evidence: E2E_LOCAL=1 playwright chat-realtime.spec.js «sender is offline» → FAIL на :202 (toHaveCount(1) received 0 за 15 c) || :194-199 прошли — индикатор ⚠ и авто-доставка peer-у работают || trace/screenshot: test-results/chat-realtime-*reconnect-exactly-once*

## FE-0079 [Medium/Confirmed (код)] Чат: loadingOlder залипает true при смене диалога — дозагрузка истории мёртва
file: WEB-itinvent/frontend/src/pages/chat/useChatThreadController.js | lines: 591 (set true),855-859 (finally сбрасывает только если activeConversationIdRef===id),895
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0080 [Medium/Confirmed (код)] Чат: мёртвый TCP-сокет → до ~50 c «подключено» без индикатора обрыва
file: WEB-itinvent/frontend/src/lib/chatSocket.js | lines: heartbeat 25s, maxMissedPongs=2; transport-healthy окно ~60s
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0081 [Low/Confirmed (код)] Чат: pending read-receipt IDs сбрасываются при переключении диалога
file: WEB-itinvent/frontend/src/components/chat/useReadReceipts.js | lines: 112-124,139-172
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0082 [Low/Confirmed (код)] Чат: коллизия typing-таймаутов между диалогами — сброс чужого индикатора
file: WEB-itinvent/frontend/src/components/chat/useChatSocketEvents.js | lines: 543-560
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)

## FE-0083 [High/Confirmed (runtime)] Межвкладочная гонка refresh → отзыв token family → разлогин ВСЕХ вкладок
file: WEB-itinvent/frontend/src/api/http.js | lines: (none)
evidence: probe_refresh_race.mjs (local stack): 3 параллельных POST /auth/refresh с одной кукой → [200,200,401]; далее /auth/me → 401 и во ВТОРОЙ вкладке (тот же cookie jar) → 401 — family отозвана, обе вкладки разлогинены || код: http.js:54,66-76 — refreshInFlight только внутри вкладки; navigator.locks/BroadcastChannel отсутствуют || backend auth.py:135 (_REFRESH_GRACE_MAX_HITS=1), 1648-1676 (grace 15 c → revoke family)

## FE-0084 [Medium/Confirmed (код)] Service Worker обновляется только полной перезагрузкой приложения; уведомление об обновлении — только в Settings
file: WEB-itinvent/frontend/src/main.jsx | lines: (none)
evidence: статическая проверка по file:line (цикл 9, перепроверено вручную)
