## FE-0167 [Medium/Confirmed (код)] Feed: hash-эффект комментария повторно дёргает N запросов на каждый 15-с полл
file: WEB-itinvent/frontend/src/components/feed/FeedCommentsPanel.jsx | lines: 130-138,140-166: эффект зависит от items → каждый полл перезапускает; нет cancelled
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0168 [Medium/Confirmed (код)] KB Help: открытие статьи без упорядочивания ответов → показ чужой статьи
file: WEB-itinvent/frontend/src/pages/help/KbHelpSection.jsx | lines: 265-279: openArticle без seq/abort/cancelled; ошибка глотается в setDetail(null)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0169 [Low/Confirmed (код)] KB Help: жёсткий лимит 300 статей без пагинации — тихое усечение базы
file: WEB-itinvent/frontend/src/pages/help/KbHelpSection.jsx | lines: 222-225: limit:300, total игнорируется, индикатора усечения нет
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0170 [Medium/Confirmed (код)] IT-заявки: устаревший фильтр склада фильтрует, пока Select рисует «Все склады»
file: WEB-itinvent/frontend/src/pages/ItPurchaseRequests.jsx | lines: 834 (warehouseRef в запросе),1060-1085 (renderValue показывает «Все склады» при отсутствии в фасетах)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0171 [Medium/Confirmed (код)] IT-заявки: ошибка загрузки детали невидима, когда заявки нет в списке
file: WEB-itinvent/frontend/src/pages/ItPurchaseRequests.jsx | lines: 665-681 (RequestDetail),1136: {error} рендерится только внутри ветки с request
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0172 [Low/Confirmed (код)] Feed: openAnalytics без busy-guard → дубли запросов
file: WEB-itinvent/frontend/src/pages/Feed.jsx | lines: 589-601
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0173 [Low/Suspected] Feed: архив/удаление поста — сравнение id без нормализации типов
file: WEB-itinvent/frontend/src/pages/Feed.jsx | lines: 555,577 (item.id !== post.id) vs patchPost:358-361 (String-нормализация)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0174 [Low/Suspected] IT-заявки: request_ref подставляется в URL без encodeURIComponent
file: WEB-itinvent/frontend/src/pages/ItPurchaseRequests.jsx | lines: 910,946: navigate(`/it/requests/${ref}`)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0175 [Low/Suspected] Docflow: dangling previewObjectUrl.current после отозванного URL
file: WEB-itinvent/frontend/src/pages/Docflow.jsx | lines: 1749+1757-1758
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0176 [Medium/Confirmed (код)] Voice: единый actionBusyKey затирается параллельными действиями → двойной сабмит
file: WEB-itinvent/frontend/src/pages/voice-video/VoiceVideoPage.jsx | lines: 132-142 (runAction без «уже занято»),828-845; VoiceJobsSection.jsx:368,451; VoiceLabelingSection.jsx:196-205
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0177 [Medium/Confirmed (код)] Voice: ретраи в карточке встречи обходят AbortController → stale-запись чужой встречи
file: WEB-itinvent/frontend/src/pages/voice-video/VoiceMeetingDrawer.jsx | lines: 980-1004 (retry* без signal и без base-проверки), cleanup отменяет только transcriptAbortRef
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0178 [Low/Confirmed (код)] Voice: el.play() без .catch → unhandled promise rejection
file: WEB-itinvent/frontend/src/pages/voice-video/VoiceMeetingDrawer.jsx | lines: 849,864,868,~1268
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0179 [Medium/Confirmed (код)] Voice: Space и Delete перехватываются глобально при фокусе на кнопках — кнопки не активируются, Delete удаляет сегмент
file: WEB-itinvent/frontend/src/pages/voice-video/VoiceLabelEditor.jsx | lines: 90-94 (isTypingTarget без BUTTON/A),505-529
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0180 [Low/Confirmed (код)] Voice: Escape в редакторе сбрасывает выделение даже при открытых меню/диалогах
file: WEB-itinvent/frontend/src/pages/voice-video/VoiceLabelEditor.jsx | lines: 530-531: window keydown без проверки Menu/Dialog (ср. защита Monitoring.jsx:131-142)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0181 [Medium/Confirmed (код)] Voice: waveform без pointercancel — застрявший drag на тач-устройствах
file: WEB-itinvent/frontend/src/pages/voice-video/VoiceLabelWaveform.jsx | lines: 81-114,146-148: нет onPointerCancel
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0182 [Low/Confirmed (код)] Voice: navigator.clipboard?.writeText().then — TypeError без Clipboard API
file: WEB-itinvent/frontend/src/pages/voice-video/VoiceLogViewer.jsx | lines: 166-171: ?. защищает только доступ к методу; undefined.then падает; setTimeout не очищается
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0183 [Medium/Confirmed (код)] Voice: getSummary .then без проверки abort → чужая сводка при смене встречи
file: WEB-itinvent/frontend/src/pages/voice-video/VoiceMeetingSummary.jsx | lines: 167-184: signal передан, но then(setSummary) не проверяет aborted (в отличие от :179)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0184 [Low/Suspected] Voice: summary.decisions/open_questions/participants без защиты .length → крах вкладки
file: WEB-itinvent/frontend/src/pages/voice-video/VoiceMeetingSummary.jsx | lines: 221-222,234,313,348,355 (topics защищён :213, остальные — нет)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0185 [Medium/Confirmed (код)] Voice: связь поручения с задачей сохраняется с .catch(()=>{}) — тихая потеря task_id
file: WEB-itinvent/frontend/src/pages/voice-video/VoiceAssignmentsTab.jsx | lines: 242-244
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0186 [Medium/Confirmed (код)] Voice: removeVariant без busy-защиты — двойной DELETE → ложная ошибка
file: WEB-itinvent/frontend/src/pages/voice-video/VoiceLabelQualityPanel.jsx | lines: 82-89,148-152
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0187 [Low/Confirmed (код)] Voice: панели калибровки/качества/лиц — load() без abort и mounted-флага
file: WEB-itinvent/frontend/src/pages/voice-video/VoiceLabelCalibrationPanel.jsx | lines: 78-92; VoiceLabelQualityPanel.jsx:54-68; VoiceLabelFacesPanel.jsx:118-126; VoiceMeetingDrawer.jsx:872-876
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0188 [Medium/Confirmed (код)] Voice: превью лиц кликабельны только мышью — <img onClick> с пустым alt
file: WEB-itinvent/frontend/src/pages/voice-video/VoiceLabelFacesPanel.jsx | lines: 50-68: Box component=img без role/tabIndex/onKeyDown, alt=''
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0189 [Low/Confirmed (код)] Voice: смена порядка сортировки встреч не сбрасывает страницу
file: WEB-itinvent/frontend/src/pages/voice-video/VoiceVideoPage.jsx | lines: 789-790 (onOrderChange=setMeetingsOrder без setMeetingsPage(0)) vs :394-416
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0190 [Low/Confirmed (код)] Voice: загрузка файлов без дедупликации — один файл можно отправить дважды
file: WEB-itinvent/frontend/src/pages/voice-video/VoiceUploadDialog.jsx | lines: 145-150: addFiles фильтрует только расширение
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0191 [Low/Confirmed (код)] Voice: glossary — мутации без busy-защиты + data.items без guard
file: WEB-itinvent/frontend/src/pages/voice-video/VoiceGlossarySection.jsx | lines: 169-185 (нет busy),239 (items.map без ?.)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0192 [Low/Confirmed (код)] Monitoring: isStale считает повреждённую дату «свежей» (NaN > x → false)
file: WEB-itinvent/frontend/src/pages/monitoring/monitoringFormat.js | lines: 17: new Date(value).getTime() NaN → не устарело
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0193 [Low/Confirmed (код)] Monitoring: deletedIds — вечный tombstone; устройство с переиспользованным id не появится
file: WEB-itinvent/frontend/src/pages/Monitoring.jsx | lines: 72,112-113,227-231: Set без очистки по времени/событию
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0194 [Low/Suspected] Monitoring: target.name.split без защиты — target без name роняет всю сетку
file: WEB-itinvent/frontend/src/pages/monitoring/MonitoringDeviceGrid.jsx | lines: 34: displayTargetName защищает, но прямой вызов split — нет
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0195 [Low/Confirmed (код)] Monitoring: диалог устройств — loadFree/change без mounted-флага
file: WEB-itinvent/frontend/src/components/itObjects/ObjectMonitoringDevicesDialog.jsx | lines: 24-31,33-38,40-52
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0196 [Low/Suspected] Monitoring: result.targets.filter без проверки поля — TypeError маскируется generic-ошибкой
file: WEB-itinvent/frontend/src/pages/Monitoring.jsx | lines: 148
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0197 [High/Confirmed (код, перепроверено)] Login: экран backup-кодов после первичной настройки 2FA недостижим — Login размонтируется раньше
file: WEB-itinvent/frontend/src/pages/Login.jsx | lines: 1505-1521 (submitTwoFactorSetup→verifyTwoFactorSetup→applyAuthenticatedPayload→setUser, AuthContext.jsx:557-568) → LoginRoute (App.jsx:237-239) отдаёт PostAuthNavigate → Login unmount ДО setStep(setup_complete); renderSetupCompleteStep — мёртвый код в проде
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0198 [High/Confirmed (код)] Login: обязательная привязка trusted-device (remember-device sheet) недостижима — тот же routing race
file: WEB-itinvent/frontend/src/pages/Login.jsx | lines: 1394-1415,1137-1153,1170-1181,2342-2399: setRememberDeviceOpen(true) при уже установленном user → sheet не рендерится
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0199 [Medium/Confirmed (код)] Login: кастомный диалог «Запомнить устройство» без управления фокусом/Escape/inert
file: WEB-itinvent/frontend/src/pages/Login.jsx | lines: 2342-2399: role=dialog aria-modal без focus trap/autofocus/Escape/aria-hidden фона
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0200 [Medium/Confirmed (код)] Незащищённые Web Storage в горячих путях: интерцептор, restore сессии, route-функции
file: WEB-itinvent/frontend/src/api/http.js | lines: 248 (getItem в request-интерцепторе — ломает КАЖДЫЙ запрос),370; AuthContext.jsx:201,225,270,293; aboutOnboarding.js:36,43,46 из render-функций App.jsx:169,186,244; MainLayout.jsx:1121,1139,1762,1770,1937
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0201 [Low/Confirmed (код)] Login: полный reload вместо SPA-навигации после passkey-входа
file: WEB-itinvent/frontend/src/pages/Login.jsx | lines: 1642,1102-1115: window.location.assign параллельно SPA-навигации PostAuthNavigate
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0202 [Low/Confirmed (код)] Login: утечка window-слушателей в scheduleLoginPresentationRecovery
file: WEB-itinvent/frontend/src/lib/loginPagePresentation.js | lines: 179-195: visibilitychange+pageshow снимаются только при visible-событии; cleanup не вызывается (Login.jsx:1327,1373-1376,1385-1389)
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0203 [Low/Confirmed (код)] Login: 50-мс опрос WebAuthn API работает бесконечно
file: WEB-itinvent/frontend/src/lib/useWebAuthnAvailability.js | lines: 50: setInterval останавливается только при появлении API или unmount
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0204 [Low/Confirmed (код)] Layout: мёртвая зависимость isMailRoute перезапускает весь цикл поллинга
file: WEB-itinvent/frontend/src/components/layout/MainLayout.jsx | lines: 374,1290-1298,1652-1661: isMailRoute в deps, но в теле не используется
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0205 [Low/Confirmed (код)] Layout: частичный сбой refreshBellInbox визуально очищает колокольчик
file: WEB-itinvent/frontend/src/components/layout/MainLayout.jsx | lines: 1327-1359: Promise.allSettled + безусловные setNotifications/setMailNotifications
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0206 [Medium/Confirmed (код)] Layout: оверлей pendingNavigation зависает до 10 с при редиректе целевого роута
file: WEB-itinvent/frontend/src/components/layout/MainLayout.jsx | lines: 607-623,1886-1899: сброс только при pathname===targetPath или таймаут 10 с; PermissionRoute/AboutOnboardingRoute могут перенаправить
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)

## FE-0207 [Low/Confirmed (код)] Layout: бейдж непрочитанной почты завышен до 20 с после прочтения из колокольчика
file: WEB-itinvent/frontend/src/components/layout/MainLayout.jsx | lines: 199 (TTL 20s),1191-1201,1827-1843: markAsRead без applyMailUnreadDelta + без forceMailUnread
evidence: статическая проверка по file:line (цикл 11, агент + ручная перепроверка)
