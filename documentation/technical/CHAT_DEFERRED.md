# Отложенные фрагменты кластера «Чат» (не вошли в интеграцию 2026-12-18)

Источник: preserve/worktree-20261217 (коммит cb6ac1a8). Бэкенд чата в main уже новее
рабочего дерева почти везде (service.py +2976 строк, realtime +133, sticker +672);
портированы только проверенные фронтенд-улучшения. Ниже — что сознательно отложено.

## 1. Управление группами (крупнейший фрагмент, wt-only 592 строки)
- WEB-itinvent/frontend/src/components/chat/ChatContextPanel.jsx — параллельная
  эволюция компонента: модерация, роли, инвайт-ссылки, закрытие групп.
  3 конфликта (370 строк) с main — нужен аккуратный семантический мёрдж.
- Сироты, оживающие вместе с ним: ChatGroupSettings.jsx, ChatGroupMemberList.jsx,
  chatGroupProfile.js.
- Связанные тесты: ChatContextPanel.test.jsx, ChatWorkspace.test.jsx
  (секция «complete chat context panel»).

## 2. Медиа-превью и проводник вложений
- ChatDialogs.jsx (wt-only 13), ChatMediaPreviewDialog.jsx (wt-only 17),
  ChatPageDialogsLayer.jsx (lazy-шим) — текстово мерджатся чисто, но связанные
  тесты (immersive preview chrome, media picker, upload dialog wiring) падают
  без полной цепочки обвязки (useChatDialogsController, ChatMessageContextMenu
  и др.). Тесты: ChatDialogs.test.jsx (3 кейса), ChatMediaPreviewDialog.test.jsx,
  ChatPageDialogsLayer.test.jsx.

## 3. Создание задач из сообщений
- ChatMessageTaskDialog.jsx — сирота, обвязка в ChatPageContent.jsx
  (wt-only ~592-строк параллельная эволюция главной страницы чата,
  отдельный большой мёрдж).

## 4. Обсуждения задач — файловый раздел
- TaskDiscussionFiles.jsx, TaskDiscussionToolbarContext.js — обвязка в деталях
  задачи (hub/tasks), не перенесена.

## 5. Бэкенд-остатки (мелкие, main впереди почти везде)
- service.py wt-only 3, chat_thread_read_store.py wt-only 35, chat_cache.py wt-only 62,
  ai_chat/service.py wt-only 24, action_cards.py wt-only 20 — точечный разбор
  вместе с фронтенд-фазами, которым они нужны.
- ai_chat N-модули (action_card_lookup, bot_catalog, runtime_metrics) — сироты,
  main их не использует; нужны доказательства востребованности перед переносом.

## 6. Отложенные тесты
- tests/test_e2e_chat_parallel_rooms.py — падает на чистом main-бэкенде
  (31/32 остальных проходят) — вероятно требует бэкенд-остатков п.5.
- desktop/Hub.Desktop Native-chat файлы — заморожены регламентом, не переносить.


## Карта фазы 3 (замерено 2026-12-18, после PR #216)

Фаза 3 — единая сцепленная дуга: медиа-превью, задачи из сообщений и socket/state
слой связаны через ChatMessageContextMenu и контроллеры страницы. Делить на
независимые PR получится только после мёрджа меню.

Направленные замеры (wt-only / main-only / конфликты):

- components/chat/ChatMessageContextMenu.jsx — 4 / 135 / 1. Точка входа всей фазы:
  сначала разобрать 135 main-строк, затем вшить wt-интеграцию (4 строки: пункты
  медиа-превью и/или создания задачи).
- pages/chat/ChatPageContent.jsx — 99 / 91 / 9 конфликтов. Самый тяжёлый файл фазы.
- lib/chatSocket.js — 94 / 0 / 1 конфликт-форма (строго аддитивно, чистый выигрыш).
- components/chat/ChatDialogs.jsx — 13/10/0, ChatMediaPreviewDialog.jsx — 17/4/0,
  pages/chat/ChatPageDialogsLayer.jsx — 3/0/0: уже автоматически смержены в стенде
  C:\Project\hubit-integration (рабочие копии, не в git). После мерджа обвязки
  забрать оттуда или перемерджить — проверки: 21/25 зелёных уже сейчас.
- components/chat/ChatFileUploadDialog.jsx — 0/27: main строго новее, порт НЕ нужен.
- ChatMessageTaskDialog.jsx — новый файл wt (создание задач из сообщений).
- Тесты медиа-цепочки: ChatDialogs.test.jsx (13 строк аддитивно),
  ChatMediaPreviewDialog.test.jsx и ChatPageDialogsLayer.test.jsx — новые файлы wt.
- Socket/state оркестрация: main модуляризировал хуки (useChatActiveConversationThreadBootstrap,
  useChatSocketEvents, useChatComposerSending и пр.), в wt той же логики в этих файлах нет —
  примирение архитектур, а не механический мёрдж. Отложенные тесты фазы 1 перечислены выше.

Порядок рекомендуемый: (1) ChatMessageContextMenu; (2) chatSocket.js; (3) ChatPageContent;
(4) контроллеры диалогов/загрузок; (5) медиа-цепочка из стенда; (6) задачи из сообщений;
(7) socket/state оркестрация и отложенные тесты фазы 1.


## Ход работ (обновление после PR #218/#219)

Выполнено:
- ChatMessageContextMenu — графт в main (PR #218). Пункт «Создать задачу» латентен
  до появления onCreateMessageTask со страницы.
- lib/chatSocket.js — в main (PR #219). Конфликт heartbeat разрешён в пользу
  probe-timeout модели wt: тест-файл wt — строгий суперсет main (44/44 заголовков).
  74/74 тестов сокета, 28/28 потребителей.

## Анатомия конфликтов ChatPageContent.jsx (разведано, не мерджено)

c1 — импорты объединить: main (buildChatNotificationRoute, isNativeShellRuntime) +
wt (CHAT_FEATURE_ENABLED, lazy-диалоги включая ChatMessageTaskDialog, ChatReportMessageHost).
c2 — объединить ключи: main ignoreChatQuery + wt taskDiscussion (разные опции контроллера).
c3 — выражение main для syncSessionState + строка wt taskDiscussion.
c4/c5 — порядок деструктуризации: взять main verbatim (emojiPanelMode), перестановка
wt косметическая.
c7/c8 — СЕМАНТИКА: main гейтит правую панель через showDirectProfileDialog (kind==='direct'),
wt — через showProfileDialog (kind==='group'). Это одна идея для разных видов чатов:
вероятное разрешение — оба условия совместно. Проверить, что рендерит
desktopRightPanelContent для групп в каждой версии (в main там панель управления
группой из фазы 2 — не сломать!).
c6 — АРХИТЕКТУРА: main унифицировал в useChatPageLayoutInputs (возвращает
chatPageDialogsLayerProps), wt — useChatSidebarSection/useChatThreadSection с
loadSupport:!taskDiscussion. Конкурирующие модуляризации одного слоя.
c9 — АРХИТЕКТУРА диалогов: main prop-drills через <ChatPageDialogsLayer
{...chatPageDialogsLayerProps}>, wt самодостаточный <ChatPageDialogsSection
source={pageLayoutCtx} onCreateMessageTask=...> внутри ChatGroupDetailContext.Provider.
Ключевая ценность wt-стороны: onCreateMessageTask связывает меню (PR #218) с
setTaskSource — это и есть проводка «задач из сообщений».

Вероятная стратегия разрешения c6+c9: принять архитектуру main (слой диалогов уже
в проде и покрыт), а из wt перенести: (а) taskDiscussion-флаг и его влияние на
loadSupport в сайдбаре; (б) проводку onCreateMessageTask → setTaskSource внутрь
архитектуры main (в layout-inputs хук или в layer props); (в) групповой профиль —
только если не дублирует панель фазы 2. Требует чтения useChatPageLayoutInputs,
useChatSidebarSection, useChatThreadSection, ChatPageDialogsLayer перед мёрджем.
Извлечённые конфликты лежат в artifacts/pagecontent/ рабочего дерева.


---

## Статус на 18.12.2026 (после PR #223) — цепочка задач влита, оркестрация размечена

**Влито и в проде** (хеш B0LVCcss): задача из сообщения end-to-end — меню (#218) →
passthrough диалогов (#222) → проводка в ChatPageContent + ChatMessageTaskDialog +
hubTasks.createTaskFromMessage (#223) → POST /hub/tasks/from-message (бэкенд уже был в main).
Файлы обсуждения задачи (TaskDiscussionFiles, TaskActivityTabs, TaskDetailShell navigation,
TaskDiscussionToolbarContext) — там же. taskInbox-threading в bootstrap-хук вшит графтом
с сохранением SWR-логики main.

### Триаж 34 расходящихся файлов pages/chat (трёхсторонний, base fbf007217b6c)

**Закрыты без работы — wt их не развивал (wt=base), main строго новее (19 файлов):**
AiMailActionEditDialog, ChatPageDesktopLayout, buildChatPagePanesBags, chatEscapeClose,
chatSidebarModel, pickChatPageLayoutSections, useChatActiveConversation,
useChatActiveConversationLifecycleEffects, useChatComposerSelection, useChatComposerUiController,
useChatEscapeClose, useChatNavigationController, useChatPageAnchorScrollBridge,
useChatPageCoreBridge, useChatPageLayoutInputs, useChatPanelsController, useChatStickerSending,
useChatThreadSection, useChatUrlConversationBootstrap.

**Смержены в рамках #222/#223:** ChatPageContent, useChatActiveConversationThreadBootstrap,
useChatPageInitialState, useChatDialogsController.

**Остаток — требуют настоящего мёрджа (MAIN+ и WT+):**

| Файл | main | wt | Что в wt |
|---|---|---|---|
| useChatThreadController.js | 41823 | 47063 | validateTaskHistory — интегрити-проверка кэша треда при входе в обсуждение задачи из инбокса (ревалидирует ≤50 последних сообщений через chatAPI.hydrateThreadMessages, требует живой сокет; без неё taskInbox-проводка из #223 инертна — main-контроллер игнорирует опцию). Плюс прочая закалка треда, ~5KB дельты. КЛЮЧЕВОЙ файл остатка. |
| useChatSidebarDerivedState.js | 8209 | 9517 | +1308 wt — не разобрано |
| useChatSidebarSection.jsx | 5068 | 6250 | +1182 wt — частично влито в #222, остаток не разобран |
| useChatMessageActionsController.js | 16181 | 14764 | main больше; wt-only линии не извлечены |
| useChatPreviewController.js | 16147 | 15188 | main больше; wt-only линии не извлечены |
| useChatSessionPersistenceEffects.js | 6074 | 6245 | +171 wt — не разобрано |
| useChatConversationSyncCallbacks.js | 8594 | 9825 | main=base! wt-only 53 строки seq-aware логики инбокса (unread-counting, presence, action cards). Копия wt 18.12 дала 3/4 теста: падение «enriches an earlier message…» unread 3 vs 2 — вероятно зависит от last_message_seq в первичной REST-загрузке бесед; НЕ вливать без разбора. Тест wt-only, в main теста нет вообще. |

**Микро-графты (каталогизированы, не применены):**
- useChatMessageScrollHighlight.js: 2 строки dispatchEvent('chat-message-reveal') — но слушатель живёт
  в wt-версии components/chat/ChatThread.jsx (releasePin: снятие force-pin-to-bottom при программном
  переходе к сообщению). Пара переносится только вместе; ChatThread.jsx wt +2836 — требует мёрджа.
- useChatPageComposerStack.js: параметр socketStatus рядом с socketStatusRef (1 строка деструктуризации).
- ChatPageRightPanelContent.jsx: key={['group','direct'].includes(kind) ? id : 'context-panel'} —
  перемонтирование панели при смене беседы (1 строка).

### Компонентный слой (components/chat) — не триажен

ChatThread.jsx (+2836 wt), ChatBubble (-22485 main!), ChatComposer (-13885 main),
TelegramStickersTab (-31972 main), ChatMessageList (-5990 main) и др. — отрицательные дельты
значат главным образом эволюцию main; wt-only линии нужно извлекать diff'ом к base,
а не по размеру. Порядок следующей сессии: (1) useChatThreadController по анатомии
validateTaskHistory + прогон его 19+ тестов; (2) SyncCallbacks разбор off-by-one;
(3) sidebar-деривативы; (4) микро-графты пакетом; (5) компонентный слой.

## Status update — merges completed through PR #228 (deployed as assets/index-Dzi3GKZQ.js)

Completed and in production:
- useChatThreadController + useChatSocketEvents orchestration merge (PR #225) — activeRunRef-based AI ordering, recovery machinery, validateTaskHistory; 42/42 + 27/27 green.
- useChatConversationSyncCallbacks wholesale adoption + useChatSidebarDerivedState three-way (PRs #226/#227) — seq-aware previews, U2 folder unread logic.
- useChatComposerSending three-way (PR #228) — ownerRef/userId ownership guards, isTransientChatSendError policy, replacement-socket guard, retry gating on ensureLatestThreadWindow; socketStatus threading via useChatPageComposerStack. 25/25 green.
- useChatMessageActionsController (PR #228) — unified pendingAiActionIdsRef guard covering confirm AND cancel.
- Component micro-grafts (PR #228): ChatThread releasePin listener for chat-message-reveal (dispatcher useChatMessageScrollHighlight already converged — pair is live end-to-end), ChatBubble sourceMessageId prop, ChatCommon TaskShareCard sourceMessageId + audio preload optimization, ChatMessageList MessageRow extraction + range-based buildTimelineItems (format only mounted rows).

Test state at #228: pages/chat 522/522 green, components/chat 848/861 — all 13 remaining failures are pre-existing (7 emoji autocomplete, 3 Telegram-style composer, 2 ChatMessageContextMenu moderation, 1 misc) — all reproduce on clean main.

Remaining inventory (measured vs base fbf007217b6c):
- ChatContextPanel.jsx — BM +1145-972, BW +962-951. The LAST big merge of the campaign. Both sides rewrote heavily; requires careful three-way with per-hunk analysis, fresh session.
- ChatDialogs.jsx — BW +13-3 small tail; verify whether already absorbed by #222 media-chain copies before re-merging.
- Closed with zero wt delta: ChatComposer.jsx (BW+0-0), ChatEmojiPanel.jsx (BW+0-0), ChatDialogsPrimitives.jsx (BW+0-0), ChatComposerRichInput.jsx (main-only NEW), TelegramStickersTab (BW+0-0).
- After ChatContextPanel: final wide verification, then phase 3 is COMPLETE and the wt tree is fully retired.

## CAMPAIGN COMPLETE — PR #230 (deployed)

The line-level sweep of every chat frontend file (pages/chat, components/chat, lib/chat) confirms: **zero wt-only files absent from main, zero unmerged wt-unique logic**. Every remaining difference is either main strictly ahead or convergent evolution with different architecture. The wt tree is fully retired as a merge source.

Final grafts in PR #230:
- ChatThreadHeader portals search/menu actions into the task workspace toolbar via TaskDiscussionToolbarContext when the thread is an embedded task discussion (3 new tests).
- AbortController cancellation in useChatMessageSearch + useChatSidebarSearch; API signal support in chatThreadMessages.searchMessages / chatDirectory.getUsers (getConversations already converged).
- useChatActiveConversationThreadBootstrap: synchronous activeConversationIdRef update (race fix) + needsThreadHydration prefetch fast path, with the wt regression test grafted; main's no-force stale revalidation deliberately preserved.

Files verified closed with wt strictly behind main (sampled direct diffs): ChatContextPanel (profile dialog, media grid, sticker filtering all main-only), ChatComposer, ChatEmojiPanel, TelegramStickersTab, ChatDialogs* (fileInputRef architecture is the OLDER shape — main's self-contained dialog inputs with allowDuplicates + race guards are newer), useChatMessageActionsController (main's reconcileConfirmationError covers mail AND task cards, wt's mail-only variant is narrower; the confirming/pending ref rename is cosmetic), useChatThreadRenderWindow, useChatPageAnchorScrollBridge (memoized bridge = deliberate warm-dock perf fix), useChatPreviewController (downloadRef binding), ChatBubble, ChatMessageList, useChatComposerUiController, useChatThreadSection, useChatStickerSending, useChatForwardMessages, OpenCodeConversationContext, ChatFileUpload*, AiMailActionEditDialog, useChatSidebarSection.

Known remaining test debt (pre-existing, not integration): 7 emoji autocomplete, 3 Telegram-style composer, 2 ChatMessageContextMenu moderation, 1 flaky socket-init timing test (passes ~50%), 1 flaky ChatDialogs attachment preview timing test.
