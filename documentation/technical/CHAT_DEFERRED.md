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
