## FE-0208 [Low/Confirmed (код)] Notifications: побочный эффект внутри setState-апдейтера — очередь чат-тостов
file: WEB-itinvent/frontend/src/contexts/NotificationContext.jsx | lines: 347-380: мутация chatSerialQueueRef в чистом апдейтере
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0209 [Low/Suspected] Notifications: seen-маркеры не синхронизируются между вкладками → дубли уведомлений
file: WEB-itinvent/frontend/src/contexts/NotificationContext.jsx | lines: 194-196,433-449: чтение один раз, без storage-слушателя; windowsNotifications.js read-then-write без lock
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0210 [Low/Suspected] Смена selected_database в одной вкладке молча меняет контекст остальных
file: WEB-itinvent/frontend/src/api/http.js | lines: 248-251: X-Database-ID из localStorage на каждый запрос; storage-слушатель фильтрует только user (AuthContext.jsx:427-430)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0211 [Low/Suspected] SW регистрируется по абсолютному пути; pathname-проверки игнорируют basename
file: WEB-itinvent/frontend/src/main.jsx | lines: 68 (register /sw.js),24-25 (pathname !== /my-files)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0212 [Low/Suspected] Пользователь с нулевым набором прав после логина попадает в пустой редирект
file: WEB-itinvent/frontend/src/App.jsx | lines: 152-155,237-252: resolveFirstAccessiblePath→/login→PostAuthNavigate→Navigate на тот же путь
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0213 [Low/Suspected] Login: преждевременный авто-submit backup-кода при length>=6 (формат 8-9 символов)
file: WEB-itinvent/frontend/src/pages/Login.jsx | lines: 82-88,1579-1603: isCompleteBackupInput принимает >=6
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0214 [Info/Confirmed (код, dev-only)] Layout: маркер «соединение восстановлено» теряется при StrictMode-двойном init
file: WEB-itinvent/frontend/src/components/layout/MainLayout.jsx | lines: 284: useState(consumeConnectionRestoredMarker) — инициализатор с побочным эффектом
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0215 [High/Confirmed (код)] Почта: inline-изображение теряется из письма после autosave черновика
file: WEB-itinvent/frontend/src/components/mail/MailComposeHost.jsx | lines: 524-539 + MailRichTextEditor.jsx:151-157,228-242 + mailComposeHtml.js:138-145: после saveDraftMultipart blob: отозван, DOM Quill не переписан (эффект выходит по nextValue===valueRef), buildPortableComposeHtml удаляет img как не-cid
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0216 [Medium/Suspected] Почта: редактор стрипает inline-превью с data:/абсолютным URL при синхронизации значения
file: WEB-itinvent/frontend/src/components/mail/MailRichTextEditor.jsx | lines: 45-58 + mailComposeHtml.js:50-54 (REMOTE_RESOURCE_RE https?:|data:)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0217 [Medium/Confirmed (код)] Почта: localDraftDirtyRef засоряется служебными патчами → межвкладочная синхронизация черновика мертва
file: WEB-itinvent/frontend/src/components/mail/MailComposeHost.jsx | lines: 144-152,503,527-538,547,848-853,916-926,978 + mailComposeState.js:150-161 + :465-468
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0218 [Medium/Confirmed (код)] Почта: получатели письма читаются из снапшота до ожидания автосохранения — уходит старый список
file: WEB-itinvent/frontend/src/components/mail/MailComposeHost.jsx | lines: 782-784 (to/cc/bcc до lock) vs 802-814 (тело/вложения из sendState после)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0219 [Low/Confirmed (код)] Почта: автодополнение получателей — searchContacts без .catch → unhandled rejection
file: WEB-itinvent/frontend/src/components/mail/MailComposeHost.jsx | lines: 173-181
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0220 [Medium/Confirmed (код)] Чат: гонка подготовки файлов — guard на render-state теряет уже подготовленные файлы
file: WEB-itinvent/frontend/src/components/chat/useChatFileSending.js | lines: 112-119,137,202-237; аналогично applySelectedImageEdit/resetSelectedImageEdit 274-312,324-355
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0221 [Medium/Confirmed (код)] Чат: инвертированный guard touchCancel/pointerCancel → «призрачный» long-press
file: WEB-itinvent/frontend/src/components/chat/useChatBubbleGestures.js | lines: 189-199 (+таймер 93-97): resetLongPressGesture только при !mobileMessageInteractionsEnabled
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0222 [Medium/Confirmed (код)] Чат: retryFailedMessage без busy-guard → параллельные повторные отправки (файлы — полный re-upload)
file: WEB-itinvent/frontend/src/components/chat/useChatComposerSending.js | lines: 344-409 + useChatFileSending.js:503,538-541 (uploadAttempt не сохраняется)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0223 [Low/Confirmed (код)] Чат: отправка голосового не отменяется и не координируется с отправкой файлов
file: WEB-itinvent/frontend/src/components/chat/useChatFileSending.js | lines: 634-651: sendVoiceFile без AbortController и вне fileUploadAbortRef/sendingFiles
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0224 [Low/Confirmed (код)] Чат: chat-sticker-packs-changed перезагружает паки без guard на размонтирование
file: WEB-itinvent/frontend/src/components/chat/TelegramStickersTab.jsx | lines: 156-164 vs 139-154 (первичная загрузка с cancelled)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0225 [Low/Suspected] Чат: отправка стикера — guard через render-state → возможен двойной send без client_message_id
file: WEB-itinvent/frontend/src/components/chat/TelegramStickersTab.jsx | lines: 354-369,685-728
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0226 [Low/Confirmed (код)] API: getCachedGet не принимает AbortSignal — кэшированные GET неотменяемы
file: WEB-itinvent/frontend/src/api/http.js | lines: 388-419
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0227 [Low/Confirmed (код)] Чат: video-стикер перекачивается при возврате во viewport (src+preload=auto)
file: WEB-itinvent/frontend/src/components/chat/ChatStickerMedia.jsx | lines: 213-227 + useChatStickerMediaActivity.js:97-111
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0228 [Low/Confirmed (код)] Почта: дубли файлов при повторном выборе/drag-drop в композере
file: WEB-itinvent/frontend/src/components/mail/MailComposeHost.jsx | lines: 993-1007: без проверки имени/размера/lastModified
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0229 [Low/Confirmed (код)] Чат: контекстное меню сообщения декларирует role=menu/menuitem без клавиатурной навигации
file: WEB-itinvent/frontend/src/components/chat/ChatMessageContextMenu.jsx | lines: 375-509: нет ArrowUp/Down/roving tabindex
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0230 [High/Confirmed (код, перепроверено)] Аккаунт: ранний return null до хуков при runtime-флаге Desktop → крах рендера «Rendered fewer hooks»
file: WEB-itinvent/frontend/src/pages/account/settings/HubItPwaSettingsCard.jsx | lines: 36 (if(isNativeShellRuntime()) return null до хуков 38-117); ChatNotificationsSettingsCard.jsx:30; platform.js:14-16; desktopBridge.js:905-907 (bridgeReady асинхронный)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0231 [Medium/Confirmed (код)] Аккаунт: isAdmin в useAccountSectionData без toLowerCase → пустые admin-разделы при роли «Admin»
file: WEB-itinvent/frontend/src/pages/account/hooks/useAccountSectionData.js | lines: 69 (=== 'admin' без нормализации) vs accountNavigationConfig.jsx:161-163 (toLowerCase), UserDraftFields.jsx:39
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0232 [High/Confirmed (код, перепроверено)] Аккаунт: падение bulk-загрузки делегатов → сохранение пользователя стирает все связи помощник/зам
file: WEB-itinvent/frontend/src/pages/account/hooks/useAccountSectionData.js | lines: 244-251 (catch→merge с items:[] + console.error),637-644 (updateTaskDelegates из черновика); accountUserModel.js:27-39
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0233 [Medium/Confirmed (код)] Аккаунт: частичный успех create/update пользователя показывается как полный провал
file: WEB-itinvent/frontend/src/pages/account/hooks/useAccountSectionData.js | lines: 586-605,636-666: user создан/обновлён, но падение updateTaskDelegates → «Не удалось создать/обновить» + ok:false
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0234 [Medium/Confirmed (код)] Аккаунт: удаление пользователя без busy-guard → повторный DELETE и ложная 404-ошибка
file: WEB-itinvent/frontend/src/pages/account/admin/UsersTab.jsx | lines: 592-618 (кнопка не disabled) + useAccountSectionData.js:672-686 (нет deleting-state)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0235 [Medium/Confirmed (код)] Аккаунт: тихие отказы валидации в handleSaveDraft — «Сохранить» ничего не делает без объяснения
file: WEB-itinvent/frontend/src/pages/account/admin/UsersTab.jsx | lines: 208-210: username<3, нецелый telegram_id, невалидная квота → return без подсветки
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0236 [Medium/Confirmed (код)] Аккаунт: завершение сессии без подтверждения, включая собственную сессию админа
file: WEB-itinvent/frontend/src/pages/account/admin/SessionsTab.jsx | lines: 149-156: onTerminate из меню строки, без диалога и маркировки текущей сессии
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0237 [Medium/Confirmed (код)] Аккаунт: массовые операции над сессиями без подтверждения (несогласованно с normalize+confirm)
file: WEB-itinvent/frontend/src/pages/account/admin/SessionsTab.jsx | lines: 44-60 (Очистить устаревшие/Удалить неактивные без confirm) vs useAccountSectionData.js:749-753 (normalize с confirm)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0238 [Medium/Confirmed (код)] Аккаунт: loadingMore навсегда застревает при гонке loadMore↔reload — пагинация ломается
file: WEB-itinvent/frontend/src/pages/account/admin/FeedbackAdminSection.jsx | lines: 133-151 (reload бампает requestRef),157-173 (finally сбрасывает loadingMore только при совпадении requestId)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0239 [High/Confirmed (код)] Аккаунт: гонка loadMembers между отделами → «Сохранить начальников» пишет роли в чужой отдел
file: WEB-itinvent/frontend/src/pages/account/admin/DepartmentsTab.jsx | lines: 58-89 (loadMembers без seq-guard),129-142 (handleSaveManagers шлёт draftManagerIds в selectedDepartmentId)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0240 [Medium/Confirmed (код)] Аккаунт: loadLookups без seq-защиты → устаревшие справочники под новой базой
file: WEB-itinvent/frontend/src/pages/account/admin/ItinventReferencesTab.jsx | lines: 349-364 (нет loadSeq в отличие от loadRows 328-345)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0241 [Medium/Confirmed (код)] Аккаунт: гонка openDelete — usage другой записи в диалоге удаления
file: WEB-itinvent/frontend/src/pages/account/admin/ItinventReferencesTab.jsx | lines: 452-464 (openDelete без seq),220,252 (disabled по usage)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0242 [Medium/Confirmed (код)] Аккаунт: сброс графика работы филиала без подтверждения
file: WEB-itinvent/frontend/src/pages/account/admin/WorkSchedulesAdminSection.jsx | lines: 158-170,293-299: иконка сразу вызывает reset→deleteSchedule
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0243 [Medium/Confirmed (код)] Аккаунт: «Обновить»/повторный вход в раздел стирает несохранённые правки .env
file: WEB-itinvent/frontend/src/pages/account/admin/EnvVariablesTab.jsx | lines: 39-46 (эффект сбрасывает draftValues на новый items),232 (onRefresh без dirtyCount) + useAccountSectionData.js:400-404
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0244 [Medium/Confirmed (код)] Аккаунт: черновик IP-allowlist стирается сохранением соседней карточки
file: WEB-itinvent/frontend/src/pages/account/admin/AdminLoginAllowlistSettingsCard.jsx | lines: 24-32 (useEffect по currentIps-новому массиву) + appSettingsModel.js:18 + TransferActReminderSettingsCard.jsx:85
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0245 [Medium/Confirmed (код)] Аккаунт: псевдо-автосохранение групп паролей затирается любым рефрешем
file: WEB-itinvent/frontend/src/pages/account/hooks/useAccountSectionData.js | lines: 845-856 (autosave→return true БЕЗ запроса) + PasswordVaultGroupsSettingsCard.jsx:69,78,29,92
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0246 [Medium/Confirmed (код)] Аккаунт: раздел «Пользователи AD» доступен по ad_users.read, но эндпоинты admin-only → гарантированный 403
file: WEB-itinvent/frontend/src/components/account/accountNavigationConfig.jsx | lines: 88-94 (ad_users.read) vs AdUsers.jsx:135,152-154 (getImportCandidates) vs backend ad_users.py:79-86 (admin-only)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0247 [Medium/Confirmed (код)] Аккаунт: шесть загрузчиков хука без seq/unmount-защиты (databases/env/appSettings/passwordGroups/aiBots/security)
file: WEB-itinvent/frontend/src/pages/account/hooks/useAccountSectionData.js | lines: 202-217,283-302,304-317,319-332,334-361,363-376 (защищены только beginUsers/beginSessions 219-281)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0248 [Medium/Confirmed (код)] Аккаунт: MyFilesStats.load без seq-защиты → старый поиск перезаписывает новый
file: WEB-itinvent/frontend/src/pages/account/admin/MyFilesAdminTab.jsx | lines: 111-125,129-132,140,204
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)
