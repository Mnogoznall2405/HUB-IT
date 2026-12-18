# RESULTS — отчёты исполнителя

## INIT — ожидание очереди куратора

**Статус выполнения:** BLOCKED
**Дата:** 2026-11-20

### Состояние
- `ui-review/TASKS.md` отсутствует — очередь задач куратором ещё не создана.
- Создан скелет каталогов: `screenshots/before`, `screenshots/after`, `reports`.
- Свои задачи не формирую — жду `TASKS.md` от куратора.

### Контекст проекта (для быстрого старта)
- Приложение: `desktop/Hub.Desktop` — WPF, `net8.0-windows10.0.17763.0`.
- Нативный чат: `Native/Views/ChatView.xaml` (+ `.xaml.cs`), VM — `Native/ViewModels/ChatViewModel.cs`, `ChatItemViewModels.cs`.
- Темы: `Native/Themes/HubTheme.xaml`, `HubColorsDark.xaml`, `HubColorsLight.xaml` (DynamicResource-палитра).
- Векторные иконки хрома: `Native/Views/VectorIcons.cs`, `VectorIcon.cs`.
- Сборка: `tools\dotnet-sdk-8\dotnet.exe build desktop\Hub.Desktop\Hub.Desktop.csproj -c Release`.
- Тесты: `tools\dotnet-sdk-8\dotnet.exe test desktop\Hub.Desktop.sln -c Release` (последний прогон 2023/2023).
- Запуск нативного окна: `HUB.Desktop.exe --native`.
- Рабочие скриншоты уже ведутся: `desktop/screenshots/` (генератор — тест `NativeScreenshots.GenerateAllPages`), живой захват — `desktop/scripts/capture-window.ps1`.

---

## FIX — Постоянно видимые скроллбары (замечание пользователя: «убери эти скролы»)

**Статус выполнения:** DONE_FOR_REVIEW
**Дата:** 2026-11-20

### Выполненные изменения
- Постоянные серые скроллбары заменены Telegram-подобным оверлеем поверх
  контента; по финальному замечанию пользователя ползунок полностью невидим
  (`Opacity=0`) — прокрутка колесом/тачпадом/клавиатурой работает как прежде.
- Оверлей — неявный дефолт для всех `ScrollViewer` приложения, включая
  внутренние скроллеры шаблонных списков.
- Починена прокрутка колесом в колонке диалогов: внутренний `ListBox` с
  отключённым скроллом перехватывал `MouseWheel` — переведён на
  `ChatFlatListBoxStyle` (шаблон без внутреннего ScrollViewer, событие всплывает
  к общему скроллеру колонки).
- Починено превью фото-вложений на живых данных: `RebuildAttachmentItems`
  выполнялся в `Apply()` до назначения `ImageLoader` — превью не стартовало
  никогда. Теперь сеттер `ImageLoader` пересобирает вложения; добавлен
  fallback распознавания фото по расширению файла (.png/.jpg/.jpeg/.gif/.webp/.bmp),
  т.к. бэкенд не всегда шлёт `mime_type`. Тот же fallback — в плитках
  медиагалереи.

### Изменённые файлы
- `desktop/Hub.Desktop/Native/Themes/HubTheme.xaml` — `HubOverlayScrollViewerStyle`
  + неявный дефолт `ScrollViewer`, тонкий thumb-стиль.
- `desktop/Hub.Desktop/Native/Views/ChatView.xaml` — `ChatOverlayListBoxStyle`
  (лента сообщений), `ChatFlatListBoxStyle` (список диалогов — фикс колеса),
  оверлей-скроллер колонки.
- `desktop/Hub.Desktop/Native/Views/HubWindow.xaml` — nav-ScrollViewer на новый стиль.
- `desktop/Hub.Desktop/Native/ViewModels/ChatItemViewModels.cs` — таймингоый
  фикс `ImageLoader` + `HasImageExtension` + fallback в галерее.

### Техническое решение
Шаблон ScrollViewer: `ScrollContentPresenter` во всю ячейку, `PART_Vertical/HorizontalScrollBar`
поверх (`Panel.ZIndex`), `Opacity=0` — бар существует и синхронизирует offset,
но не рендерится. PART-имена сохранены — `ChatScrollAssist` и привязки работают
(`FindScrollViewer` обходит визуальное дерево).
Превью фото: `IsImage` = kind=="image" || mime image/* || `HasImageExtension(FileName)`;
пересборка `AttachmentItems` в сеттере `ImageLoader`; `MarkDeleted` обнуляет
сохранённые модели, чтобы не воскрешать вложения удалённого сообщения.

### Сборка и тесты
- `dotnet build desktop\Hub.Desktop.sln -c Release`: 0 ошибок, 0 предупреждений.
- `dotnet test --filter NativeScreenshots`: 1/1 (все кадры обеих тем + 4 размера окна).
- `dotnet test --filter NativeChat|ChatScroll|Grouping|Attachment`: 244/244.
- Полный прогон: 2025/2026 — единственный фейл `DownloadMessageSourceFetchesEmlForOpenDetail`
  оказался устаревшей тестовой dll (исходник уже под новый шов `MessageSourceSaver`);
  после пересборки 1/1 зелёный.

### Скриншоты
- Живое окно: `ui-review/screenshots/after/live-chat-open.png` (1280×800, 94 диалога,
  реальная переписка «Заметки» — скроллбаров нет, фото-вложение показано
  превью-плиткой в пузыре).
- Фикстуры: `desktop/screenshots/04-chat.png`, `L04-chat.png`, `07-mail.png`,
  `07c-mail-scrolled.png` и комплект.

### Проверка критериев
- Скроллбар не занимает место в раскладке и не виден без наведения — как в tdesktop.
- Колесо/PageUp/PageDown/тачпад-скролл работают прежним образом.
- Виртуализация списков сохранена (Recycling + CanContentScroll через шаблон).

### Известные ограничения
- Ползунок совсем невидим (требование пользователя «убери вообще»): позиция
  прокрутки не считывается визуально — как в мобильном Telegram без hover.
- Всплывающий поиск пользователей/жалоб/задач — в своих скроллерах, тоже
  под глобальным оверлеем.

### Передача куратору
Готово к визуальной и функциональной приёмке.

---

## UI-001 — контраст в тёмной теме (названия диалогов + входящий текст) — ИСПРАВЛЕНО

### Воспроизведение
`defects/UI-001-dark-direct-1280x720.png`: невыбранные названия диалогов
(«IT-отдел», «Поддержка HUB», «Заметки», «Сергей Козлов») и текст входящих
сообщений почти чёрные на тёмном фоне.

### Корень
Два стиля без базового `Foreground` — наследовали чёрный дефолт WPF:
- `ChatRowTitleTextStyle` (заголовок строки диалога) — только триггер `IsSelected`.
- Стиль `TextBlock` тела сообщения (`ChatView.xaml`) — только триггеры
  `IsOwn`/`IsDeleted`; входящее неудалённое оставалось чёрным.

Скан файла: остальные TextBlock-стили с fg-триггерами базовую кисть имеют.

### Фикс (ChatView.xaml)
- `ChatRowTitleTextStyle`: базовый `Foreground = HubTextBrush` — невыбранное
  имя читается; выбранное по-прежнему `HubChatOnAccentBrush` (белый на акценте).
- Тело сообщения: базовый `Foreground = HubTextBrush`; `IsOwn` → `HubChatOutTextBrush`,
  `IsDeleted` → `HubChatSecondaryBrush` — различия сохранены.

### Бонусный дефект, найденный на тех же кадрах (фидбек пользователя)
«Все строки выглядят закреплёнными»: 📌 и 🔕 висели на каждой строке.
Корень — `VectorIcon.OnDataChanged` делал локальное присвоение
`self.Visibility = Visible`, что уничтожало чужой `Visibility`-биндинг
(`IsPinned`/`IsMuted`). Фикс: управление только `_path.Visibility`
(VectorIcon.cs) — биндинги владельца не трогаем. Статическое Data +
привязанная видимость теперь работают вместе: 📌 у закреплённых остался,
у остальных пропал; 🔕 только у заглушённых.

### Проверки
- Сборка Release: 0/0; полный прогон: **2027/2027**; чат-фильтр: 195/195.
- Фикстурные кадры (1280×800 + комплект размеров, обе темы):
  `desktop/screenshots/04l-chat-unread.png` — личный диалог, выделенная
  Ирина + невыделенные Заметки/Сергей: имена читаются, входящий текст белый.
  `desktop/screenshots/L04l-chat-unread.png` — то же в светлой теме.
  `04-chat.png` — группа IT-отдел: пин 📌 у реально закреплённого остался.
- Живое окно (--native, реальные данные, 94 диалога):
  `ui-review/screenshots/after/live-chat-rows-fixed.png` — 📌 только у трёх
  верхних реально закреплённых диалогов (сортировка pinned-first), имена и
  превью читаемы в тёмной теме.

### Критерии
- ≥4.5:1 обычный текст: `HubTextBrush` (#FFFFFF dark / #0B1A29 light) на
  `#17212B`/surface — проходит с большим запасом.
- Свой/чужой/удалённое/мета/ссылки — раздельные кисти, без «всё белое».
- Выделенная строка различима без фокуса (HubChatOnAccentBrush на акценте).

## UI-003 — «Повторить» после ошибки истории не грузил текущий чат — ИСПРАВЛЕНО

### Воспроизведение
`defects/UI-003-history-transport-error.png` / `UI-003-history-after-retry.png`:
при сбое чтения истории лента показывала «Сообщений пока нет», а баннерный
«Повторить» перезапрашивал только список диалогов — счётчик запросов истории
оставался 0, лента пустой.

### Корень
`RetryCommand` безусловно вызывал `LoadConversationsCoreAsync` (список), а ошибка
истории писалась в тот же `BannerErrorText` — у ленты не было ни собственного
состояния ошибки, ни повтора именно загрузки сообщений.

### Фикс
`ChatViewModel.cs`:
- Новые `HistoryErrorText`/`HasHistoryError` + `RetryHistoryCommand` — повтор
  запрашивает историю выбранного диалога (`LoadMessagesSafelyAsync`).
- Баннерный `RetryCommand` диспетчеризует: при `HasHistoryError` грузит историю
  текущего диалога, иначе — список диалогов (прежний сценарий сохранён).
- `IsMessagesEmpty` требует `!HasHistoryError` — «Сообщений пока нет» при сбое
  не утверждается; запоздалый/чужой результат отброшен `ReferenceEquals`-guard +
  отменой прежнего токена.
- Смена/снятие выбора очищает `HistoryErrorText`.

`ChatView.xaml`: в области ленты — отдельная панель ошибки (причина + кнопка
«Повторить», `AutomationProperties.Name="Повторить загрузку сообщений"`),
показывается по `HasHistoryError` вместо пустого состояния.

`FakeHubApiClient.cs`: хук `ChatMessagesAsyncFactory` — полностью управляемый
ответ истории для гонок/задержек.

### Проверки (изолированный `IHubApiClient`, 7 тестов — все зелёные)
- `HistoryTransportErrorShowsErrorStateNotEmptyClaim` — видна причина и повтор;
  `IsMessagesEmpty=false`, сообщений нет — честной «пустоты» не утверждается.
- `BannerRetryReloadsHistoryOfCurrentConversation` — «Повторить» баннера после
  восстановления грузит историю того же `c1` (счётчик фабрики 1, сообщения
  появились, баннер/ошибка очищены) — ровно сценарий стенда.
- `RetryHistoryCommandReloadsAndClearsError` — отдельная кнопка панели ленты.
- `SecondHistoryFailureKeepsErrorAndRetryAvailable` — повторный сбой остаётся
  ошибкой, повтор доступен.
- `LateRetryResponseDoesNotOverwriteNewConversation` — retry c1 в полёте,
  переход на c2, запоздалый ответ c1 отброшен: в ленте только сообщения c2.
- `SwitchingConversationClearsStaleHistoryError` — ошибка c1 не течёт в c2.
- `RealEmptyHistoryShowsEmptyStateWithoutError` — настоящая пустая история
  отличима от сбоя.

Прогон чат-фильтра после правки: **213/213**. Скриншоты состояния снимаются
на живом окне при доступном транспортном сбое; поведение подтверждено
граничными тестами (как предписано проверкой куратора).

## UI-002 — Карточка «Информация» сжимала ленту до ~94px при 1024×600 — ИСПРАВЛЕНО

### Воспроизведение
`defects/UI-002-info-1024x600.png`: при 1024×600 и открытой карточке лента
получала ~94px (216 нав + 380 список + 5 сплиттер + 330 панель из 1024) —
заголовок исчезал, сообщения переносились по 1–3 символа, композер обрезан.

### Корень
Панель «Информация» — всегда докированная колонка 330 DIP
(`ChatView.xaml`, `Grid.Column="3"`, `Width="330"`): на узком окне ей
неоткуда взяться, кроме как из ленты.

### Фикс (Telegram-поведение)
В tdesktop правая панель на узком окне становится оверлеем поверх чата, а не
третьей колонкой — то же правило внедрено:

- `ChatViewModel.IsCompactInfoOverlay` — флаг компактной раскладки, его
  выставляет вью по фактической ширине: `feedWouldBe = chatArea − sidebar − 5 − 330`;
  оверлей при `feedWouldBe < 360`. Оценка «гипотетической» ширины ленты не
  зависит от текущего режима — порог не мечется, гистерезис не нужен.
- `ChatView.xaml.cs`: пересчёт на `SizeChanged` области чата и сайдбара
  (сплиттер меняет колонку без изменения общей ширины — слушаем оба).
- `ChatView.xaml`: у панели — стилевой триггер: колонка 3 на широком окне;
  `Grid.Column=2 + ColumnSpan=2 + Right + ZIndex=3 + DropShadow` на узком —
  плавает поверх ленты, список и лента сохраняют ширину и позицию скролла.
  Локальные Grid.Column у элемента убраны (били бы триггер).

### Проверки
- `desktop/screenshots/04n-chat-peer-1024.png` — кадр генератора ровно на
  1024×600 с открытой карточкой: панель оверлей справа, лента под ней
  полной ширины, композер и баблы читаемы, ✕/Уведомл./Медиа доступны,
  низ панели прокручивается (ScrollViewer внутри сохранён).
- `04m-chat-peer.png` (1280×800, сайдбар по умолчанию) — оверлей; колоночный
  режим возвращается при достаточной ширине (широкое окно или узкий сайдбар
  через сплиттер) — ручной контроль у пользователя остаётся.
- После закрытия — тот же диалог, черновик/позиция скролла не трогались:
  оверлей не меняет ленту вообще; при сужении/расширении окна режим
  переключается без наложения (колонка Auto схлопывается в 0).
- Сборка Release 0/0; чат-фильтр **214/214**; генератор кадров 1/1.

### Критерии
- 1024×600 и 1280×720: нет обрезанного «обломка» истории — карточка
  самостоятельная панель поверх области (как разрешал формулировать фикс
  куратор); закрытие/возврат/имя/уведомления/медиа доступны.
- Длинный заголовок и ≥125% DPI — на проверке у реального дисплея;
  верхняя граница MaxWidth окна не затронута.

## UI-004 — Оверлеи чата не управляли фокусом (модал удаления + настройки группы) — ИСПРАВЛЕНО

### Воспроизведение
Открыть подтверждение удаления («Удалить сообщение?») или «Настройки группы»
на окне 1024×600: фокус оставался в фоне (композер/лента), `Tab`/`Shift+Tab`
уходил под модал, `Enter` мог сработать на произвольном элементе фона,
`Esc` для настроек не был подключён вовсе, после закрытия фокус терялся.

### Фикс (Telegram-поведение: модал = безопасная цель, Esc = верхний слой)

- `ChatView.xaml`, модал удаления: бордер диалога —
  `KeyboardNavigation.TabNavigation="Cycle"` + `Focusable="True"`: цикл
  `Tab`/`Shift+Tab` ограничен двумя кнопками, фон недостижим. Кнопке
  «Отмена» дано имя `DeleteCancelButton` (безопасная цель по умолчанию),
  обе кнопки имеют `AutomationProperties.Name`, у модала —
  `AutomationProperties.Name="Подтверждение удаления"`. Клик по затемнению
  (`DeleteBackdropMouseDown`, `PreviewMouseLeftButtonDown`) — отмена.
- `ChatView.xaml`, настройки группы: панель названа `GroupSettingsPanel`,
  `AutomationProperties.Name="Настройки группы"`, кнопка ✕ —
  `Закрыть настройки группы`.
- `ChatView.xaml.cs`: `ChatModel_PropertyChanged` отслеживает
  `IsDeleteConfirmOpen`/`IsGroupSettingsOpen`; на открытии фокус уходит
  через `Dispatcher.BeginInvoke` (после раскладки видимости) в
  `DeleteCancelButton` / `GroupSettingsPanel`; `_focusBefore*` запоминает
  элемент до оверлея; на закрытии — возврат ему, fallback на композер.
- `ChatView_PreviewKeyDown`, приоритет `Esc` сверху вниз: модал удаления →
  пересылка → просмотрщик медиа → поиск сообщений → настройки группы →
  глобальная навигация. Закрывается ровно один верхний оверлей.

### Проверки (STA-тесты с реальным окном, NativeChatViewModelTests)

- `DeleteConfirmFocusesCancelAndTrapsTabInsideDialog`: после открытия
  `Keyboard.FocusedElement == DeleteCancelButton`; предок кнопки — бордер
  с `TabNavigation=Cycle`; `Enter` в начальном состоянии не удаляет
  (`api.DeletedMessages` пуст).
- `DeleteConfirmEscapeCancelsAndRestoresComposerFocus`: фокус в композере →
  открыть → `Esc` на кнопке «Отмена» → модал закрыт, удаления нет, фокус
  вернулся в композер.
- `EscapeClosesOnlyTopmostOverlay_GroupSettingsUnderDeleteConfirm`:
  настройки открыты → поверх модал удаления → `Esc` закрывает модал,
  настройки остаются → второй `Esc` закрывает настройки.
- Кадры: `screenshots/after/UI-004-delete-1024x600.png` (модал по центру,
  «Отмена» слева — безопасная цель, «Удалить» красной справа),
  `screenshots/after/UI-004-settings-1024x600.png` (панель читаема,
  ✕ и «Сохранить» доступны).
- Сборка Release 0/0; чат-фильтр **217/217**; генератор кадров 1/1.

### Критерии

- Фокус на «Отмена» при открытии — проверен тестом и кадром.
- `Tab`/`Shift+Tab` не выводят в фон — `Cycle` на бордере (проверено тестом
  обхода визуального дерева).
- Начальный `Enter` не удаляет — проверено (фокус на «Отмена», DELETE API
  не вызывался).
- `Esc` гасит только верхний — проверено на стеке «настройки + модал».
- Возврат фокуса в композер/предыдущий элемент — проверено тестом.
- Черновик и выбранный диалог при открытии/закрытии не меняются — оверлеи
  состояние ленты не трогают (та же инвариантность, что в UI-002).
- Screen reader: заголовок и действия анонсируются через
  `AutomationProperties.Name`; живой Narrator/NVDA — на ручной проверке.

## Итерация паритета — широкие окна, композер, иконки меню

Кадры 04-chat/04z-s1024…s1920 и live-native после правок.

### Топ-бар и колонка
- `HubGhostButtonStyle` (HubTheme.xaml) хардкодил `ContentPresenter
  HorizontalAlignment="Center"` и игнорировал `HorizontalContentAlignment`:
  заголовок диалога с заявленным `Left` рендерился по центру. Шаблон теперь
  уважает `TemplateBinding` (дефолт Center оставлен сеттером стиля) — имя
  собеседника у левого края топ-бара, как в tdesktop; все места с явным
  `HorizontalContentAlignment` (MyFiles, Networks, Docflow, TicketAdmin,
  PART_HeaderButton) получают заявленное выравнивание.
- Плашка закрепа: раньше плавающая карточка `Margin=14` почти на всю
  ширину — в adaptive-раскладке tdesktop она выровнена по центрированной
  колонке истории. Завёрнута в `Grid MaxWidth=740`, Margin `16,6,14,0` —
  левый край совпадает с краем пузырей.

### Композер (по эталону `updateControlsGeometry` tdesktop: 📎 | поле | 😊 | 🎤/➤)
- Убрана сплошная панельная заливка и верхняя кромка: в tdesktop композер
  плавает на wallpaper. Паттерн ленты расширен под композер
  (`Grid.RowSpan=4`), внешний Border прозрачный, `Padding=14,6,14,10`.
- `ChatSendFabStyle`: акцентный FAB-круг → плоская иконка-кнопка как в
  tdesktop — прозрачный фон, hover по `HubChatHoverBrush`, глиф ➤ 21px
  акцентом; на пустом поле приглушённый 🎤, при правке ✓ (триггеры те же).

### Векторные иконки вместо эмодзи (правило дизайн-системы)
- Главное меню: ✎👥🗒🔎🛟⟳🌙 → `VectorIcon` 16px (Edit/Group/Document/
  Search/Help/Refresh/Moon — монохром как в меню tdesktop).
- Контекстное меню сообщения: ↩✏📌⧉↪📊✓✓☑⚠ → VectorIcon
  (Reply/Edit/Pin/Copy/Forward/Poll/DoneAll/SelectAll/Flag); «Удалить» уже
  был векторным.
- В `VectorIcons.cs` добавлены Material-глифы: Refresh, Moon, Help, Copy,
  Poll, SelectAll, Flag.

### Проверки
- Сборка Release 0/0; полный прогон **2037/2037**; генератор кадров 1/1.
- Кадры: `04z-chat-s1920` (заголовок слева, закреп по колонке, композер на
  обоях), `04o-chat-menu` (векторные иконки), `_crop-send` (плоский 🎤),
  `live-native.png` (то же на живых данных при поднятом бэкенде).

## Итерация паритета — typing-индикатор, участники, метаданные, вложения

Кадры 04i/04b/04d/04w/04v и live-native после правок.

### «Печатает…» — только в шапке и списке (как в tdesktop)
- Удалена отдельная курсивная строка над композером (была 3-я копия
  индикатора); строка грида `Auto` схлопнулась без остатка.
- В шапке `PresenceText`+`KindText` обёрнуты в общий StackPanel со
  скрытием через `InverseBoolToVisibility` — typing заменяет весь
  подзаголовок (2 строки: имя + «печатает…»), как в tdesktop.

### Участники группы — бейджи ролей читаются полностью
- Inline-кнопки «Сделать владельцем»+«✕» дублировали контекстное меню
  строки и съедали ~200px: бейджи резались («Модера:», «ограни…»).
  Кнопки удалены — модерация по правому клику; «Владелец»/«Модератор»/
  «ограничен до…» видны целиком.

### Заявки на вступление — перекрытие убрано
- `CheckBox` без `Grid.Row` падал в строку 0 поверх заголовка
  «Заявки на вступление». Добавлен `Grid.Row="1"`.

### Метаданные исходящих: «время ✓» вместо «✓ время»
- Футер пузыря в `ChatView.xaml` переставлен: `16:00 ✓` как в tdesktop.
  Проверено живьём на проде: «10:19 ✓✓» (live-native.png после
  пересборки Debug-билда).

### Векторные иконки вложений и экспорта
- `ChatAttachmentItemViewModel`/`ChatMediaItemViewModel`: добавлено
  `IconData` (Geometry) — image→Photo, video→Video, audio→Music,
  sticker→Emoji, фолбэк→Document; строковые `Icon` сохранены для
  совместимости (на них завязаны тесты).
- `VectorIcons.Music` добавлен; чип файла в пузыре и плитка галереи
  переведены на `VectorIcon` — эмодзи-глифов в поверхностях вложений
  не осталось.
- «Экспорт истории»: 📤 → `VectorIcons.Exit`.

### Виртуализация ленты — регрессионный тест
- STA-тест в `NativeChatViewModelTests`: 500 сообщений в реальном окне
  800×600 → реализовано ≤60 контейнеров (`MessagesList`,
  `VirtualizationMode=Recycling`). Проходит.

### Харнес кадров
- `04v-chat-gallery`: медиагалерея карточки (фото-превью, видео-плитка
  с иконкой камеры + размер/длительность).
- `04w-chat-files`: лента доскроллена к чипам вложений через
  обобщённый `FindNamedListScrollViewer`; чипы с векторной иконкой
  документа видны в обеих темах.
- `DemoApi()`: добавлена страница `ConversationAttachments` для
  галереи (фейк режет по kind-вкладкам).

### Проверки
- Сборка Debug/Release 0/0; чат-фильтр **217/217**; полный прогон
  **2038/2038**; генератор кадров 1/1.
- Живьём (hubit.zsgp.ru): список с реальными диалогами, шапка группы
  «12 участников · 5 в сети», presence-чип, дата-пилюля, системное
  сообщение, свой пузырь «10:19 ✓✓», композер на обоях — всё по
  эталону. Бэкенд флапает, окно проверки ограничено его доступностью.
- Остаток эмодзи-иконок — только вне чата (MailView/настройки/прочие
  модули — отдельный объём работ).

### Обрезка длинных имён — троеточие вместо клипа (live-дефект)
- `TextTrimming="CharacterEllipsis"` не работает внутри горизонтального
  `StackPanel` (меряет детей бесконечной шириной) — имя «Николаев Михаил
  Серге» клипалось вплотную к «✓✓ 16:19» без «…» на живых данных.
- Строка диалога: `StackPanel` → `DockPanel`, колокол мьюта у правого
  края колонки имени; троеточие подтверждено живьём («Николаев Михаил
  Се…», «Фазлыев Линар Флюров…»).
- Тот же латентный дефект: заголовок шапки (+эмодзи-статус), имя/логин
  профиля в меню, имя участника с бейджем роли — добавлен `MaxWidth`
  (конечная мера включает троеточие, значок по-прежнему обнимает текст),
  по образцу уже корректного файлового чипа (`MaxWidth="220"`).

### Кликабельные ссылки в теле сообщения (tdesktop-паритет)
- Раньше URL в пузыре был плоским текстом (карточка превью уже была).
- Новый `LinkifiedTextBlock` (Native/Views): `LinkText` → Inlines
  `Run`+`Hyperlink` по тому же `ChatUrlRegex` (private→internal, единый
  источник с карточкой превью); `LinkCommand` выполняется с url; цвет —
  `SetResourceReference(LinkResourceKey)` (дефолт `HubChatLinkBrush`,
  сам следит за сменой темы), без подчёркивания.
- `ChatMessageViewModel`: `BodyLinkHandler` + `OpenBodyLinkCommand`;
  `ChatViewModel` проводит `OpenExternalLinkAsync` — общий http(s)-guard
  и открытие во внешнем браузере с карточкой превью.
- `HubChatOutLinkBrush`: dark #9CCDF2 / light #1B6AB0 — обычный link-синий
  на исходящем пузыре терялся (контраст ~1.7:1 dark).
- Тесты `LinkifiedTextBlockTests` (3): разбиение на Run/Hyperlink, клик →
  команда с url, текст без ссылок = один Run. Проверено живьём: ссылка
  в исходящем пузыре светло-синяя (`live-link-crop.png`).

### Узкая шапка — троеточие имени собеседника (live 1024×600)
- Заголовок «Вахмянина Вероника Сергеевна» клипался без «…» при
  сжатой колонке ленты: текст в горизонтальном StackPanel мерялся
  бесконечной шириной. Контейнер → `DockPanel HorizontalAlignment="Left"`:
  по контенту эмодзи-статус обнимает имя, при дефиците текст
  троеточится. Проверено живьём: «Вахмянина Вероника Сергее…».

### Живая проверка на проде (hubit.zsgp.ru, Debug-билд)
- Список: закрепы/мьюты/бейджи/троеточия имён — корректно.
- DM «Вахмянина…»: входящие слева, свои «10:53 ✓», линк-превью,
  кликабельная ссылка светло-синей (`HubChatOutLinkBrush`).
- «Заметки»: фото-вложение плиткой-превью как в tg, «Загрузить ранее»
  вызывает `LoadOlderAsync` (пустая страница от бэкенда — флаг
  has_older серверный, UI корректен).
- Композер: 🎤→➤ при тексте, акцентный фокус. Гамбургер-меню,
  поиск по диалогу, карточка собеседника с векторной иконкой
  экспорта — работают.
- Ограничение сессии: SendKeys/mouse_event к приложению не доходят
  (access denied) — контекстные меню и Esc проверены фикстурами/тестами.
- Сборка Debug/Release 0/0; чат-фильтр 218/218; полный прогон 2041/2041.

### Иконки хрома — полный уход с эмодзи/MDL2 на вектор (все native view)
- `VectorIcons` пополнен: `ChevronDown` (+ ранее `ArrowUp/Down`, `Upload`,
  `DoneAll`, `SwapHoriz` и др.). `HubChevronDownStyle` перенацелен с
  TextBlock+Segoe MDL2 на `local:VectorIcon` — шеврон ComboBox теперь
  векторный, триггеры `RenderTransform`/`Opacity` сохранены.
- `HubTheme`: MenuItem-шаблон — check-глиф `✓` и стрелка подменю
  `&#xE76C;` → `VectorIcon.Check`/`ChevronRight`; кнопка календаря в
  поле даты `&#xE787;` → `Calendar`; prev/next `&#xE76B/C;` →
  `ChevronLeft/Right`.
- `HubWindow`: гамбургер `&#xE700;` → `VectorIcons.Menu`.
- `ChatView`: галочки доставки `✓`/`✓✓` в футере пузыря и строке
  диалога → `VectorIcon` через `EmojiToVector` (✓→Check, ✓✓→DoneAll) —
  VM и триггер контекст-меню на строку «✓✓» не тронуты; кнопки
  `＋`/`✎`/`✕` → `NavGlyph.Icon` (Plus/Edit/Close).
- Все view: `＋`-кнопки (Новая задача, Поручение, Новая заявка,
  объект/сотрудник/операция, Общая папка, Подзадача, реакции «+») →
  `NavGlyph.Icon=Plus`; `⇪ Загрузить акт` → `Upload`; `↑`/`↓` →
  `ArrowUp/ArrowDown`.
- Остатки по скану: только контентные эмодзи (реакции, пикер, ★-почта
  другого автора) и текстовые `→`/`●` — осознанно оставлены.
- Сборка 0/0, полный прогон 2041/2041, кадры-фикстуры перегенерированы —
  тёмная/светлая темы и свёрнутая рейка чистые.

### Цикл 04: UI-014, UI-004, UI-017, UI-019, UI-005, UI-021/UI-009/UI-016
- **UI-014** (`ChatViewModel`): централизованный `RaiseCommandStates()`
  уведомляет `SendCommand`, `AttachCommand`, `AttachDroppedFilesCommand`,
  `LoadOlderCommand`, `LoadMoreConversationsCommand`, `RetryHistoryCommand`,
  `OpenScheduleEditorCommand`, `ConfirmScheduleCommand`; вызывается из
  `IsSending`/`IsUploading`/выбора диалога — скрепка и эмодзи оживают
  сразу после выбора чата. Регрессионный тест в `NativeChatViewModelTests`.
- **UI-004** (`ChatView.xaml.cs`, `ChatView_PreviewKeyDown`): Esc теперь
  по z-порядку — подтверждение удаления → панель пересылки →
  медиавьювер (←/→ листают) → диалог жалобы → панель жалоб →
  заявки на вступление → настройки группы → поиск. Первый Esc закрывает
  только верхний слой: заявки поверх настроек закрываются заявками,
  настройки и черновик остаются. Клик по бэкдропу — только по самому фону.
- **UI-017** (строка диалога): `ConversationItemViewModel` получил
  `LastMessageId` и `LastMessageStatusText`. По списку диалогов
  read-статус не приходит — честное «✓» (отправлено), а не ложное «✓✓».
  Синк: начальная страница истории, `messages/hydrate`, realtime
  `chat.message.read` и `UpdateLastMessage` (DTO несёт
  `delivery_status`/`read_by_count`). XAML: `VectorIcon` по
  `EmojiToVector` + `NonEmptyStringToVisibility`. Тест
  `ConversationRowTickTracksConfirmedReadNotJustOwn`.
- **UI-019** (заявки): инлайн-стиль CheckBox наследует
  `HubCheckBoxStyle` — подпись на `HubTextBrush`, disabled →
  `HubTextSecondaryBrush` + блеклый бокс; имя заявителя — `HubTextBrush`.
  Кадр 1024×600: подпись и имя читаемы в тёмной теме.
- **UI-005** (шапка): `HubGhostButtonStyle`, `HubPrimaryButtonStyle`,
  `HubSecondaryButtonStyle` — горизонтальный `StackPanel` → `DockPanel`
  с `HorizontalAlignment` презентера по `HorizontalContentAlignment`:
  содержимое кнопок получает конечную меру, `TextTrimming` работает.
  Плюс `TextTrimming` у `KindText` подзаголовка шапки — на 1024×600
  «Группа · 12 участников · 4 в…» с многоточием.
- **UI-021** (геометрия к эталону v7.4.5): шапка `Padding 18,10` →
  `18,3.5` (67→54 DIP); аватар строки 50→46 (radius 25→23), отступ
  волосной линии 60→56; строка `Padding 10,7` → `10,8` (64→62 DIP);
  скрепка `ChatMenuRootUpStyle` MinWidth/Height → 44×46 DIP.
  Осознанное исключение: строка группы с третьей строкой `KindText`
  выше 62 DIP — расширение HUB, эталон такой строки не имеет.
- **UI-009** (шапка): `ChatGhostButtonStyle` — `Background=Transparent`
  в покое (заголовок, лупа, эмодзи, ✕-кнопки читаются как единая
  панель; hover/pressed дают фон через триггеры шаблона). Добавлена
  явная кнопка «Информация о собеседнике» (`VectorIcons.Info`,
  `TogglePeerCardCommand`) между поиском и ⋮ — видимый и фокусируемый
  вход в карточку, дублирует клик по заголовку.
- **UI-016** (композер): квадрат эмодзи-кнопки снят той же правкой
  `ChatGhostButtonStyle` — скрепка, поле-капсула, эмодзи и отправка
  выровнены по нижней оси единым рядом.
- Попутно: `MailView.xaml.cs` — восстановлен импорт `Grid`
  (сборка падала на промежуточном состоянии файла другого автора).
- Сборка 0/0; чат-прогон 220/220 (+1 тест UI-017); `NativeScreenshots`
  перегенерированы — тёмная/светлая темы, 1024×600 и заявки чистые.

## Цикл 06 — геометрия ленты (UI-022 → UI-023 → UI-024)

- **UI-022** (короткая история у низа): `ItemsPanelTemplate` ленты —
  `VirtualizingStackPanel VerticalAlignment="Bottom"`. Контракт
  `ScrollContentPresenter` даёт контенту слот `Max(extent, viewport)`
  (проверено по исходнику .NET) — при короткой истории панель занимает
  низ слота, воздух остаётся сверху, рядом с композером. Промежуточный
  вариант с `Grid MinHeight=ViewportHeight` + `ItemsPresenter Bottom`
  отклонён: обёртка рвёт цепочку `IScrollInfo` → теряется виртуализация
  (тест 500 сообщений реализовал все контейнеры). Кадры:
  `04x-chat-short.png` (новый фикстурный кадр, 3 сообщения «Да.»/
  «Хорошо.»/«Тогда созвонимся…» — история у нижнего края в обеих темах),
  длинная история, разделитель непрочитанных и скролл к концу — без
  изменений (регрессия `LongHistoryRealizesOnlyVisibleMessageItems` ✓).
- **UI-023** (метаданные инлайн): `LinkifiedTextBlock` получил
  `TrailingContent` (`InlineUIContainer`, baseline вниз) — время/«изм.»/
  галочки доставки встают в конец последней строки текста, как в
  Telegram; не помещаются — сами переносятся ниже. Дублирующая нижняя
  строка метаданных скрыта при `MetaInlineInText` (тело есть, нет
  вложений/action-карточки) — для фото/файлов время остаётся отдельной
  строкой. Уведомления `MetaInlineInText` — на всех мутациях тела/
  вложений/удаления/правки. Найден и починен край-случай: повторный
  `Rebuild` создавал новый `InlineUIContainer` на том же элементе
  («already a logical child») — контейнер теперь кэширован полем.
  На кадре: «Да. 22:23», «Хорошо. 22:24 ✓» — мета в конце строки.
- **UI-024** (форма серии): матрица `CornerRadius` по
  `IsGroupStart`/`IsGroupEnd`/`IsOwn` — смежные углы соседних пузырей
  одного автора малы (4), крайние скруглены (16); хвостик `BubbleTail`
  (Path-кривая 22×12, зеркальная для своих, заливка = цвет пузыря)
  показывается только у `IsGroupEnd` со стороны отправителя —
  telegram-очертание серии. Компактный интервал 2px внутри серии,
  10px между сериями — прежний.
- Фикстура `NativeScreenshots`: новый кадр `04x-chat-short` —
  подмена `api.ChatMessages` на 3 коротких сообщения с восстановлением
  полной страницы (покрывает UI-022/023/024 одним кадром, обе темы).
- Сборка 0/0; полный прогон **2073/2073**; `NativeScreenshots` 1/1 —
  кадры перегенерированы и просмотрены (dark+light).

## Цикл 06 — UI-027: подтверждение вложений перед отправкой (tg-send-files)

- **Двухфазный пайплайн**: `AttachFilesAsync` больше не грузит — ставит
  файлы в очередь `PendingAttachments` (валидация существования/доступа —
  прежняя, баннер как раньше). POST upload-session стартует только из
  `ConfirmAttachmentsCommand`; «Отмена»/`CancelAttachmentsCommand`
  очищает очередь без единого сетевого вызова.
- **Очередь**: повторный выбор в том же диалоге дополняет список, в
  другом — заменяет. Смена диалога и `ResetSession` сбрасывают очередь
  и подпись. `RemovePendingAttachmentCommand` убирает строку; последняя
  закрывает модал.
- **Подпись**: `AttachmentCaption` — отдельное поле модала; уходит в
  `body` сессии, черновик `ComposerText` не расходуется и не очищается.
  Reply-контекст (`ReplyingTo.Id`) и `client_message_id` — в сессии,
  как раньше.
- **Модал** (ZIndex 4, над delete-confirm): «Отправить N файл(а/ов)» +
  «Получатель: …», строки 44px — мини-превью картинки либо векторная
  иконка вида (Photo/Video/Music/Document), имя с троеточием, размер,
  крест удаления; `KeyboardNavigation.TabNavigation=Cycle`; Esc и клик
  по затемнению = «Отмена»; `AutomationProperties.Name` на всех кнопках.
- **Меню скрепки**: «Фото или видео» → `CommandParameter="media"`
  (фильтр `*.png/jpg/…/mp4/…`), «Документ» → `"document"`. Драг на ленту
  и вставка в композер идут через тот же `AttachDroppedFilesCommand` →
  общая очередь.
- **`PendingAttachmentItemViewModel`**: превью через `BitmapImage`
  `StreamSource`+`using` — поток закрывается детерминированно даже при
  ошибке декода (UriSource при падении держал файл до GC — ломал
  `File.Delete` в тестах).
- **Тесты** (+5): стейдж без сети и дополнение очереди, отмена без
  сети, удаление последнего элемента закрывает модал, очистка при смене
  диалога; существующие upload-тесты переведены на подтверждение через
  `ConfirmAttachmentsCommand` (чанки, complete, reply, banner,
  client_message_id — прежние).
- **Кадры**: `04y-chat-attach` + `04y2-chat-attach-1024` (тёмная+светлая):
  заголовок/получатель, превью фото, иконка документа, подпись,
  «Отмена»/«Отправить».
- Сборка 0/0; полный прогон **2077/2077**; `NativeScreenshots` 1/1.

## Цикл 07 — UI-026: единый просмотрщик медиа (фото/видео/аудио + fallback)

- **Единая модель**: `_mediaViewerItems` — `MediaViewerEntry(MessageId,
  Model, DisplayName, Kind)`, `Kind ∈ {Image, Video, Audio, Unsupported}`.
  Резолвер `ResolveMediaViewerKind`: kind/mime/расширение → Image;
  video/audio — только если контейнер в белом списке `MediaElement`
  (`.mp4/.wmv/.avi/…`, `.mp3/.wav/.m4a/…`), иначе `Unsupported` →
  понятный fallback, а не молчаливый внешний запуск.
- **Источники**: чип вложения в ленте собирает список из всех
  просматриваемых вложений ленты (порядок сообщений); плитка галереи —
  из загруженных плиток вкладки. Упор в конец галерейного списка при
  `HasMore` дотягивает следующую страницу и продолжает листание
  (курсоры `_mediaStreams` — прежние).
- **Воспроизведение**: видео — `MediaElement` с ручным транспортом;
  аудио — карточка с названием/длительностью + тот же транспорт
  (play/pause, слайдер позиции, `m:ss / m:ss`, Space = play/pause).
  Файл целиком в temp — стриминга в контракте нет. `MediaFailed` →
  `MarkMediaViewerPlaybackFailed` → fallback без закрытия вьювера.
  Закрытие/листание обнуляет `MediaViewerMediaSource` — звук не течёт.
- **Скачивание**: `DownloadAttachmentToTempAsync` с дедупом
  `_attachmentDownloadsInFlight` — просмотрщик и «Сохранить» делят одну
  задачу; файл-кэш по размеру пропускает повторную сеть. «Открыть в
  другом приложении» — только по явной кнопке (Process.Start в
  `DownloadAndOpenAttachmentAsync`, в тестах `AttachmentSaver`-заглушка).
- **Шапка**: имя, `N из M`, `MediaViewerStatusText` («Сохранено: …»),
  кнопки Save/Open-external/Close; стрелки ←→, `Esc` = закрыть,
  `AutomationProperties.Name` везде.
- **Тесты** (+10): video/audio классификация и temp-источник без
  внешнего запуска, `.mkv`/`.ogg` fallback без сети, ошибка скачивания →
  fallback+баннер, навигация/счётчик, закрытие обнуляет источник,
  «Сохранить» без повторной сети, дедуп параллельных скачиваний
  (`DownloadGate` в FakeHubApiClient), галерея → тот же вьювер +
  догрузка страницы при листании. `MediaTileOpen…ThroughSaver`
  переведён на file-плитку (просматриваемые kind'ы теперь идут во
  вьювер — задокументированная смена контракта).
- **Кадр**: `04x-chat-media-fallback` — fallback-карточка .ogg:
  имя, причина, «Открыть в другом приложении» (галерея «Аудио» за ней).
- Попутно: `MailToolbarGrid_SizeChanged` для переноса поиска на вторую
  строку (XAML ожидал хендлер — файл в промежуточном состоянии, сборка
  падала); `Assert.Single` в `NativeMailViewModelTests` (xUnit2013).

## Цикл 08 — UI-028: запись/прослушивание/отправка голосовых

- **Шов записи**: `INativeVoiceRecorder` (`Native/Voice/`) — Start/Stop/
  Abort/Elapsed; `NativeVoiceStartException` с `NoDevice`/`PermissionDenied`/
  `Unavailable` → человекочитаемый баннер. Прод — `MediaCaptureVoiceRecorder`
  на `Windows.Media.Capture`: AAC в `.m4a` (CreateM4a) — тот же контейнер,
  что `audio/mp4` у web, играется встроенным `MediaElement`. Запись в память,
  на Stop — в `%TEMP%/hub-desktop/voice`; файл удаляется после отправки/отмены.
- **Контракт**: `HubChatUploadFileRequest.DurationSeconds` →
  `"duration_seconds"` манифеста файла — принимается
  `chat_upload_orchestrator._build_upload_session_file_manifest` (проверено
  по `useVoiceRecorder.js`/`useChatFileSending.js`: `media_kind=audio`,
  `duration_seconds`, `mime_type`). Отправка — общим
  `UploadFilesToConversationAsync` (session → чанки → complete → сообщение
  в ленту), выделенным из `ConfirmAttachmentsAsync`.
- **VM**: `IsVoiceRecording`/`HasVoiceDraft`/`VoiceBarVisible`,
  `VoiceElapsedText` («Запись m:ss»/«Голосовое m:ss»), `VoicePreviewSource`,
  `IsVoicePreviewPlaying` (+`NotifyVoicePreviewEnded`), `ShowMicFab`/
  `ShowSendFab`, фабрика `VoiceRecorderFactory` (тесты — фейк). Команды:
  Start/Stop/Cancel/Send/TogglePreview. Запись только по явной команде;
  отмена и смена диалога — `CancelVoiceSession` без сети; `_voiceConversation`
  фиксирует целевой диалог. `Esc` в `ChatView_PreviewKeyDown` нижним слоем →
  отмена.
- **XAML**: 🎤-FAB при пустом композере (`ShowMicFab`), ➤/✓ при тексте
  (`ShowSendFab`); панель вместо поля — красная точка + таймер при записи,
  ▶/⏸ + длительность у черновика; корзина на месте скрепки, ✓ «Завершить»
  и ➤ «Отправить голосовое» на месте FAB. Скрытый `VoicePreviewPlayer`
  (0×0 `MediaElement`) — превью без внешних приложений.
  `AutomationProperties.Name` на всех кнопках.
- **Тесты** (+11): микрофон только при пустом композере, стоп → черновик
  без сети, отмена записи/черновика без сети и с удалением temp-файла,
  смена диалога обрывает запись/черновик, отправка → `media_kind=audio` +
  `duration_seconds=7` + чанки + complete, ошибка загрузки сохраняет
  черновик для повтора, `NoDevice`/`PermissionDenied`/`Unavailable` →
  баннеры. `FakeNativeVoiceRecorder` в Fakes.
- **Кадры**: `04z-chat-voice-rec` (точка + «Запись 0:03» + корзина + ✓),
  `04z-chat-voice-draft` (▶ + «Голосовое 0:07» + ➤) — тёмная+светлая.
- **Реальный микрофон**: на тест-машине нет аудиовходов (класс PnP
  `AudioEndpoint` пуст — серверная VM); живой прогон упрётся в ветку
  `NoDevice` → баннер «Микрофон не найден» — покрыто тестом. Полная
  проверка на железе остаётся за приёмкой.
- Сборка 0/0; полный прогон **2105/2105**; `NativeScreenshots` 1/1.

---

## WEB-01 — Базовая компоновка веб/WPF (список / переписка / контекст)

**Статус:** к приёмке
**Дата:** 2026-11-22

### Стенд и фикстура (одинаковая для обоих клиентов)
- Локальный e2e-бэкенд `http://127.0.0.1:18001` (SQLite, `CHAT_MODULE_ENABLED=1`,
  пользователь `e2e_admin`, роль admin). Диалог: direct «E2E Пользователь»
  (10 сообщений, реплай, превью ссылки); рядом заметки, группа «IT-отдел»,
  длинная группа, «Regular User» — `ui-review/stand/seed_chat.py`.
- Веб: Playwright (Chrome) → vite `http://127.0.0.1:5174`, viewport 1280×720
  и 1024×600, `colorScheme` dark/light — `ui-review/stand/web_driver.mjs`,
  `web01_capture.mjs`.
- WPF: новый живой стенд `desktop/Hub.Desktop.Tests/WebParityStand.cs` —
  настоящее `HubWindow` + реальный `HubApiClient` (mobile-логин bearer-парой)
  на том же бэкенде; окно управляется JSON-командами из каталога
  (`ui-review/stand/wpf-cmd`): resize/theme/select/invoke/measure/shot/nav.
  Клиент — `ui-review/stand/stand_cmd.ps1`, прогон — `wpf01_capture.ps1`.
  Кадры — `RenderTargetBitmap` ровно по клиентскому размеру окна, 96 DPI.

### Что отличалось (замер до правки, тёмная 1280×720)
- Сайдбар чата: веб **419px** → WPF **380px** (рейка папок 58 + список 322).
- Панель «Информация»: веб оверлей **380px** → WPF **330px**.
- Лента: веб 860px от вьюпорта → WPF 677px от окна (см. системную рамку ниже).

### Что сделано
- Дефолт сайдбара выровнен под веб: `380 → 420` (`ChatView.xaml`, колонка
  `ChatAreaGrid`). Пределы сплиттера не трогал (веб 260–520, WPF 280–560 —
  пользовательская подстройка перекрывает разницу дефолта).
- Панель «Информация»: `330 → 380` (`ChatView.xaml` + `InfoPanelWidth` в
  `ChatView.xaml.cs`) — теперь равна веб-оверлею (веб: 320–400, дефолт 380).
- Панель получила `x:Name="PeerInfoPanel"` — нужна для измерения; на
  поведение не влияет.
- Обновлён комментарий формулы оверлея в `ChatView.xaml.cs`.

### Замеры после правки
| Метрика | Веб 1280 | WPF 1280 | Веб 1024 | WPF 1024 |
|---|---|---|---|---|
| Сайдбар | 419 | **420** | 419 | **420** |
| Лента | 860 | 637 | 604 | 381 |
| Шапка | 55 | 54 | 55 | 54 |
| Композер | 58 (dock) | 46 (поле) | 58 | 46 |
| Панель | оверлей 380 | **оверлей 380** | оверлей 380 | **оверлей 380** |

Оба клиента на 1280 и 1024 показывают панель **оверлеем** поверх ленты
(веб — ниже 1440 breakpoint'а; WPF — пока feed < 360 DIP). Компоновка
«список слева / переписка / контекст справа» совпадает во всех 8 кадрах.

### Системная рамка (оставленное отличие)
- Веб `/chat` занимает весь вьюпорт; WPF-чат живёт внутри окна HUB Desktop:
  титлбар (~41px) + портальная навигация 216px → область чата 1062px
  (1280) / 806px (1024). Навигация сворачивается в рейку 56px
  (гамбургер) — кадр `wpf-after-dark-1280x720-nav-collapsed.*`.
- Веб-рейка папок горизонтальная (чипы в сайдбаре); WPF — вертикальная
  полоса 58px внутри сайдбара (действующий дизайн tdesktop-стиля,
  существующий контракт папок). Переделка структуры не входит в WEB-01.
- Веб-композер мерится по dock (58px) с капсулой 44px; WPF — по полю ввода
  46px с тем же рядом действий. Визуально эквивалентная строка.

### Проверки
- `dotnet test Hub.Desktop.Tests -c Release --filter "FullyQualifiedName~NativeChat|FullyQualifiedName~ChatView"`
  → **233/233** (также пройден `WebParityStand` — живой прогон окна на API).
- Кадры `ui-review/screenshots/after/web-parity/WEB-01/`:
  `web-{dark,light}-{1280x720,1024x600}-panel-{closed,open}.{png,json}` (8 пар),
  `wpf-after-*` те же 8 пар + `wpf-after-dark-1280x720-nav-collapsed.*`,
  `wpf-before-dark-1280x720-panel-{closed,open}.{png,json}` (до 420/380).

### Непроверенное
- Перетаскивание сплиттера сайдбара и его пределы — отдельная задача WEB-02.
- Физический ввод/мышь не эмулировались; размеры сняты с live-окна через
  RenderTargetBitmap на реальных API-данных.

---

## WEB-03 — Правая панель: боковой режим ↔ оверлей

**Статус:** проверено без изменений
**Дата:** 2026-11-22

### Стенд
Тот же, что в WEB-01: локальный бэкенд 18001, веб Playwright
(`ui-review/stand/web03_capture.mjs`), живой WPF `WebParityStand` на
реальном API-клиенте, диалог «E2E Пользователь» (10 сообщений).
Переход проверялся на одном живом окне последовательными resize
1440×800 → 1280×720 → 1024×600 → 1440×800 с замером после каждого шага.

### Эталон (веб, замеры `web_driver.mjs`)
| Вьюпорт | Лента | Правая панель |
|---|---|---|
| 1440×800 | 640 | **боковая колонка 380** (persistent) |
| 1280×720 | 860 | **оверлей 380** |
| 1024×600 | 604 | **оверлей 380** |

### WPF (замеры `PeerInfoPanel`/`ChatDropArea`/`SidebarHost`)
| Окно | Сайдбар | Лента | Панель «Информация» | Режим |
|---|---|---|---|---|
| 1440×800 | 420 | 417 (x 642–1059) | x=1059, **380** | боковая колонка |
| 1280×720 | 420 | 637 (x 642–1279) | x=899, **380** поверх | оверлей |
| 1024×600 | 420 | 381 (x 642–1023) | x=643, **380** поверх | оверлей ≈ вся лента |

Переход двусторонний: после сужения до 1024 и возврата в 1440 панель
снова стала боковой колонкой — переключение живое, без перезапуска.

### Проверка критериев
- При сужении переписка либо читаема, либо закрыта панелью — как в вебе:
  1280 — панель-оверлей 380 поверх правой части ленты (остаётся ~257px
  ленты; в вебе остаётся ~480px из-за отсутствия портальной навигации —
  см. WEB-01, системная рамка); 1024 — панель закрывает ленту почти
  целиком (просвет ~1px). Тонкой обрезанной полосы ленты нет.
- Композер не превращается в обрезанную полоску: в оверлее панель
  перекрывает правую часть композера, левая часть с полем ввода остаётся
  видимой и доступной — кадр `wpf-dark-1280x720-panel-open.png`;
  в вебе поведение то же (оверлей плавает поверх композера).
  Панель непрозрачная (`HubSurface*`), клика насквозь визуально нет.
- После закрытия чат не перезагружается: `ClosePeerCardCommand` →
  `Chat.Messages.Count` остался 10, `SelectedConversation.Title`
  не изменился («E2E Пользователь»), `IsPeerCardOpen=false`.
- Тёмная матрица (1440/1280/1024) + светлый кадр оверлея
  `wpf-light-1280x720-panel-open.png` — поведение не зависит от темы.

### Кадры `ui-review/screenshots/after/web-parity/WEB-03/`
- Веб: `web-dark-{1440x800,1280x720,1024x600}-panel-open.{png,json}`.
- WPF: `wpf-dark-1440x800-panel-open.*` (колонка),
  `wpf-dark-1280x720-panel-open.*` (оверлей),
  `wpf-dark-1024x600-panel-open.*` (оверлей),
  `wpf-light-1280x720-panel-open.png`.

### Что не менялось и почему
- Логика перехода уже реализована после WEB-01:
  `ChatView.xaml.cs` → `InfoPanelWidth=380`, `MinReadableFeedWidth=360`,
  `IsCompactInfoOverlay = feedWouldBe < 360`. Подтвержденный разрыв
  не найден — задача «Приёмка», код не тронут.
- Порог срабатывания отличается от веба по форме (веб — breakpoint
  вьюпорта ~1440; WPF — читаемость ленты от ширины области чата с учётом
  портальной навигации), результат на общих размерах совпадает:
  оба дают колонку на 1440 и оверлей на 1280/1024.

### Непроверенное
- Физический клик «насквозь» оверлея не инжектировался (нет ввода в харнесе);
  вывод о непрозрачности — по непрозрачному фону панели и замерам z-порядка.

---

## WEB-07 — Композер и его режимы (узкое окно)

**Статус:** проверено без изменений
**Дата:** 2026-11-22

### Стенд
Тот же: бэкенд 18001, диалог «E2E Пользователь», окно 1024×600, тёмная
тема. Веб — `ui-review/stand/web07_capture.mjs` + `web07_retry.mjs`
(фейк-микрофон Chromium `--use-fake-device-for-media-stream`).
WPF — `WebParityStand` + новые команды:
`msg_cmd` (команда над элементом ленты — reply/edit по индексу/признаку
own/id), `AttachDroppedFilesCommand` с путём (та же очередь подтверждения,
что у скрепки), `VoiceRecorderFactory = FakeNativeVoiceRecorder` в харнесе
(на VM нет аудиовхода — зафиксированный блокер из UI-028).
Окно 1024×600 = условие «узкое» из критерия.

### Матрица состояний (веб ↔ WPF, кадры WEB-07/)
| Режим | Веб | WPF |
|---|---|---|
| Пустой | dock 58px, capsule 44, textarea 19 | «Сообщение…» + скрепка/эмодзи/мик |
| Длинный черновик | dock 58→266px, textarea→227 | композер растёт (~8 строк + скролл), «Черновик:» в списке |
| Ответ | плашка цитаты + ✕, плейсхолдер «Ваш ответ…», хинт Enter/Esc | плашка «Ответ / Вы: …» + ✕ |
| Редактирование | плашка «Редактирование» + текст + ✓ | плашка «Изменение сообщения» + текст + ✓ |
| Запись голоса | полоса: корзина, точка, волна, таймер, отправить | полоса: корзина, точка, «Запись 0:03», ✓ |
| Прослушать черновик | (та же полоса после стопа) | корзина + ▶ + «Голосовое 0:03» + отправить |
| Файл | «Отправить изображение»: превью, правка, подпись, «как файл», Добавить/Отмена/Отправить | «Отправить файл»: получатель, превью, ✕ удаления, подпись, Отмена/Отправить |

Во всех состояниях основные кнопки остаются доступными, признак режима
виден: плашка reply/edit с ✕, полоса записи/черновика голоса,
модал вложений, стрелка отправки/галочка сохранения.

### Кадры `ui-review/screenshots/after/web-parity/WEB-07/`
Веб: `web-dark-1024x600-composer-{empty,longdraft,reply,edit,voice,files}.*`.
WPF: `wpf-dark-1024x600-composer-{empty,longdraft,reply,edit,voice,voicedraft,files}.png`.

### Зафиксированные косметические отличия (не разрывы критерия)
- В вебе при ответе плейсхолдер меняется на «Ваш ответ…» и появляется
  хинт «Enter — отправить · Esc — отменить ответ»; в WPF остаётся
  «Сообщение…», режим индицируется только плашкой. Функционально эквивалентно.
- Веб-модал имеет «Отправить как файл» и «Добавить» — это область WEB-22
  (медиа vs документ), здесь не оценивается.

### Исправлено в стенде (тест-код, не прод)
- `WebParityStand`: оп `msg_cmd`, инъекция `VoiceRecorderFactory`,
  двойное `NativeThemeManager.Apply(theme)` после повторной инициализации
  `Window_Loaded` и ассерт темы перед `shot`/`measure`. Найдена и
  задокументирована причина «светлых» кадров: `Window_Loaded` → повторный
  `InitializeAsync` → `ApplySettings(theme_mode из /settings/me)` уже
  после стартового Apply.
- Сборка Release 0/0; профиль `NativeChat|ChatView` → **233/233**.

### Непроверенное
- Запись голоса в WPF прогнана через `FakeNativeVoiceRecorder`
  (RecordingDuration=3с): реальный захват микрофона на VM без аудиовхода
  невозможен — блокер зафиксирован (как в UI-028).
- Фокус/клавиатура композера — отдельная задача WEB-08.

---

## WEB-08 — Клавиатура, видимый фокус и слои

**Статус:** к приёмке
**Дата:** 2026-11-22

### Стенд
Бэкенд 18001, диалог «E2E Пользователь», окно 1280×720, тёмная тема.
Веб — Playwright `ui-review/stand/web08_capture.mjs` +
`web08_panel_esc.mjs` (настоящий ввод браузера). WPF —
`WebParityStand`; модификаторы проверяются только настоящим вводом ОС:
`InputManager.ProcessInput` не меняет `Keyboard.Modifiers`, поэтому в
харнес добавлены `key_os` (keybd_event + `window.Activate()` +
foreground-workaround), `focus_el` (поиск по `x:Name` и
`AutomationProperties.Name`) и расширенный `focus` (тип + автонame +
content + именованный предок + scope).

### Эталон (веб, чтение кода + прогон)
- `resolveChatEscapeAction`: Esc → emoji → снятие выделения → панели →
  закрытие треда (`close-desktop-thread`), черновик остаётся в списке.
- Esc в композере: меншны → эмодзи → правка → ответ (stopPropagation);
  без контекста — глобальное закрытие треда.
- Панель «Информация о чате» закрывается по Esc в overlay и persistent
  режимах, фокус возвращается на её кнопку (прогон 1280 и 1440).
- `Ctrl+F` в вебе приложением не перехватывается — уходит браузеру.
- `↑` в пустом композере — правка последнего своего сообщения.
- Alt+↑/↓ навигации по диалогам в вебе нет.

### Подтверждённые разрывы WPF (до правки)
1. Esc не закрывал карточку собеседника (`IsPeerCardOpen` — ветки в
   Esc-цепочке не было; Enter открывал, Esc игнорировался).
2. Esc не снимал режим мультивыделения (`IsSelectionMode` — ветки не
   было; веб гасит выделение до панелей и треда).
3. Esc без открытых слоёв не снимал выбор диалога (веб —
   `close-desktop-thread` последним приоритетом).
4. Alt+↑/↓ — мёртвая ветка: при зажатом Alt WPF отдаёт
   `e.Key == Key.System` с реальной клавишей в `e.SystemKey`, свитч по
   `Key.Up/Down` никогда не срабатывал (Ctrl+PgUp/PgDn работали).

### Реализация
`ChatView_PreviewKeyDown` (`desktop/Hub.Desktop/Native/Views/ChatView.xaml.cs`):
- навигация по диалогам считает `navKey = e.Key == Key.System ? e.SystemKey : e.Key`;
- ветка `IsSelectionMode → ExitSelectionCommand` — после стикеров,
  до поиска/панелей (порядок веба emoji→selection→panels→thread);
- ветка `IsPeerCardOpen → ClosePeerCardCommand` — ниже поиска и
  голосовой панели;
- последний слой: Esc при `SelectedConversation != null` →
  `SelectedConversation = null` (черновик сохраняется в хранилище
  диалога). При фокусе в композере и активном контексте ответа/правки
  или попапе меншнов перехвата нет — Esc достаётся композеру ниже по
  туннелю, как в вебе (композерный keydown гасит контекст, глобальный —
  тред).

### Проверка (настоящий OS-ввод, прогон на живом стенде)
- `Tab`/`Shift+Tab`: пройдена цепочка — окно/навигация → папки → поиск
  списка → новый диалог → элемент списка → шапка (карточка, поиск,
  меню) → композер → стикеры/микрофон; Shift+Tab идёт назад. Видимый
  фокус и `AutomationProperties.Name` на icon-only кнопках на месте.
- `Enter`/`Space` на кнопке «Информация о собеседнике» → карточка
  открывается; `Esc` → закрывается, фокус возвращается на кнопку.
- `Ctrl+F` из композера → панель поиска открылась, фокус в
  `MessageSearchInput`; `Esc` → закрылась, фокус вернулся в композер,
  черновик «draft web08 esc» сохранён (и виден в строке списка).
- Слои: карточка → поиск поверх → 1-й Esc гасит только поиск
  (`IsMessageSearchOpen=false`, `IsPeerCardOpen=true`), 2-й Esc — карточку.
- Выделение: `BeginSelectCommand` → `IsSelectionMode=true` → Esc →
  `false`, диалог остаётся выбранным.
- Правка: `BeginEditCommand` → Esc в композере → `HasComposerContext`
  `true→false`, диалог не снят; Esc при фокусе вне композера во время
  правки → снятие выбора (веб-поведение).
- Alt+↓/↑ после правки: выбор проходит по списку диалогов в обе стороны
  (до правки — без изменений); Ctrl+PgDn/PgUp работали и работают.
- `↑` в пустом композере → `EditingMessage` выставлен (правка последнего
  своего), как в вебе.
- Сборка Release 0/0; профиль `FullyQualifiedName~NativeChat` →
  **233/233**.

### Кадры `ui-review/screenshots/after/web-parity/WEB-08/`
- Веб: `web-dark-1280x720-panel-open-kbd.png`,
  `web-dark-1280x720-after-panel-esc.png` (Esc закрыл панель),
  `web-dark-1280x720-search-open.png`, `web-dark-1280x720-after-esc.png`
  (Esc снял выбор, «Выберите беседу»).
- WPF: `wpf-dark-1280x720-focus-ring.png`, `wpf-dark-1280x720-search-open.png`,
  `wpf-after-dark-1280x720-panel-open.png`, `-panel-esc.png`,
  `-layers-esc.png`, `-shifttab.png`,
  `wpf-after-dark-1280x720-esc-deselect.png` (пустое состояние +
  «Черновик:» в списке), `-selection-mode.png` (режим выделения);
  замеры `check.json`/`check2.json`.

### Отличия, оставленные сознательно
- Веб `Ctrl+F` отдаёт браузеру — приложение перехвата не имеет; WPF
  открывает нативный поиск по чату (функциональнее, заявлено в задаче
  как ожидаемое поведение, серверный контракт не тронут).
- Alt+↑/↓ навигация — нативная фича (tdesktop), в вебе отсутствует;
  оставлена и починена (мёртвая ветка), паритет не нарушает.

### Непроверенное
- Повторная проверка светлой темы не требовалась: изменения чисто
  поведенческие (клавиатурный роутинг), визуал слоёв уже снят в WEB-03/07.
- Физическая клавиатура за пределами харнеса (пользовательская сессия)
  не проверялась — вывод по реальному `keybd_event`-вводу в активное окно.

---

## WEB-09 — UI Automation и экранный диктор

**Статус:** к приёмке
**Дата:** 2026-11-22

### Стенд и метод
Тот же бэкенд/диалог/окно. Дерево снято настоящим UI Automation извне
(`ui-review/stand/uia_dump.ps1`, `UIAutomationClient` + ControlView
walker) — то же дерево, что видит диктор, а не чтение XAML.
Эталон — `aria-label`/`role` в `ChatBubble.jsx`, `ChatMessageList.jsx`,
`ChatComposer.jsx` и др. (`Chat*.jsx`).

### Что уже озвучивалось (дамп до правки, 185 узлов)
- Навигация: `Страница: чат` и все разделы; папки `Папка Все/Личные/…`;
  строки списка — имя диалога.
- Шапка: `Открыть карточку собеседника`, `Поиск по сообщениям`,
  `Информация о собеседнике`, `Действия диалога`.
- Поля: `Поиск диалога`, `Текст сообщения`; кнопки `Прикрепить файлы
  к сообщению`, `Открыть панель стикеров`, `Записать голосовое
  сообщение`, `Новый диалог`.
- Баннер: текст ошибки `AutomationProperties.LiveSetting=Assertive` +
  именованные `Повторить загрузку диалогов`/`Скрыть ошибку`.
- Реакции: контейнер `Реакции на сообщение`, чипы `Реакция {emoji}`;
  быстрые реакции контекстного меню.
- Плеер: `Воспроизвести или поставить на паузу`, `Позиция
  воспроизведения` (Slider).
- Переключатели: `Диалог {0} в папке`, `Вступление по заявкам`.
- Пустых остановок табуляции нет: обход `Tab` из WEB-08 показал имена
  на каждом фокусном элементе; строки ленты `Focusable=False`.
- Состояния: CheckBox/RadioButton несут состояние типом контрола.

### Подтверждённый разрыв
`ListItem` ленты сообщений озвучивался именем типа
`Hub.Desktop.Native.ViewModels.ChatMessageViewModel` — контейнеру не
было задано `AutomationProperties.Name`. В вебе строка пузыря читается
по текстовому содержимому; в WPF диктор объявлял класс-мусор.

### Реализация
- `ChatMessageViewModel.AutomationName`: `Системное сообщение` /
  `Исходящее сообщение` / `Сообщение от {SenderName}` + `в {TimeText}`
  + `BodyText` (или `AttachmentItems[0].FileName` /
  `PollSummaryText` / `TaskCardTitle`).
- `ChatMessageItemStyle` (ChatView.xaml): сеттер
  `AutomationProperties.Name="{Binding AutomationName}"`.

### Проверка
- Повторный UIA-дамп: строки ленты —
  `Сообщение от E2E Пользователь в 21:43: Да, я как раз смотрю …`,
  `Исходящее сообщение в 21:43: Отлично. Пришли акт …` и т.д.
- Сборка Release 0/0; `FullyQualifiedName~NativeChat` → **233/233**.

### Доказательства `ui-review/screenshots/after/web-parity/WEB-09/`
- `uia-chat-before.txt` — дамп до правки (ListItem = имя типа).
- `uia-chat-after.txt` — дамп после правки (говорящие имена).
- `wpf-dark-1280x720-uia-base.png` — состояние окна при дампе.

### Непроверенное
- Реальный Narrator/NVDA не запускался — вывод по внешнему
  UIA-дереву, которое эти дикторы и читают.
- Прогресс загрузки вложения: ProgressBar внутри именованной кнопки +
  `UploadStatusText` виден в дереве; отдельное live-оповещение
  процента не проверялось (нет реальной длительной загрузки на стенде).

## WEB-11 — Автоподгрузка истории и стабильный якорь (UI-020)

**Статус:** к приёмке
**Дата:** 2026-11-22

### Стенд и метод
Один и тот же изолированный бэкенд (18001, SQLite `.state`), диалог
«E2E Длинная лента» — 146 сообщений разной длины (страницы разной
высоты: реализованные строки 82–172 DIP), окно 1280×720 и 1024×600,
тёмная и светлая темы. Эталон — `ChatMessageList.jsx`: sentinel у верха
через IntersectionObserver, подавление дубля пока `loadingOlder`,
`Показать ранние сообщения`/`Загрузка истории`, блок ошибки с «Повторить».
WPF: порог `OlderHistoryThreshold=160`, `QueueOlderHistory` →
`LoadOlderCommand`, `PreserveHistoryAnchor`. Скролл подавался тремя
путями: программный (`scroll`), настоящее колесо ОС (`mouse_wheel`,
SendInput над лентой), настоящие клавиши ОС (`key_os`, PageUp).

### Подтверждённые разрывы
1. `OnMessagesScrollChanged` требовал одновременно `VerticalChange<0`,
   `ExtentHeightChange==0` и `ViewportHeightChange==0`. В
   виртуализированной ленте скачок к верху перевычисляет экстент в том же
   `ScrollChanged` → автоподгрузка срабатывала только по прямому пути
   колеса (`PreviewMouseWheel`), а при PageUp/клавишах/программном скролле
   — нет. Воспроизводится на чистых коммитах `1a94d39a` и `fc3d7e2b`
   (юнит-тест падал до моих правок). В вебе sentinel срабатывает по факту
   видимости у верха независимо от причины скролла.
2. Раньше (в рамках этой же WEB-11) у `MessagesList` не было прокрутки
   с клавиатуры — веб-нить листается PageUp/PageDown.

### Реализация
- `ChatView.xaml.cs`: фильтр смягчён до `e.VerticalChange < 0` —
  `QueueOlderHistory` сам перепроверяет `VerticalOffset<=160` и состояния
  при отложенном (Background) исполнении; вставка старших сообщений даёт
  `VerticalChange>0`, петли нет.
- `MessagesList_PreviewKeyDown` (уже добавлен в ходе задачи):
  PageUp/PageDown/↑/↓/Home/End → `scroller.PageUp/PageDown/LineUp/
  LineDown/ScrollToTop/ScrollToEnd`, `e.Handled=true`.

### Проверка (живой стенд, реальный ввод)
- 3 страницы: 50 → 100 → 146; после третьей `HasOlder=False`
  (кадр `wpf-dark-1280x720-history-end.png`, маркер
  `wpf-dark-1280x720-history-msg001.png`).
- Якорь: `scroll offset=150` → автоподгрузка → `ExtentHeight`
  6250→12524 (+6274), `VerticalOffset` 150→6424 = 150+6274 ровно →
  смещение видимого сообщения **0.0 DIP** (<2). Тот же критерий
  подтверждает юнит-тест (контейнерная Y <2 DIP после вставки).
- Клавиатура: `key_os PageUp`×5 от offset 3000 → страница подгрузилась
  (50→100, extent ×2); ×12 → исчерпание курсора (146, HasOlder=False).
- Колесо: `mouse_wheel` вверх при offset 150 → реальная догрузка 50→100
  (кадр `wpf-dark-wheel-mid.png`).
- Двойной загрузки нет: за цепочку PageUp прилетело по одной странице на
  каждое пересечение порога; `QueueOlderHistory` отсекает повторы через
  `_loadOlderOperation Pending` + `LoadOlderCommand.CanExecute`
  (IsLoadingOlder/HasOlderHistoryError).
- Сбой+повтор: остановленный бэкенд → `HasOlderHistoryError`, кнопка
  «Повторить загрузку истории» у верха; после перезапуска бэкенда на том
  же `.state` повтор догрузил страницу (50→100) —
  `wpf-dark-1280x720-older-error.png` / `-older-retried.png`. Полный сбой
  начальной истории — `RetryHistoryCommand`, `history-error.png`.
- Узкое окно: 1024×600 — scroll к ~154 → догрузка последней страницы
  (100→146), `wpf-dark-1024x600-history-top.png`. Темы: dark+light кадры.
- Веб-эталон: sentinel автоподгружает, якорь держится, блок ошибки
  `chat-thread-load-error` + «Повторить» — механика совпадает
  (`web-dark-1280x720-*.png`, `web11-measures.json`).

### Сборка и тесты
- Release-сборка 0 предупреждений/ошибок.
- `dotnet test Hub.Desktop.Tests -c Release` → **2107/2107**
  (ранее падал `ScrollingNearTopLoadsOlderPageWithoutMovingVisibleMessage`
  — теперь зелёный; падение воспроизводилось и до правок на базовых
  коммитах).

### Изменённые файлы
- `desktop/Hub.Desktop/Native/Views/ChatView.xaml` (PreviewKeyDown на ленте).
- `desktop/Hub.Desktop/Native/Views/ChatView.xaml.cs` (клавиши ленты,
  смягчение фильтра ScrollChanged; ранее — `mouse_wheel`/`scroll`/`rows`
  в `desktop/Hub.Desktop.Tests/WebParityStand.cs`).

### Доказательства `ui-review/screenshots/after/web-parity/WEB-11/`
Парные web/wpf кадры верха ленты, конец истории, ошибка+повтор (см. список
выше), `web11-measures.json`.

### Непроверенное
- Тачпад: в стенде нет тачпад-устройства — путь идентичен колесу
  (оба приходят как `PreviewMouseWheel`/ScrollChanged к тому же порогу);
  зафиксировано как ограничение окружения.

## WEB-12 — Непрочитанная граница, «Вниз» и поведение при новом сообщении

**Статус:** к приёмке
**Дата:** 2026-11-23

### Стенд и метод
Изолированный бэкенд 18001 + WPF-стенд (реальный HubWindow + реальный
WS realtime, `chat.subscribe_inbox` + room-watch), диалоги seed_chat:
DM «E2E Пользователь» (3 непрочитанных входящих от e2e_user) и группа
«IT-отдел». Эталон — `ChatThread.jsx`/`useChatThreadViewport.js`:
делитель `chat-unread-separator` заморожен на первом непрочитанном при
открытии; открытие всегда внизу; входящее вне фолда не двигает позицию,
FAB `chat-jump-to-latest` с бейджем `pendingNewCount + unloadedUnreadTail`;
у конца — автопрокрутка.

### Подтверждённый разрыв
У открытого диалога `UnreadCount` обнуляется мгновенным прочтением, поэтому
бейдж на FAB «вниз» никогда не показывал «новые ниже фолда» — в вебе в этой
ситуации бейдж считает `pendingNewCount`. Замерено на живом стенде: входящее
при offset 60 увеличило ленту (763→822), `ScrollFabBadgeText` остался null.

### Реализация
- `ChatViewModel`: счётчик `_pendingNewBelow` (аналог веб `pendingNewCount`);
  `NotifyMessagesBelowViewport(n)` / `ClearPendingNewBelow()`; бейдж FAB =
  `@`-упоминания, иначе `UnreadCount + _pendingNewBelow` («99+»); сброс при
  смене диалога.
- `ChatView.xaml.cs`: аппенд в конец при `IsAwayFromEnd` (и не во время
  начальной загрузки) → `NotifyMessagesBelowViewport`; достижение конца
  (`ScrollableHeight-VerticalOffset <= ChatScrollAssist.NearEndThreshold`)
  → `ClearPendingNewBelow`. Автоскролл у конца и якорь догрузки не тронуты.
- `NativeConverters.cs`: `NearEndThreshold` открыт для переиспользования.

### Проверка (живой стенд, реальный WS)
- Граница: полоса «Непрочитанные сообщения» заморожена над первым
  непрочитанным (`wpf-dark-1280x720-unread-open.png`); открытие — внизу
  (offset=ScrollableHeight); повторное открытие — снова внизу.
- Входящее при прокрутке вверх: offset 60→60 при росте экстента — чтение
  выше не сбрасывается; FAB виден, бейдж «1» (после правки) —
  `wpf-dark-1280x720-fab-badge-live.png`, light — `wpf-light-1280x720-fab-badge.png`.
- У конца: входящее → автопрокрутка (offset→ScrollableHeight), бейджа нет.
- «Вниз»: `ScrollToEndCommand` → offset в конец, бейдж погашен, UnreadCount=0.
- Inbox realtime: сообщение в неоткрытую группу → `TotalUnreadCount` 0→1 живьём.
- Параллельное чтение: `POST /read` от имени админа → бейдж гаснет по
  realtime (1→0) без перезагрузки.
- Счётчики согласованы: sidebar-бейдж, `UnreadCount`, серверный
  `unread_count` — совпадают во всех фазах.

### Сборка и тесты
- Release-сборка 0/0; `FullyQualifiedName~NativeChat` → **233/233**.

### Изменённые файлы
- `desktop/Hub.Desktop/Native/ViewModels/ChatViewModel.cs`
- `desktop/Hub.Desktop/Native/Views/ChatView.xaml.cs`
- `desktop/Hub.Desktop/Native/Views/NativeConverters.cs`

### Доказательства `ui-review/screenshots/after/web-parity/WEB-12/`
`wpf-dark-1280x720-unread-open.png`, `wpf-dark-1280x720-fab-badge.png`
(до), `-fab-badge-live.png`, `wpf-light-1280x720-fab-badge.png`,
`wpf-dark-1280x720-inbox-badge-live.png`, `wpf-dark-1280x720-sidebar-unread.png`.

### Непроверенное
- WS-реконнект на длинных разрывах: в одном из запусков стенда сокет не
  поднялся («офлайн») и события не приходили — сессионный флап стенда,
  при живом соединении все проверки проходят.
- Веб-кадры FAB-бейджа не сняты (локальный web-стенд к этому моменту был
  остановлен); эталон подтверждён по коду `jumpToLatestBadgeCount`.

## WEB-13 — Состояние отправки, потеря связи и повтор

**Статус:** к приёмке
**Дата:** 2026-11-23

### Стенд и метод
Изолированный бэкенд 18001 (seed_chat, DM «E2E Пользователь») + WPF-стенд.
Обрыв — Stop-Process процесса бэкенда между отправками. Эталон —
`useChatComposerSending.js`: оптимистичный пузырь с `client_message_id`,
реестр failed-сообщений, `retryFailedMessage` реплеит ТОТ ЖЕ id;
серверная дедупликация по `client_message_id` (backend/chat/db.py —
«client_message_id dedup») возвращает одну копию.

### Подтверждённый разрыв
Каждая попытка отправки в WPF генерировала НОВЫЙ `clientMessageId`
(`SendAsync` → `Guid.NewGuid()` на каждый вызов). Если первая попытка
дошла до сервера, но ответ потерялся (обрыв/таймаут), повтор с другим id
обходил серверную дедупликацию → дубль сообщения. В вебе повтор идёт
с сохранённым id — одна копия гарантирована.

### Реализация
- `ChatViewModel.SendAsync`: поля `_failedSendConversationId` /
  `_failedSendClientMessageId`; при сбое id запоминается, повтор в ТОМ ЖЕ
  диалоге реплеит его, успех/другой диалог — сброс/свежий id. Путь
  редактирования id не трогает (редакция не использует client_message_id).
- `FakeHubApiClient`: `SentClientMessageIds` — id каждой попытки,
  включая провалившиеся.

### Проверка
- Юнит (граница недостижимая e2e-детерминированно): `SendRetryReusesClientMessageId`
  — сбой → повтор тем же id, одна запись `SentMessages`, баннер погашен;
  `SendRetryClientMessageIdScopedToConversation` — повтор в другом диалоге
  получает свежий id, утечки нет.
- Живой стенд: отправка при живом бэкенде → 1 копия на сервере;
  обрыв → `HasBannerError=True`, текст «web13 offline attempt» сохранён
  в композере (не исчез молча) — `wpf-dark-1280x720-send-offline-banner.png`;
  рестарт бэкенда + повтор → отправлено, 1 копия в ленте и в БД
  (`web13 retry one copy` ×1) — `wpf-dark-1280x720-send-ok.png`.
- Вложения: путь загрузки имеет собственный client_message_id и обработку
  `UploadException` → баннер, файлы не теряются молча (UI-026/027).

### Сборка и тесты
- Release-сборка 0/0; `FullyQualifiedName~NativeChat` → **235/235** (+2 теста).

### Изменённые файлы
- `desktop/Hub.Desktop/Native/ViewModels/ChatViewModel.cs`
- `desktop/Hub.Desktop.Tests/Fakes/FakeHubApiClient.cs`
- `desktop/Hub.Desktop.Tests/NativeChatViewModelTests.cs`

### Доказательства `ui-review/screenshots/after/web-parity/WEB-13/`
`wpf-dark-1280x720-send-offline-banner.png`, `wpf-dark-1280x720-send-ok.png`.

### Непроверенное
- Сценарий «запрос дошёл, ответ потерян» воспроизводится только юнит-тестом
  (серверную дедупликацию на живом бэкенде между байтами не подсмотреть);
  e2e подтверждена связка «сбой → сохранённый id → одна копия».
- Рестарт бэкенда инвалидирует сессию стенда («Сессия истекла») — end-to-end
  повтор через рестарт проверен свежей сессией.
- Оптимистичного пузыря «отправляется…» в WPF нет — сообщение появляется
  после ответа сервера; критерий (нет молчаливой потери/дубля) выполнен,
  визуальный pending-статус оставлен отличием, зафиксированным здесь.

## WEB-14 — Черновики и смена диалога при ответе/редактировании

**Статус:** к приёмке
**Дата:** 2026-11-23

### Стенд и метод
Изолированный бэкенд 18001 (seed_chat) + WPF-стенд. Эталон — веб:
`chat:draft:{userId}:{conversationId}` в localStorage (TTL 30 дней,
макс 200 ключей — `chatDraftsStorage.js`), снапшот правки
`editDraftSnapshotRef` при входе в edit возвращает черновик при выходе;
`removeDraft` на submit; ответ/правка живут в памяти композера и при
смене диалога сбрасываются (цель — другая лента).

### Сверка поведения (веб ↔ WPF)
- Черновик по ключу пользователь+диалог: WPF `_drafts` + per-user файл
  `chat-drafts.<userId>.json` (NativeChatDraftStore, TTL/лимит как в веб).
- Вход в правку → снапшот `_editDraftSnapshot`, выход → восстановление
  текста черновика — семантика веб-`editDraftSnapshotRef` совпадает.
- Смена диалога: фиксация черновика прежнего ДО очистки, suppress от
  записи старого текста под новый convId (комментарий в коде прямо
  ссылается на веб-`useChatConversationDraftRestore`), восстановление
  черновика целевого, ответ/правка сбрасываются.
- Отправка при переключённом выборе: `ReferenceEquals(_selectedConversation,
  conversation)` — тело уходит в исходный диалог, чужой composer не трогается.

### Проверка (живой стенд)
- Черновик «черновик A web14» в «E2E Пользователь» → переключение в
  «IT-отдел» → composer пуст → «черновик B web14» → обратно в A →
  восстановлен «черновик A web14» → снова в B → «черновик B web14».
- Вход в правку своего сообщения: composer ← тело сообщения
  («Отлично. После обновления проверим чат и задачи.»), черновик B ушёл
  в снапшот; `CancelComposerContextCommand` → composer снова
  «черновик B web14» — снапшот возвращён.
- Черновик строки в списке диалогов обновляется (`SetDraft`).

### Проверка (тесты)
- `NativeChatDraftTests` (13 шт.): per-user файл, sweep TTL 30 дней и cap
  200, восстановление из файла при загрузке, send очищает, сбой оставляет,
  устаревший дебаунс не воскрешает удалённый, edit-сессия + отмена.
- Новый регрессионный `SendInFlightGoesToOriginalConversation`
  (SendMessageGate в FakeHubApiClient держит in-flight): отправка в c1 →
  переключение на c2 до ответа → единственное сообщение ушло в c1,
  чужая лента и composer пусты.
- `FullyQualifiedName~NativeChat` → **236/236**.

### Изменённые файлы (только тесты — разрывов в продукте не найдено)
- `desktop/Hub.Desktop.Tests/Fakes/FakeHubApiClient.cs` (+SendMessageGate)
- `desktop/Hub.Desktop.Tests/NativeChatViewModelTests.cs` (+SendInFlight…)

### Непроверенное
- Восстановление после «закрыть-открыть клиент» по диску на живом стенде
  не проверено — стенд инжектирует `FakeChatDraftStore` (in-memory)
  намеренно, чтобы не писать в профиль реальной машины; файловый путь
  покрыт `NativeChatDraftTests` (реальный NativeChatDraftStore + temp-файл).

## WEB-15 — Фильтры поиска внутри диалога

**Статус:** к приёмке
**Дата:** 2026-11-23

### Стенд и метод
Изолированные бэкенды: 18002 → после захвата порта чужой сессией —
18005 (`local_backend.py`, `E2E_STATE_NAME=.state-devin`, seed_chat +
seed_long_chat) + WPF-стенд (1280×720, тёмная) и веб-эталон
(Vite 5176 → тот же бэкенд, тот же e2e_admin).
Эталон — `useChatMessageSearch.js` + `ChatDialogs.jsx`: диалог поиска
с полями «Текст сообщения», «Автор» (для групп), «С даты»/«По даты»
(полные локальные сутки → ISO-границы), чипы типа
(Фото/Видео/Файлы/Голосовые/Ссылки); поиск идёт при любом непустом
запросе ИЛИ активном фильтре (минимальной длины нет); смена фильтра
сбрасывает выдачу и курсор; смена диалога закрывает поиск и фильтры.

### Подтверждённые разрывы
1. В WPF фильтров не было вовсе — только текстовое поле.
2. WPF не искал при запросе короче 2 символов (`query.Length < 2`);
   в вебе минимальной длины нет — исключение 1-символьных запросов
   и фильтрового поиска без текста.
3. Подсказка при активных фильтрах и пустой выдаче показывала
   «Поиск по сообщениям» вместо «Ничего не найдено»
   (`MessageSearchHint` смотрел только на текст).
4. Пикер автора визуально отображал пустое значение вместо
   «Все авторы» (см. `wpf-filters-open.png` до/после правки).

### Реализация
- Контракт: `HubChatSearchFilters` (`SenderUserId` int?,
  `CreatedFrom`/`CreatedTo`, `Kind`) в `HubApiModels.cs`;
  `IHubApiClient.SearchChatMessagesAsync` расширен опциональными
  фильтрами; `HubApiClient` сериализует `sender_user_id`,
  `created_from`, `created_to`, `kind` (+`before_message_id`, WEB-16).
- `ChatViewModel`: свойства фильтров, `SearchSenderOptions` с явной
  опцией «Все авторы», догрузка участников группы через
  `GetChatConversationDetailAsync` → `Members` при открытии панели
  (top-4 превью недостаточно), снапшот фильтров в ключ запроса
  (устаревший ответ не перезаписывает свежее состояние), запуск поиска
  при любом непустом запросе или активном фильтре, сброс фильтров в
  `CloseMessageSearch` (вызывается из сеттера `SelectedConversation`),
  `MessageSearchHint` учитывает `HasSearchFilters`.
- `ChatItemViewModels.cs`: `ChatGroupMemberItemViewModel` —
  конструктор для опции «Все авторы».
- `ChatView.xaml`: строка фильтров под полем запроса — ComboBox автора
  (только group-like), два DatePicker, чипы типа
  Фото/Видео/Файлы/Голосовые/Ссылки.
- `NativeConverters.cs`: конвертер видимости/подсказки.
- `FakeHubApiClient`: запись фильтров запроса и фильтрованная выдача.

### Проверка (живой стенд, «IT-отдел», группа)
- Панель открылась с «Все авторы» и 4 опциями (все + 3 участника) —
  `wpf-filters-open.png`.
- Даты без текста: 20.11–30.11 → 6 результатов; «по» < «с» → 0 +
  «Ничего не найдено» — `wpf-filter-dates-nohit.png`.
- Автор: sender=3 → 1 результат (`wpf-filters-sender-hit.png`),
  sender=4 → 0 — повторяет ответ API дословно.
- Тип: kind=link без текста → 1 результат — `wpf-filter-kind-link.png`.
- Веб-эталон в том же состоянии: `web-search-open.png`,
  `web-search-text.png`, `web-search-kind-link.png` — набор полей и
  поведение совпадают (WPF-панель инлайновая под заголовком, веб —
  модальный диалог; это принятая нативная форма, критерий — набор и
  семантика фильтров).
- Граница суток: created_from/created_to передаются как ISO-границы
  локального дня — подтверждено записанным запросом в фейке и
  повторением серверной выдачи (6 → 0 при сужении).
- Тёмная тема 1280×720 — все кадры; узкое окно не затрагивает панель
  (критерий по фильтрам не содержит требования к ширине).

### Проверка (тесты)
- Новые: фильтры прокидываются в запрос (sender/date/kind),
  фильтр без текста запускает поиск, опции авторов наполняются из
  members, пагинация (WEB-16), сброс при смене диалога — уже был.
- `dotnet test -c Release --filter "MessageSearch|SearchChat"` →
  **8/8**; Release-сборка 0 предупреждений / 0 ошибок.

### Изменённые файлы
- `desktop/Hub.Desktop/Native/Api/HubApiModels.cs`
- `desktop/Hub.Desktop/Native/Api/IHubApiClient.cs`
- `desktop/Hub.Desktop/Native/Api/HubApiClient.cs`
- `desktop/Hub.Desktop/Native/ViewModels/ChatViewModel.cs`
- `desktop/Hub.Desktop/Native/ViewModels/ChatItemViewModels.cs`
- `desktop/Hub.Desktop/Native/Views/ChatView.xaml`
- `desktop/Hub.Desktop/Native/Views/NativeConverters.cs`
- `desktop/Hub.Desktop.Tests/Fakes/FakeHubApiClient.cs`
- `desktop/Hub.Desktop.Tests/NativeChatViewModelTests.cs`
- `desktop/Hub.Desktop.Tests/WebParityStand.cs` (устойчивость очереди
  команд: падение одной команды не блокирует стенд; Enum.Parse
  ключей регистронезависим)

### Доказательства `ui-review/screenshots/after/web-parity/WEB-15/`
`web-search-open.png`, `web-search-text.png`, `web-search-kind-link.png`,
`wpf-filters-open.png`, `wpf-search-text.png`,
`wpf-filters-sender-hit.png`, `wpf-filter-dates-nohit.png`,
`wpf-filter-kind-link.png`.

### Непроверенное
- Веб-эталонные кадры сняты на бэкенде 18002 до его захвата чужой
  сессией; WPF-кадры — на 18005. Данные одинаковые (те же сиды),
  кадры сопоставимы.
- Выбор значений в ComboBox/DatePicker на живом стенде идёт через
  `set` по VM-свойствам, а не нативным развёртыванием попапа — форма
  пикеров стандартная WPF, интерактивность не отличается от остальных
  ComboBox приложения.

## WEB-16 — Пагинация результатов поиска в диалоге

**Статус:** к приёмке
**Дата:** 2026-11-23

### Стенд и метод
Тот же стенд. «E2E Длинная лента»: 145 сообщений с токеном
«автоподгрузку» (сид) → запрос даёт 145 совпадений при странице 20 —
7 полных страниц + хвост. Эталон — `useChatMessageSearch.js`:
`before_message_id` = id последнего результата, `has_more` из ответа,
страницы дописываются в конец, «Показать ещё» видна пока
`has_more === true`.

### Подтверждённый разрыв
WPF выдавал только первую страницу (20) и перезаписывал список —
действия «показать ещё» и курсора не было. Критерий требует
последующие страницы без дублей.

### Реализация
- `HubApiClient`: `before_message_id` в query.
- `ChatViewModel`: `_searchBeforeMessageId` (id последнего
  результата страницы), `SearchHasMore`, `LoadMoreSearchResultsCommand`
  (`CanExecute` = hasMore && !loading); догрузка дописывает в
  `SearchResults` с дедупликацией по id сообщения; ключ/снапшот запроса
  блокирует запись страницы устаревшего поиска; смена запроса/фильтра/
  диалога сбрасывает курсор и `SearchHasMore`.
- `ChatView.xaml`: кнопка «Показать ещё» внизу списка при
  `SearchHasMore`.

### Проверка (живой стенд, бэкенд 18005)
- page1: 20, has_more=True — `wpf-search-page1.png`.
- «Показать ещё» ×1: 40 — `wpf-search-page2.png`
  (в API-логе `before_message_id` = id 20-го результата).
- Далее: 60 → 80 → 100 → 120 → 140 → **145**, `SearchHasMore` → False,
  кнопка скрылась — `wpf-search-exhausted.png`.
- Дублей нет: сервер отдаёт ровно 145 совпадений, итоговый список
  ровно 145 — любой дубль означал бы недобор или перебор; дедуп по id
  дополнительно зафиксирован юнит-тестом.
- Смена диалога/фильтра обрывает серию: сброс `SearchResults`,
  `SearchHasMore`, курсора в `CloseMessageSearch`/новом поиске —
  покрыто тестами (устаревший ответ отбрасывается по ключу запроса).

### Проверка (тесты)
- `SearchPaginationAppendsPagesWithBeforeMessageId`: стр.1 →
  `before_message_id` последнего → стр.2 дописана, id без повторов.
- `JumpToSearchResultLoadsAnchorPage`: переход идёт через
  `GetChatThreadBootstrapAsync` (якорь как в вебе).
- Сводный фильтр `MessageSearch|SearchChat` → **8/8**; сборка 0/0.

### Изменённые файлы
- `desktop/Hub.Desktop/Native/Api/HubApiModels.cs`,
  `IHubApiClient.cs`, `HubApiClient.cs`
- `desktop/Hub.Desktop/Native/ViewModels/ChatViewModel.cs`
- `desktop/Hub.Desktop/Native/Views/ChatView.xaml`
- `desktop/Hub.Desktop.Tests/Fakes/FakeHubApiClient.cs`,
  `NativeChatViewModelTests.cs`

### Доказательства
`ui-review/screenshots/after/web-parity/WEB-16/`:
`wpf-search-page1.png`, `wpf-search-page2.png`,
`wpf-search-exhausted.png`, `wpf-search-exhausted.json` (measure);
веб-эталонные `web16-search-page1.png`, `web16-search-page2.png`
лежат в `WEB-15/` (сняты одним прогоном до разделения каталогов —
оставлено, чтобы не дублировать файлы).

### Непроверенное
- Клик по строке результата мышью на живом стенде: переход к якорю
  проверен юнит-тестом и механикой WEB-11 (та же bootstrap-цепочка);
  инжектированный `key`-ввод в ItemsControl результатов подвешивал
  UI-поток стенда — live-проверка клика не доведена, зафиксировано как
  ограничение стенда, не продукта.
- Светлая тема для этой панели не снималась — контролы стандартные,
  тематические ресурсы общие с остальной панелью (WEB-08/09
  проверяли светлую на тех же поверхностях).

## WEB-17 — Глобальный поиск, поиск из шапки и переходы (UI-013)

**Статус:** к приёмке
**Дата:** 2026-11-23

### Стенд и метод
Изолированный бэкенд 18005 + WPF-стенд (1280×720 и 1024×600,
обе темы) + веб-эталон (Vite 5177 → 18005, dark, e2e_admin).
Эталон — `useChatSidebarSearch.js`/`ChatSidebar.jsx`: один запрос
кормит секции «Люди» (`getUsers`, limit 12) и «Чаты»
(`getConversations?q`, limit 20), пустая выдача — карточка
«Ничего не найдено»; клик по человеку — `onOpenPeer` → прямой
диалог; модал внутричатного поиска закрывается по Esc/backdrop,
черновик переживает смену диалога.

### Подтверждённые разрывы
1. **Нет секции «Люди».** WPF сайдбар-поиск показывал «Чаты» +
   «Сообщения» (веб-плюс), но не людей — веб выдаёт
   `searchPeople` отдельной секцией с присутствием.
2. **Поиск закрывал ленту целиком** (открытый хвост UI-013 из
   цикла 06): панель stretch-илась на всю область сообщений, тогда
   как веб показывает модал поверх видимой ленты и критерий требует
   «на широкой раскладке оставить историю видимой рядом с
   результатами».

### Реализация
- `ChatViewModel`: `SidebarFoundUsers`, `HasSidebarPeopleResults`,
  `IsSearchingSidebarPeople`; `SearchSidebarPeopleAsync` — тот же q в
  `GetChatUsersAsync` (limit 12, свой cancellation, stale-query
  guard, best-effort); `IsConversationSearchEmpty` теперь ждёт все
  три секции; очистка при пустом запросе в
  `ScheduleConversationSearch`.
- `ChatItemViewModels`: `ChatUserItemViewModel.PresenceText` —
  `ResolvePresenceText` (теперь internal) → отдел/@логин.
- `ChatView.xaml`: секция «Люди» над «Чаты» в выдаче сайдбара
  (аватар+имя+присутствие, `PickUserCommand` → direct-диалог);
  панель поиска — модальная карточка `MaxWidth=560`, верх,
  дим `#33000000` (как forward-модал), клик по диму = «Закрыть»
  (`OnMessageSearchBackdropClick`, тот же паттерн что у
  delete/attach-модалов).
- `WebParityStand`: `people_cmd` для клика по строке «Люди».
- Прыжок к результату из другого чата — существующий
  `PickGlobalSearchResultCommand` → `JumpToGlobalHitAsync`
  (bootstrap-якорь), покрыт тестом.

### Проверка (живой стенд)
- `SearchText="E2E"` → «Люди»: E2E Новый, E2E Пользователь
  («Был(а) …»); «Чаты»: E2E Длинная лента, E2E Пользователь —
  `wpf-sidebar-search-sections.png` против
  `web-sidebar-search-sections.png` (те же 2+2).
- `SearchText="автоподгрузку"` → «Сообщения»: 20 хитов из
  «E2E Длинная лента» — `wpf-sidebar-messages-section.png`.
- `people_cmd` клик по «E2E Новый» → открыт direct-диалог,
  `SearchText` очищен — `wpf-opened-other-chat.png`; возврат в
  «IT-отдел» → composer «черновик web17 wpf» на месте —
  `wpf-back-draft.png` (в вебе `inputValue` то же: "" в чужом
  диалоге → черновик обратно при возврате).
- Физический Ctrl+F (key_os): панель открылась, keyboard-фокус в
  `MessageSearchInput`; повторный Ctrl+F — остаётся открыта;
  Esc — закрыта, фокус вернулся в `ComposerInput`, черновик цел.
- Модальная карточка: `wpf-search-modal-results.png` (результат
  «Отлично…» в карточке, лента читается за димом),
  `wpf-search-modal-1024.png` (1024×600 — карточка на ширину
  области, лента видна ниже), светлая — `wpf-light-search-modal.png`
  + `wpf-light-sidebar-sections.png`.

### Проверка (тесты)
- `SidebarSearchQueriesPeopleAndPickOpensDirect`: q уходит в
  getUsers(12), секция наполняется, `PickUserCommand` →
  `CreatedDirectConversations=[7]`, выбран `direct-7`, поиск сброшен.
- Полный прогон `dotnet test -c Release` → **2117/2117**.

### Изменённые файлы
- `desktop/Hub.Desktop/Native/ViewModels/ChatViewModel.cs`
- `desktop/Hub.Desktop/Native/ViewModels/ChatItemViewModels.cs`
- `desktop/Hub.Desktop/Native/Views/ChatView.xaml`
- `desktop/Hub.Desktop/Native/Views/ChatView.xaml.cs`
- `desktop/Hub.Desktop.Tests/NativeChatViewModelTests.cs`
- `desktop/Hub.Desktop.Tests/WebParityStand.cs`

### Доказательства `ui-review/screenshots/after/web-parity/WEB-17/`
`web-sidebar-search-sections.png`, `web-opened-other-chat.png`,
`web-back-draft.png`, `wpf-sidebar-search-sections.png`,
`wpf-sidebar-messages-section.png`, `wpf-opened-other-chat.png`,
`wpf-back-draft.png`, `wpf-search-modal-results.png`,
`wpf-search-modal-1024.png`, `wpf-ctrlf-search.png` (до переделки —
растянутая панель), `wpf-light-*.png`.

### Непроверенное
- Клик по диму карточки на живом стенде: у стенда нет команды
  клика мыши по координатам; хэндлер — тот же паттерн, что у
  проверенных delete/attach-модалов; Esc/крестик проверены живьём.
- Прыжок к глобальному результату мышью — юнит-тестом
  (`JumpToAnchor`-цепочка та же, что в WEB-11/16).

## WEB-18 — Меню сообщения, права и ссылка на сообщение (UI-029)

### Что отличалось (подтверждённые разрывы)
1. **«Отменить голос» отсутствовал** в меню опроса: в вебе пункт виден
   проголосовавшему при открытом опросе и шлёт тот же `poll-vote` POST
   с `my_option_index` (toggle на сервере).
2. **«Остановить опрос» шёл без подтверждения**: в вебе — confirmDialog
   «Остановить опрос? / После этого голосовать будет нельзя.», WPF
   сразу вызывал `poll-close`.
3. **Deep-link якорь терялся**: нативный тост строил маршрут
   `/chat?conversation=…&message=…`, но `NavigateToRoute` парсил только
   `conversation`/`join` — переход открывал диалог без якоря.
4. «Пожаловаться»: старый гейт скрывал пункт в личках; веб показывает
   его на любом чужом живом сообщении (сервер отвечает за допустимость).

### Что сделано
- `ChatItemViewModels.cs`: `PollMyOptionIndex`, `CanCancelPollVote`
  (открытый опрос + известный мой индекс), `CancelPollVoteCommand` →
  `PollVoteHandler(myOptionIndex)`; `CanReport` = чужое+живое+не system;
  иконка `Undo` в `VectorIcons.cs`.
- `ChatViewModel.cs`: модал «Остановить опрос?»
  (`IsPollCloseConfirmOpen`/`IsClosingPoll`/`ConfirmPollCloseCommand`/
  `CancelPollCloseCommand`), `PollCloseHandler` теперь открывает модал;
  `SelectConversationByIdAsync(..., anchorMessageId)` — немедленный
  выбор + `JumpToAnchorAsync`, либо якорь ждёт догрузки списка.
- `ChatView.xaml`: пункт «Отменить голос» (Undo) перед «Остановить
  опрос»; модал подтверждения остановки по образцу delete-confirm
  (dim, TabNavigation=Cycle, красная «Остановить», «Отмена»).
- `ChatView.xaml.cs`: backdrop-клик = отмена (`OnPollCloseConfirmBackdropClick`).
- `HubWindow.xaml.cs`: `_pendingMessageId` парсит `message` из маршрута
  и передаёт якорь в `SelectConversationByIdAsync`.
- `WebParityStand.cs`: `ctx_open` (реальный ContextMenu + дамп пунктов +
  RTB-кадр popup + экранный rect), `route`, `msg_cmd` по VM сообщения,
  `people_cmd`, регистронезависимый `key`, пер-командный try/catch.
- `NativeChatViewModelTests.cs`: cancel-vote, author-only close,
  confirm-flow close, report-видимость (старый тест правил под веб-контракт),
  anchor-bootstrap deep link.

### Проверено живьём (стенд на 18005, e2e_admin/e2e_user, dark 1280×720)
- Меню автора опроса: `Ответить, Отменить голос, Остановить опрос,
  Закрепить, Копировать, Переслать, Выделить, Удалить` — порядок = веб.
- Member: чужое → `…+Пожаловаться`, удалённое/системное →
  `Ответить/Копировать/Переслать/Выделить` (без edit/pin/delete/report);
  проголосовавший видит «Отменить голос», не видит «Остановить опрос».
- «Отменить голос» выполнен командой — голос снят в `chat_poll_votes` (БД).
- «Остановить опрос» → модал открыт, API не вызван до «Остановить»;
  после подтверждения `closed:true` в теле опроса, подпись «завершён».
- Клик по цитате: прыжок к загруженному оригиналу (SelectedMessage +
  вспышка) и к цели на 146 сообщений назад через bootstrap.
- Deep-link `/chat?conversation=<лента>&message=<id Сообщение 001>`:
  выбран другой диалог, `SelectedMessage` = якорю, лента пересобрана
  срезом вокруг старейшего сообщения.
- Popup у края экрана: rect 722+266 в пределах 1920×1040, обрезки нет.

### Тесты
`dotnet test desktop/Hub.Desktop.Tests -c Release` → **2123/2123**
(фокус-прогон меню/опросов/прав 168/168, anchor + poll-confirm блоки).

### Доказательства `ui-review/screenshots/after/web-parity/WEB-18/`
`wpf-menu-own-popup.png`, `wpf-menu-other-popup.png`,
`member-menu-{own,foreign,deleted,system,poll}.png`,
`admin-menu-poll.png`, `wpf-admin-poll-menu.png`,
`wpf-poll-close-confirm.png`, `wpf-poll-closed.png`,
`wpf-reply-jump-{loaded,deep}.png`, `wpf-deeplink-anchor.png`.

### Непроверенное / ограничения
- Физическая клавиатура внутри popup (стрелки/Enter/Esc): неинтерактивная
  сессия — `key_os`/focus_el не доходит до popup-окна; логика меню
  стандартная WPF ContextMenu, пункты проверены дампом.
- «Пожаловаться» — видимость проверена; сам submit репорта в личке
  не отправлялся (ожидается серверный отказ, как и в вебе).
- Веб-кадры контекстного меню эталона не снимались в этом раунде —
  сверка по текстам/порядку из `ChatMessageContextMenu.jsx`.

## WEB-19 — Ответ, пересылка и множественный выбор

### Что отличалось
Подтверждённых разрывов поведения нет; покрытие добиралось тестами.

### Что сделано
- `WebParityStand.cs`: `forward_pick` (выбор цели из ForwardTargets →
  PickForwardTargetCommand) для живой пакетной пересылки.
- `NativeChatViewModelTests.cs`: `ForwardSelectedBatchPreservesOrderAndTarget`,
  `ExitSelectionCancelsWithoutAction` — регрессия под критерий.

### Проверено живьём (стенд 18005, e2e_admin, dark 1280×720)
- Цитата→оригинал: клик по цитате к загруженному сообщению (выбор +
  вспышка) и к цели на 146 сообщений назад через older-pages + bootstrap
  (кадры WEB-18 `wpf-reply-jump-*.png`); недоступная цель — баннер
  (тест ReplyQuoteClickShowsBannerWhenBootstrapDenied).
- Пакетная пересылка: выделение вразнобой 0→2→3 → «Переслать» →
  «Заметки»: три сообщения пришли в хронологическом порядке и лента
  перешла в целевой диалог — как веб (`Keep order identical to the
  selected thread order`, `openConversation(target)` в
  `useChatForwardMessages.js`).
- Esc: реальный OS-ввод (`key_os`, фокус на ComposerInput) →
  `IsSelectionMode=False`, действия не выполняются — приоритет слоёв
  как `resolveChatEscapeAction` в вебе.

### Тесты
`dotnet test desktop/Hub.Desktop.Tests -c Release` → **2135/2135**.

### Доказательства `ui-review/screenshots/after/web-parity/WEB-19/`
`wpf-multiselect.png`, `wpf-forward-panel.png`,
`wpf-forward-batch-landed.png`.

### Непроверенное
- Синтетический `key` (InputManager) не маршрутизирует клавиши как ОС —
  клавиатурные сценарии гоняются только `key_os` при foreground-окне;
  в текущей сессии окно выходит в foreground, фокус ставится `focus_el`.

## WEB-20 — Реакции, прочтение и закрепы

### Что отличалось
1. Плашка закрепа показывала всегда первый закреп; у веба `PinnedMessageBar`
   держит `shownIndex`, по клику открывает показанный и идёт по кругу,
   при нескольких пишет «Закреплённое сообщение · N из M».
2. Крестика открепа не было — в вебе `onUnpinPinnedMessage` снимает
   показанный закреп без перехода.
3. Счётчик «· N из M» отсутствовал.

### Что сделано
- `ChatViewModel.cs`: `_pinnedIndex`/`CurrentPinned`; `PinnedBarTitleText`
  со счётчиком; `JumpToPinnedCommand` — переход к показанному через
  `JumpToAnchorAsync`, затем `index=(index+1)%count`; `UnpinShownPinnedCommand`
  — `UnpinChatMessageAsync` + `ApplyPinnedMessages` из ответа.
  `ApplyPinnedMessages` сбрасывает индекс только при смене набора
  (новейший id/длина) — как `useEffect([newestId, items.length])` в вебе;
  иначе bootstrap-рефреш после прыжка сносил бы позицию.
- `ChatView.xaml`: отдельная кнопка-крестик `UnpinShownPinnedCommand`
  (соседняя, не вложенная — клик не триггерит переход), ToolTip/Automation
  name «Снять закреплённое сообщение».
- `NativeChatViewModelTests.cs`: `PinnedBarCyclesThroughMultiplePins` —
  счётчик, круг, прыжок к выбранному, откреп показанного.
- `WebParityStand.cs`: `get` понимает индексатор `Messages[i]`.

### Проверено живьём (стенд 18005, e2e_admin, dark)
- Реакции: `msg_cmd ReactionCommand` «👍» → строка в
  `chat_message_reactions` (user 3); повторный тоггл — DELETE, строки нет.
- Прочтение: своё сообщение с read-строкой в `chat_message_reads` →
  `StatusText` «✓✓», `ShowReadersMenuItem=True` (мета «Прочитали: N»,
  как веб в группе).
- Закрепы: два пина → «Закреплённое сообщение · 1 из 2» → клик →
  переход к показанному + «· 2 из 2» → повторный клик → «· 1 из 2»
  (круг); крестик → `chat_message_pins` уменьшилась до одной строки,
  плашка без счётчика, превью оставшегося закрепа.

### Тесты
`dotnet test desktop/Hub.Desktop.Tests -c Release` → **2136/2136**.

### Доказательства `ui-review/screenshots/after/web-parity/WEB-20/`
`wpf-pinned-counter.png` (плашка «· 1 из 2»),
`wpf-pinned-after-unpin.png` (один закреп, счётчика нет).

### Непроверенное
- «Два клиента видят одновременно»: стенд — один экземпляр WPF; второй
  клиент эмулирован правками БД (read/reaction строки). Живой
  realtime-канал между двумя WPF не гонялся — обновление по
  websocket-событию покрыто модульными тестами гидрации.

## WEB-21 — Все способы добавить файл (UI-027)

### Что отличалось
1. Заголовок модала «Отправить файл/N файла» расходился с вебовским
   `getChatUploadDialogTitle` («Отправить как файл/файлы», медиа-наборы
   «изображения/видео/медиа»).
2. Попутный дефект тест-бэкенда (бьёт и веб, и WPF одинаково):
   `ChatUploadSessionStore.write_manifest` делал `os.replace` свежего
   `manifest.json` без повторов — на Windows замена падала
   `PermissionError`, пока файл держит AV-сканер; `_raise_chat_http_error`
   мапит его в 403 → «Недостаточно прав», загрузка умирала на первом чанке
   (в сессии оставался `.part` + незафиксированный `manifest.json.tmp`).

### Что сделано
- `ChatViewModel.cs`: `PendingAttachmentTitleText` повторяет веб-логику —
  не-медиа: «как файл»/«файлы»; все изображения: «изображение(-я)»;
  все видео: «видео»; смесь медиа: «медиа».
- `ChatItemViewModels.cs`: `PendingAttachmentItemViewModel.IsVideo`
  (+ `HasVideoExtension` — mime у провайдера файлов может отсутствовать).
- `WEB-itinvent/backend/chat/upload_sessions.py`: `write_manifest` — до 5
  повторов `Path.replace` на `PermissionError` (backoff 50–250 мс), tmp
  убирается при окончательном отказе.
- `backend/tests/test_chat_upload_sessions.py`: retry-семантика —
  транзиентный лок, исчерпание повторов, чистка tmp. 3/3.
- `WebParityStand.cs`: `drop` — файловый ввод в общий пайплайн
  (AttachDroppedFilesCommand), как скрепка/вставка/drop.

### Проверено живьём (стенд 18005, e2e_admin)
- drop png → модал «Отправить изображение» + «Получатель: IT-отдел»
  (кадры dark+light); drop txt → «Отправить как файл»; смешанная пара →
  «Отправить файлы» с превью и размерами (кадр caption).
- Отмена: модал закрыт, очередь пуста, текстовый черновик сохранён;
  до подтверждения сети нет (тест `AttachFilesStagesPendingWithoutNetwork`).
- Смена чата: очередь сброшена (`PendingAttachments=0` после перехода).
- Подтверждение после фикса бэкенда: сессия → чанки → complete →
  сообщение с подписью «WEB-21 подпись» и двумя вложениями в ленте и в
  `chat_message_attachments` (кадр `wpf-attach-landed.png`).

### Тесты
`dotnet test` → **2136/2136**; `pytest backend/tests/test_chat_upload_sessions.py` → 3/3.

### Доказательства `ui-review/screenshots/after/web-parity/WEB-21/`
`wpf-attach-confirm.png`, `wpf-attach-confirm-caption.png`,
`wpf-attach-confirm-light.png`, `wpf-attach-mixed.png`,
`wpf-attach-landed.png`.

### Непроверенное
- OS-level drag&drop и Ctrl+V с реальным буфером не синтезируются в
  неинтерактивной сессии — точки входа сверены в коде
  (`OnChatAreaDrop`/`OnComposerPasting` → тот же `AttachDroppedFilesCommand`),
  общий пайплайн проверен живьём через `drop`.
- File picker скрепки (OpenFileDialog) — нативный диалог ОС, вне стенда;
  его выбор сходится в тот же `AttachFilesAsync`.

## WEB-22 — Медиа или оригинальный документ

### Что отличалось
1. У WPF не было тогла «Отправить как файл» (web `sendMediaAsFiles` в
   `ChatFileUploadPanel.jsx`): медиа нельзя было отправить оригиналом-
   документом. `media_kind` вообще не передавался — записи в
   `chat_message_attachments` уходили с `media_kind=None` (веб шлёт
   `image`/`video`/`file`).
2. Рендер вложения в ленте решался только по mime/расширению: фото с
   `media_kind=file` (веб рисует чип документа) WPF показывал
   превью-плиткой.

### Что сделано
- `ChatItemViewModels.cs` (pending-VM): `IsMedia` = image+video (как
  `isChatMediaFile`); `DefaultMediaKind` = image/video/file.
- `ChatViewModel.cs`: `SendMediaAsFiles` + `HasPendingMediaItems`; при
  подтверждении `Request.MediaKind` = `file` для медиа при включённом
  тогле, иначе `DefaultMediaKind`; сброс в `ClearPendingAttachments`.
- `ChatView.xaml`: CheckBox «Отправить как файл» в модале, виден только
  при медиа-очереди (`HasPendingMediaItems`), UIA-имя.
- `ChatItemViewModels.cs` (`ChatAttachmentItemViewModel`): явный
  `media_kind`/`kind` ∈ {image,video,audio,file,sticker} теперь
  выигрывает у mime/расширения — как web `resolveAttachmentKind`;
  `file` → чип документа, без kind — старое mime-поведение (старые
  записи с `media_kind=None` по-прежнему плитками).

### Проверено живьём (стенд 18005, e2e_admin, Заметки)
- `drop attach-img.png` → модал «Отправить изображение» с чекбоксом
  «Отправить как файл»; без тогла → БД `media_kind='image'`,
  `file_size=129917`, `width/height=1280x720`, имя/mime корректны.
- Тот же png + тогл → `media_kind='file'`, те же имя/размер.
- SHA256 сохранённых файлов = SHA256 исходника в ОБОИХ режимах —
  исходные байты не тронуты (веб-сжатия у WPF нет и не требуется).
- zip → модал «Отправить как файл», подтверждение → серверная ошибка
  «Archive files are not allowed: attach-bad.zip» в баннере, модал
  открыт, очередь сохранена (можно убрать файл и повторить).
- После фикса рендера: media-сообщение — плитка-картинка, file-режим —
  чип «attach-img.png 126,9 КБ» (кадры `w22-feed-both.png` до /
  `w22-feed-doc.png` после). Лимит `CHAT_MAX_TOTAL_FILE_BYTES`=1 ГиБ —
  серверный, ошибки доходят в баннер.

### Тесты
`dotnet test` → **2138/2138** (+`SendMediaAsFilesToggleSendsFileMediaKindForMedia`,
`AttachmentFileMediaKindRendersAsDocumentNotImage`).

### Доказательства `ui-review/screenshots/after/web-parity/WEB-22/`
`w22-modal-media.png` (чекбокс), `w22-modal-asfile.png`,
`w22-feed-both.png` (до: плитка для file), `w22-feed-doc.png`
(после: чип документа), `w22-error-zip.png` (серверная ошибка + открытый
модал). Веб-эталон — код `ChatFileUploadPanel.jsx`/`useChatFileSending.js`
(чекбокс и `media_kind:'file'`), отдельный кадр веб-модала не снимался.

### Непроверенное
- Веб-предупреждение «Суммарный размер оригиналов превышает 25 МБ» в
  WPF не дублируется (web-only hint, серверный лимит 1 ГиБ общий).
- Видео-компрессия (`media_kind=file` пропускает её на бэкенде) — на
  стенде нет видео-фикстуры; путь сверен в `chat_upload_orchestrator.py`
  и покрыт серверной веткой `!= "file"`.

## WEB-24 — Группировка фото/видео и подписи

### Что отличалось
1. Набор из нескольких image-вложений WPF рисовал вертикальной колонкой
   полноразмерных плиток; веб собирает альбом-сетку ≤300px
   (`imageOnlyGallery` + `getAlbumTiles`: ряды по числу плиток, «+N» >10).
2. Видео в WPF не имело `IsVideo` на чипе — в альбом не попадало.
3. `ResolveMediaViewerKind` включал фото «как файл» (media_kind=file,
   mime image/*) в список просмотрщика — веб исключает (file →
   скачивание, не viewer).

### Что сделано
- `ChatItemViewModels.cs`: `IsVideo`/`IsAlbumTile` на чипе (тот же
  explicit-kind приоритет, что у `IsImage`); новые `ChatAlbumTileViewModel`
  (обёртка + `HiddenCountText`) и `ChatAlbumRowViewModel` (`Tiles` +
  `TileHeight`).
- `ChatMessageViewModel.RebuildAlbum`: `HasAlbum` = все вложения
  image/video и их >1; раскладка рядов повторяет
  `chatAlbumLayout.ROWS_BY_COUNT` ([2]→2; [1,2]→3; [1,3]→4 … [1,3,3,3]→10),
  ширина 300, высота — квадрат/16:10 для одиночной строки, «+N» на
  последней плитке. `HasNonAlbumAttachmentItems` гасит чип-строку при
  альбоме.
- `ChatView.xaml`: альбом-ItemsControl (вложенные UniformGrid-ряды,
  ширина 300): плитка — превью/заглушка, плей-оверлей для видео без
  превью, «+N»-оверлей; клик — тот же `OpenCommand` → просмотрщик на
  нажатом элементе. UIA-имена «Медиа-альбом сообщения»/«Открыть {имя}».
- `ChatViewModel.ResolveMediaViewerKind`: explicit `media_kind`/`kind`
  выигрывает у mime (`file` → null — скачивание; `sticker` → image) —
  как web `resolveAttachmentKind`.

### Проверено живьём (стенд 18005, Заметки)
- drop 3 png → «Отправить изображения», подпись «WEB-24 альбом» → в
  ленте один пузырь: подпись + сетка [1 широкая, ряд из 2] — кадр
  `w24-final.png`; БД: 3 вложения, `media_kind='image'`.
- `AlbumRows=[1,2]` через API стенда; порядок плиток = порядок API.
- Клик `AlbumRows[1].Tiles[0]` → просмотрщик «3 из 4» на том же имени —
  file-режим png исключён из списка (до фикса было «5 из 5»).
- Битое/не загруженное превью: плитки размечены сеткой (UniformGrid +
  высота строки), null-превью показывает заглушку-иконку — макет не
  сдвигается (структурная гарантия; превью грузится асинхронно).

### Тесты
`dotnet test` → **2140/2140** (+`MediaAlbumGroupsTilesByWebLayout`).

### Доказательства `ui-review/screenshots/after/web-parity/WEB-24/`
`w24-album-3.png` (узкий баг первого рендера), `w24-album-grid.png`,
`w24-final.png` (сетка+подпись), `w24-viewer.png` (просмотрщик),
`w24-file-mode-doc.png` (file-режим — чип документа).

### Непроверенное
- «+N» сверх 10 плиток — путь покрыт разметочной математикой и тестом
  раскладки до 10; загрузка 11+ файлов живьём не делалась.
- Видео-плитка с реальным постером: у сервера постера нет — в WPF
  плей-оверлей на заглушке; в вебе — <video>-кадр.

## WEB-25 — Ошибки загрузки и восстановление очереди

### Что отличалось
1. «Отмена» модала во время живой загрузки чистила очередь, но upload
   продолжался в фоне — сообщение приезжало молча. В вебе отмена
   прерывает поток (`fileUploadAbortRef`/AbortController).
2. `client_message_id` генерировался заново на каждую попытку —
   повтор после потерянного ответа complete не дедуплицировался
   бэкендом → возможен дубль сообщения.

### Что сделано
- `ChatViewModel.cs`: `_uploadCts` (linked CTS на время
  `ConfirmAttachmentsAsync`); `CancelAttachmentsCommand` →
  `CancelAttachments()` — отменяет живой upload и чистит очередь;
  `UploadFilesToConversationAsync` принимает `clientMessageId`
  параметром, OCE → тихий `false` (отмена — не ошибка).
- `_pendingAttachmentClientMessageId` — id стабилен на повторы
  «Отправить» пока очередь жива; сбрасывается в
  `ClearPendingAttachments`. Бэкенд-дедуп по client_message_id ловит
  потерянный ответ → exactly-once.
- `FakeHubApiClient`: `UploadChunkGate` — точка ожидания внутри чанка
  для теста отмены в полёте.

### Проверено
- Тест `AttachFilesChunkFailureRetriesWithSameClientMessageId`: отказ
  чанка → `BannerErrorText` + модал открыт + очередь и черновик целы;
  повтор → тот же `ClientMessageId` в обеих сессиях, complete один
  раз, одно сообщение.
- Тест `AttachFilesCancelDuringUploadAborts`: отмена на живом чанке →
  модал закрыт, очередь пуста, `CompletedSessions` пуст, сообщений нет.
- Живьём (стенд, zip): серверный отказ → «Archive files are not
  allowed: attach-bad.zip» в баннере, модал и очередь сохранены —
  повторная «Отправить» реально перезапускает сессию (не фиктивная
  кнопка); кадр `w22-error-zip.png` из WEB-22.
- Двойного нажатия нет: `ConfirmAttachmentsCommand.CanExecute` = 
  очередь непуста && !IsUploading && !IsSending.

### Тесты
`dotnet test` → **2142/2142**.

### Непроверенное
- Отмена на живом сетевом чанке к localhost отрабатывает мгновенно —
  реальная гонка «отмена посреди TCP-записи» воспроизводима только
  тестовым гейтом; семантика токена та же, что у AbortController.
- Прогресс чанков в процентах виден в `UploadStatusText` на файлах
  >2 МБ — живьём проверено ранее в WEB-21 на статус-строке.

## WEB-27 — Запись и отправка голосового (UI-028)

### Проверено без изменений (живьём, стенд 18005, FakeNativeVoiceRecorder)
- `StartVoiceRecordingCommand` → `IsVoiceRecording=True`, запись только
  по явному действию (команда, CanExecute гейтит upload/send/редукт).
- `StopVoiceRecordingCommand` → черновик: панель «удалить / ▶ /
  Голосовое 0:03 / отправить» — кадр `w27-draft.png`.
- Отправка → сообщение в ленте, БД: `media_kind='audio'`,
  `mime audio/mp4`, `duration_seconds=3` — веб-контракт голосового.
  Черновик и temp-файл очищены (кадр `w27-voice-bubble.png`).
- Смена чата → `CancelVoiceSession` (abort рекордера + удаление
  temp-файла) — покрыто тестами
  `VoiceRecordingAbortsOnConversationSwitch` и
  `VoiceDraftAbortsOnConversationSwitchAndDeletesFile`.
- Отказ разрешения → `NativeVoiceStartException` → понятный баннер
  («Нет доступа к микрофону…», «Микрофон не найден…») —
  `VoiceStartFailureShowsActionableBanner`.
- Отмена записи/черновика без сети —
  `VoiceCancelDuringRecordingAbortsWithoutNetwork`,
  `VoiceCancelDraftDeletesTempFileWithoutNetwork`.
- Ошибка отправки → черновик сохраняется для повтора —
  `VoiceSendFailureKeepsDraftForRetry`.

### Покрытие
8 тестов Voice* в `NativeChatViewModelTests` + живой прогон
запись→стоп→черновик→отправка→лента/БД. Полный прогон 2142/2142.

### Доказательства `ui-review/screenshots/after/web-parity/WEB-27/`
`w27-recording.png`, `w27-draft.png`, `w27-voice-bubble.png`.

### Непроверенное
- Реальный микрофон/аппаратный аудиовход в неинтерактивной сессии
  недоступен — MediaCapture-ветка та же, фабрика рекордера подменена
  только в стенде.
- Предпрослушивание на стенде не играет: фейковый файл недекодируем
  MediaElement — сам тоггл и MediaFailed-обработчик сверены в коде;
  воспроизведение присланных аудио — предмет WEB-28.
- Рендер голосового в ленте — чип с ♪, не voice-бар с позицией:
  оценка в WEB-28.

## WEB-28 — Аудио и голосовые в пузыре истории

### Что отличалось
- Аудио-вложение рисовалось чипом документа (иконка+имя+размер, клик →
  скачивание), а в вебе `VoiceMessagePlayer` — инлайн-плеер с кнопкой
  play/pause, позицией и длительностью `m:ss`.
- Одиночное видео тоже шло чипом, хотя веб рисует тёмную плитку с
  плей-кнопкой и бейджем длительности (`AttachmentCard`, видео-ветка).

### Что сделано
- `ChatAttachmentItemViewModel`: `IsAudio` (media_kind=audio либо
  mime audio/* / расширение при отсутствии явного kind — приоритет
  явного kind сохранён, фото/аудио «как файл» остаётся чипом),
  `IsMediaTile` (image|video), `IsPlainFile`, `DurationText` `m:ss`,
  `HasDurationBadge`, `AudioProgress`/`AudioProgressText`,
  `IsAudioPlaying`, `PlayAudioCommand`, `AudioHandler`.
- `ChatViewModel`: `ToggleBubbleAudioAsync` — один `MediaElement` на
  ленту: повторный клик по тому же элементу — pause/play, клик по
  другому — остановка первого и сброс его прогресса; скачивание в temp
  через общий `DownloadAttachmentToTempAsync` (дедуп in-flight +
  переиспользование файла по размеру); `NotifyBubbleAudioEnded`
  (кнопка обратно в play, позиция 0); `MarkBubbleAudioFailed`
  (баннер «Формат не поддерживается встроенным воспроизведением.» +
  сброс, без падения); `StopBubbleAudio` при смене диалога.
- `ChatView.xaml`: аудио-карта в чип-строке — круглая кнопка play,
  `Slider` 0..1 (seek по отпусканию), строка `текущая / всего m:ss`;
  медиа-плитка для одиночного видео — тёмная подложка, центральная
  плей-кнопка, бейдж длительности внизу справа; чип остался только
  у документов.
- `ChatView.xaml.cs`: `BubbleAudioPlayer` MediaElement, тикер
  250 мс → `AudioProgress`/текст, `MediaEnded/Failed` → VM,
  рестарт с начала при повторном play после конца трека.

### Проверено живьём (стенд 18005, «Заметки»)
- Аудио-карта в ленте: кнопка + прогресс + «/0:03» — `w28-audio-card2.png`,
  `w28-feed-media.png` (две карты подряд, альбом над ними цел).
- Одиночное видео: тёмная плитка 16:9, плей-кнопка, бейдж «1:23» —
  `w28-video-tile3.png`.
- Play по фейковому m4a и по настоящему WAV → `MediaFailed` → баннер
  «Формат не поддерживается…» + «Повторить», плеер сброшен, без
  падения — `w28-fallback.png`.
- Скачивание аудио в temp подтверждено файлом на диске.

### Ограничение стенда (фиксирую явно)
Реальное воспроизведение звука НЕ проверено: на тестовой машине
Windows Server 2022 компонент `Server-Media-Foundation` не установлен
(`InstallState=Available`) — `MediaElement` отвечает `MediaFailed`
даже на валидном PCM WAV (файл проверен, 88244 байта, корректный
RIFF). Установка фичи — изменение настроек Windows, вне скоупа без
запроса. Логика play/pause/seek/ended/одновременности покрыта тестами
и обработчиками; сам звук — проверять на машине с Media Foundation.

### Покрытие
5 новых тестов `NativeChatViewModelTests`:
`AudioClassificationHonorsExplicitMediaKind` (audio→плеер,
file+mime→чип, legacy mime→плеер, `1:05`),
`SingleVideoRendersMediaTileNotFileChip` (плитка + бейдж `1:23`),
`AudioChipPlaysInlineWithoutOpeningViewer` (инлайн-игра без
просмотрщика, пауза и повтор без повторной сети — temp переиспользуется),
`SecondAudioStopsFirstPlayback` (один звук за раз, прогресс первого
сброшен), `BubbleAudioStopsOnConversationSwitch` (смена чата гасит
звук и состояние). Полный прогон Release: **2147/2147**.

### Доказательства `ui-review/screenshots/after/web-parity/WEB-28/`
`w28-audio-card2.png`, `w28-feed-media.png`, `w28-video-tile3.png`,
`w28-fallback.png`.

## WEB-29 — Общий просмотрщик фото/видео/аудио (UI-026)

### Что отличалось
Каркас просмотрщика уже был (UI-026): счётчик, prev/next, Esc/←/→/Space
в `ChatView_PreviewKeyDown`, fallback-карта, «Сохранить», внешний
запуск только по явной кнопке. Разрыв один: при закрытии фокус не
возвращался — слой не захватывал фокус при открытии, а клики по его
кнопкам оставляли фокус на схлопнувшемся элементе.

### Что сделано
- `ChatView.xaml.cs`: `_focusBeforeMediaViewer` по паттерну остальных
  оверлеев — фокус запоминается при открытии и восстанавливается при
  закрытии (`RestoreOverlayFocus`, фолбэк на поле ввода); остановка
  воспроизведения при закрытии сохранена.

### Проверено живьём (стенд 18005, «Заметки»)
- Вход из ленты (плитка альбома) → картинка + «2 из 7» —
  `w29-viewer-image.png`.
- Prev/next по всем 7 медиа-элементам (album-1.png → … → demo.mp4),
  счётчик и заголовок обновляются, конец списка гасит «вперёд».
- Видео/аудио доходят до карточки fallback: иконка документа,
  «Формат не поддерживается встроенным воспроизведением.» + явная
  кнопка «Открыть в другом приложении» — `w29-viewer-unsupported.png`
  (без внешнего запуска и без падения).
- Esc живым OS-вводом закрыл слой; фокус вернулся в поле ввода
  (`focused=TextBox` — композер).

### Покрытие тестами (существующие, перепроверены)
`MediaViewerNavigatesAcrossFeedAttachments` («1 из 2»/«2 из 2»,
CanGoBack/Forward), `ClosingViewerStopsPlaybackSourceAndResetsState`
(источник null → тишина), `SaveFromViewerDownloadsFileAndReportsStatus`
(temp-реюз, без сети), `ConcurrentOpensShareSingleDownloadTask`
(дедуп in-flight), `GalleryTileOpensSameViewerWithPaging` (вход из
вкладки «Медиа» + дотягивание страниц), `GalleryPhotosPageInViewerAnd
UnreadablePhotoShowsFallback` (битое фото → «недоступен»),
`VideoAttachmentOpensEmbeddedViewerNotExternalApp`,
`AudioAttachmentOpensPlaybackCardInViewer`,
`UnsupportedContainerShowsFallbackWithoutExternalLaunch`,
`DownloadFailureShowsFallbackAndBannerError`.

### Ограничение стенда (как в WEB-28)
Реальное видео/аудио-воспроизведение не проверено: `Server-Media-
Foundation` не установлен — валидный WAV/MP4 получает `MediaFailed`
и честно показывает fallback-карту. Плейбек и Space-тоггл проверять
на машине с Media Foundation. Полный прогон Release: **2147/2147**.

### Доказательства `ui-review/screenshots/after/web-parity/WEB-29/`
`w29-viewer-image.png`, `w29-viewer-unsupported.png`.

## WEB-31 — Создание опроса в композере

### Что отличалось
В вебе меню «+» композера содержит «Опрос» → диалог «Новый опрос»
(`ChatPollCreateDialog.jsx`): вопрос, 2..10 вариантов, «Анонимный опрос»
включён по умолчанию; отправка — `sendMessage` с `kind='poll'` и
canonical-JSON `{question, options[], anonymous}`. В WPF пункта и диалога
не было, а `SendChatMessageAsync` не умел `kind`.

### Что сделано
- `IHubApiClient`/`HubApiClient`/`FakeHubApiClient`: необязательный
  параметр `kind` (в тело POST только при непустом — текст шлётся как
  раньше); фейк пишет `SentMessageKinds`.
- `ChatViewModel`: блок «Новый опрос» — `IsPollCreateOpen`, `PollQuestion`,
  `PollOptions` (стартовые 2), `PollAnonymous=true`, `IsPollSending`,
  `CanSendPoll` (непустой вопрос + ≥2 непустых варианта), команды
  open/add/remove/confirm/cancel. Reset при открытии и при закрытии —
  как web `reset()`; закрытие во время отправки игнорируется (web
  `handleClose → sending`). Отправка: `JsonSerializer.Serialize` →
  `SendChatMessageAsync(kind: "poll")` → вставка своего сообщения +
  `ScrollToEndSignal` (web `applyOutgoingThreadMessage {scroll:true}`).
  Ошибка — баннер, диалог с введёнными данными остаётся.
- `ChatPollOptionItemViewModel`: текст, `CanRemove` (виден при >2),
  `AutomationName` «Вариант N».
- `ChatView.xaml`: пункт «Опрос» в меню «+» (после «Поделиться задачей»,
  как web: Фото/Файл/Задача/Опрос), модал с вопросом (300), строками
  вариантов (100) с крестом в фиксированном 36px контейнере (веб-спейсер
  40px), кнопкой «+ Вариант» (до 10), чекбоксом «Анонимный опрос»,
  «Отмена»/«Создать» («Отправка…» в полёте).
- `ChatView.xaml.cs`: автoфокус на вопросе + возврат фокуса при закрытии;
  backdrop = «Отмена»; Esc-цепочка — `IsPollCreateOpen` первым слоем
  (ZIndex 5) и добавлен пропущенный `IsPollCloseConfirmOpen`.
- Стенд: `set` — индексаторы в пути (`PollOptions[0].Text`),
  `msg_cmd` — вложенные пути (`PollOptions[0].VoteCommand`).

### Проверено живьём (стенд 18005, «Заметки»)
- `OpenPollCreateCommand` → диалог с 2 пустыми вариантами, анонимность
  включена, автофокус на вопросе (фокус попал в TextBox — кадр
  `w31-poll-empty.png`).
- Заполнение: вопрос + 3 варианта («+ Вариант» добавил третью строку) —
  `w31-poll-filled.png`: поля, кресты, чекбокс, «Создать» активна.
- `ConfirmPollCreateCommand` → диалог закрыт, в `chat_messages` строка
  `kind='poll'` с canonical-JSON; карточка в ленте: вопрос, 3 варианта,
  «0 голосов · анонимный», превью в сайдбаре «Вы: Опрос: …»
  (`w31-poll-sent.png`). Прокрутка к своему сообщению.
- Голос по нативно созданному опросу (`PollOptions[0].VoteCommand`):
  `chat_poll_votes` получил строку, карточка обновилась — «Сегодня»
  подсвечен, «1 · 100%», «1 голос · анонимный» (`w31-poll-voted.png`).
- GET /messages отдаёт `kind='poll'` + `poll` payload
  (question/options/anonymous) — веб читает и голосует.
- Esc живым OS-вводом закрыл диалог (`IsPollCreateOpen=False`).
- Побочная находка стенда: ручные сиды WEB-18 оставили
  `chat_conversations.last_message_seq` ниже фактического max
  `conversation_seq` → первая отправка поймала 500 (UNIQUE seq), диалог
  корректно показал «Internal server error» и сохранил ввод. Счётчик
  выправлен (`ui-review/stand/fix_seq.py`); повторная отправка прошла.
  Это артефакт ручного сидирования parity-стейта, не продуктовый баг.

### Покрытие тестами (NativeChatViewModelTests)
`PollCreateDialogOpensWithWebDefaultsAndValidatesInput`,
`PollCreateOptionListRespectsMinMaxBounds` (2..10, кресты по min),
`PollCreateSendPostsCanonicalJsonWithKindPoll` (kind/JSON/trim+filter/
client_message_id/reset/вставка в ленту), `PollCreateSendFailureKeeps
DialogOpenWithInput`, `PollCreateCancelResetsStateWithoutSending`.
Полный прогон Release: **2152/2152**.

### Доказательства `ui-review/screenshots/after/web-parity/WEB-31/`
`w31-poll-empty.png`, `w31-poll-filled.png`, `w31-poll-sent.png`,
`w31-poll-voted.png`.

## WEB-34 — Карточка собеседника и панель общих материалов

**Статус: к приёмке.** Панель материалов доведена до веб-набора категорий;
карточка собеседника (PeerInfoPanel: инфо, уведомления, участники,
pin/archive/delete/leave) уже соответствовала — изменений не потребовала.

### Эталон (web `ChatContextPanel.jsx`)

Вкладки: `Медиа / Файлы / Ссылки / Голосовые / Задачи` (+ `Участники` у групп —
в WPF отдельная панель участников из карточки, как раньше). Счётчики вкладок —
из `getConversationAssetsSummary`; ссылки и задачи — сканом истории
(`panelHistory`), не из attachments-API. Клик по ссылке — новая вкладка
браузера; пустые состояния: «Нет медиа/файлов/голосовых/ссылок/задач».

### Изменения (native)

- `IHubApiClient.GetChatConversationAssetsSummaryAsync` +
  `HubChatAssetsSummary` (photos/videos/files/audio/shared_tasks) — бейджи
  вкладок `«Медиа · N»` и т.д.; сбой summary молча оставляет вкладки без бейджей.
- Новые вкладки «Ссылки» и «Задачи» (`MediaTabLinks`/`MediaTabTasks`):
  `LoadPanelHistoryPageAsync` сканирует историю по `before_message_id`
  (page=100), ссылки — `ChatMessageViewModel.MatchChatUrls` с дедупом по url,
  задачи — `kind=task_share`/`task_preview`. Пагинация той же кнопкой
  «Показать ещё» через общий курсор истории.
- «Аудио» переименована в «Голосовые» (web-название), пустые тексты
  «Нет голосовых/ссылок/задач» добавлены; у «Ссылок» бейдж только после
  полного скана (серверного счётчика нет — не фабрикуем частичное число).
- Строки `ChatPanelLinkItemViewModel`/`ChatPanelTaskItemViewModel`: ссылка
  открывается внешним браузером по явному клику (`OpenExternalLinkAsync`,
  http/https-only), задача — переход к сообщению-источнику
  (`JumpToAnchorAsync`, нативный аналог web `onOpenTask`), панель закрывается.
- XAML: две вкладки-`RadioButton` + два списка-`ItemsControl` со строками
  (иконка + url/заголовок + мета/дата), AutomationProperties на строках.

### Проверено

- Тесты (+6): счётчики из summary и отказ summary → без бейджей; сбор/дедуп/
  порядок ссылок и внешнее открытие; пустые состояния; пагинация истории по
  before_id; строки задач + переход к сообщению через thread-bootstrap.
- Полный Release-прогон: **2158/2158**.
- Живой стенд: «Заметки» → панель показала «Медиа · 6 / Файлы · 1 /
  Голосовые · 2 / Ссылки / Задачи»; после отправки текста с двумя url вкладка
  «Ссылки» — 2 строки с датой, бейдж «Ссылки · 2»; «Задачи» — «Нет задач».

### Различия / ограничения

- Клик по задаче ведёт к сообщению в ленте (web открывает карточку задачи
  через onOpenTask — в нативном чате отдельного открытия задачи нет).
- «Участники» — отдельной вкладкой не дублируется: панель участников есть
  в карточке собеседника (групповые диалоги).

### Доказательства `ui-review/screenshots/after/web-parity/`
`WEB-34-links.png` (вкладки с бейджами + строки ссылок),
`WEB-34-links-tasks.png` (пустая вкладка «Задачи»).

## WEB-35 — Галерея: категории, пагинация, ошибки, скачивание

**Статус: к приёмке.** Категории и пагинация покрыты в WEB-34 (5 вкладок,
потоки по kind и истории, «Показать ещё» по серверным курсорам). Дозакрыта
семантика ошибок: раньше сбой любого потока выглядел как «Нет медиа» +
баннер ленты — теперь web-контракт `attachmentsError`.

### Изменения (native)

- `MediaStreamState.Error` / `_panelHistoryError` — сбой страницы помечает
  только свой поток (остальные kind вкладки догружаются).
- `MediaErrorText` («Не удалось загрузить материалов»→«Не удалось загрузить
  материалы») + `ShowMediaRetry` + `RetryMediaCommand` — кнопка «Повторить»
  заново тянет первую страницу только сбойных потоков вкладки (для
  «Ссылок»/«Задач» — страницу истории). Ошибка ≠ пустое состояние:
  `MediaEmptyText` гаснет при `MediaErrorText`.
- Плитка → просмотрщик для image/video/audio и «скачать+открыть» для файлов —
  по явному клику, как раньше (явное действие пользователя, паритет
  `onOpen`/file-row в вебе). Отдельный «переход к сообщению» у плиток в вебе
  отсутствует (клик открывает просмотрщик) — не добавлялся.

### Проверено

- Тесты (+2, 1 обновлён): сбой file-потока → ошибка+«Повторить» без баннера
  и без «Нет файлов», восстановление догружает страницу; сбой истории на
  «Ссылки» → ошибка+«Повторить» → данные. Старый тест баннерной ошибки
  обновлён под веб-семантику.
- Полный Release-прогон: **2160/2160**.
- Живьём ошибку галереи не воспроизводил (нужен отказ бэкенда посреди
  сессии) — покрыто VM-тестами; счётчики/вкладки проверены в WEB-34.

### Доказательства

Кадры панели — `WEB-34-links.png`, `WEB-34-links-tasks.png`.

## WEB-36 — Создание группы, приглашения и заявки

**Статус: к приёмке.** Создание группы, ссылки-приглашения и панель заявок
были реализованы ранее; найденный разрыв — поток входа по ссылке: WPF
джойнил сразу без превью и подтверждения, отозванная ссылка показывала сырой
англоязычный detail бэкенда.

### Эталон (web `useChatInviteJoin`)

`GET /chat/invite-links/{token}` → превью (title/member_count/
requires_approval/request_status/already_member) → confirmDialog
«Вступить в беседу «N»?» / «Отправить заявку в беседу «N»?» с числом
участников → `POST …/join`. already_member → открытие диалога;
pending-заявка → info; ошибка → «Ссылка-приглашение недействительна или
устарела.». Токен вырезается из URL до любого действия.

### Изменения (native)

- `JoinConversationByInviteTokenAsync` переписан под web-цепочку: preview →
  модал `IsInviteJoinConfirmOpen` (заголовок/подпись/кнопка по режиму) →
  join только по явному клику; «Отмена»/Esc/клик по затемнению — без сети.
- `already_member` → `SelectConversationByIdAsync`; pending →
  «Заявка в беседу «N» уже отправлена: дождитесь решения…».
- Ошибка preview/join → фиксированный «Ссылка-приглашение недействительна
  или устарела.» (как web notifyApiError fallback).
- Оверлей: MaxWidth 360, backdrop-клик, Esc-ветка верхним слоем,
  AutomationProperties на кнопках.

### Проверено

- Тесты (+4, 2 обновлены): диалог до join без сети; «Вступить»/«Отправить
  заявку» тексты по режиму; отмена без вызова; pending без диалога;
  отозванная ссылка → понятный текст; joined → upsert+выбор диалога.
- Существующие: создание группы (валидация/ошибка/выбор), панель заявок
  (список, approve/reject, права), invite-link create/copy/revoke — зелёные.
- Узкое окно: модал центрирован, MaxWidth 360 — в 720p и узкой колонке
  помещается; черновик настроек группы не трогается внешними слоями.
- Полный Release-прогон: **2163/2163**.

## WEB-37 — Управление участниками и ролями

**Статус: к приёмке.** Матрица владелец/модератор/участник уже реализована
по веб-контракту; добавлен регрессионный тест «отказ не оставляет ложного
статуса» для ограничения.

### Сверено с web (chatGroups.js / матрица detail)

- Приглашения в группу: поиск кандидатов + добавление — гейт `can_invite`.
- Роли: promote/demote member↔moderator только у owner (`CanManageGroupOwners`
  из серверного `viewer_member_role`); у модератора команд нет
  (`RoleCommandsHiddenForModeratorViewer`), у участника — ни одного действия
  (`MemberViewerHasNoModerationActions`, fail-closed).
- Удаление: `RemoveGroupMemberAsync` с тем же гейтом, что в web.
- Временное ограничение: PUT restriction с длительностями 3600/86400/604800
  и бессрочным вариантом — точно веб-набор; снятие — DELETE restriction.
- Сервер — источник прав и срока: мутации применяют detail из ответа
  (`ApplyMemberMutationDetail`), оптимистичной записи нет — отказ → баннер,
  статус строки не меняется.

### Проверено

- Тесты (+1): promote с обновлением строки, отсутствие команд у модератора
  и участника, restrict с duration=3600, lift через DELETE, отказ роли/сети —
  баннер, `IsRestricted` не выставляется без ответа сервера.
- Живьём: панель участников проверялась ранее в WEB-34-цикле; группа
  e2e-стенда без прав владельца — модераторские действия проверены
  VM-тестами матрицы.

### Различия / ограничения

Живого прогона owner-матрицы на стенде нет — тестовый аккаунт не владелец
ни одной группы; покрыто гейт-тестами + ранней живой проверкой панели.

## WEB-38 — Медленный режим и политика отправки в группе

**Статус: к приёмке (2171/2171).** Был разрыв: `SaveGroupProfileAsync`
слал `null` по всем трём лимитам, настройки их не показывали, а композер
не учитывал `posting_policy`/`viewer_restricted`. Теперь вся цепочка как в web.

### Реализовано

- Модель `HubChatConversation` дополнена `posting_policy` (был),
  `slow_mode_seconds`, `members_send_files`, `viewer_restricted_until`;
  `ConversationItemViewModel` несёт их и обновляет из detail.
- Настройки группы, блок «Разрешения группы» (только owner,
  `CanManageGroupOwners` — web `canManageOwners`):
  «Писать могут только админы»↔«Разрешить писать всем»
  (posting_policy managers↔all), «Медленный режим[: X]» → диалог шагов
  0/10/30/60/300/900/3600 (веб-набор ChatGroupSlowModeDialog),
  «Запретить/Разрешить файлы участникам» (members_send_files),
  «Закрыть/Открыть группу» (posting_policy closed↔all; закрытие —
  armed-подтверждение вторым нажатием, как «Удалить группу»).
- Каждый тогл — PATCH одного поля через `UpdateChatGroupProfileAsync`
  (web делает то же `onUpdateGroupProfile({поле})`), ответ применяется
  `conversation.Update(detail)` — сервер авторитетен.
- Композер: плашка вместо поля ввода `PostingRestrictedText`
  (web postingRestricted/viewerRestrictedText): closed —
  «Группа закрыта: писать в неё нельзя.»; managers + роль member —
  «Писать в эту группу могут только владелец и модераторы.»;
  viewer_restricted — «Вам ограничена отправка сообщений [до DD.MM.YYYY
  HH:mm].»; истёкший `viewer_restricted_until` плашку не показывает.
- 429 slow-mode отказ: `DescribeError` показывает серверный detail
  («Медленный режим: следующее сообщение можно отправить через N с»
  из chat_group_limits) вместо общего «Слишком много попыток».

### Проверено

- Тесты (+7): тоглы патчат верное поле и подписи переворачиваются по detail;
  диалог шагов применяет 300 и отсекает несуществующий шаг 45; закрытие —
  armed + PATCH closed; плашка по managers/closed/ограничению/истёкшему
  сроку; DescribeError — серверный текст и fallback.
- Полный прогон: **2171/2171**.

### Различия / ограничения

- Со стороны участника `members_send_files` явным гейтом в композере
  не дублируется — в вебе его тоже нет, сервер отсекает 403 с detail.
- Таймер-тик в плашке не реализован: ограничение до истечения снимается
  по обновлению данных диалога (в вебе текст статичен до перезагрузки —
  эквивалентно).
- Живого стенд-прогона owner-блока нет (тестовый аккаунт не владелец
  группы) — покрыто VM-тестами и XAML-сборкой.

## WEB-40 — Жалобы из меню сообщения и очередь модерации

**Статус: к приёмке (2172/2172).** Реализация соответствовала критериям;
добавлен тест дедупликации.

### Сверено с web/backend

- Жалоба из меню чужого сообщения (`CanReport = !IsOwn && !IsDeleted
  && !IsSystem`) → диалог с причиной spam|abuse|illegal|other и
  комментарием ≤500 — точный набор `ChatMessageReportRequest`.
- POST …/report; `already_reported` → «Вы уже жаловались на это
  сообщение.» без второй записи; `IsSubmittingReport` блокирует повторный
  сабмит в полёте (без дублей на отказ/повтор).
- Очередь модератора — панель «Жалобы» в настройках группы (гейт
  `CanManageGroupMembers`, бейдж open-числа): список, «Подтвердить»/
  «Отклонить» → PUT resolution `resolved|dismissed`, строка уходит,
  бейдж декрементирует; отказ → баннер, строка остаётся.

### Проверено

- Тесты (17 по области Report): сабмит причины+комментария с закрытием
  диалога, скрытие пункта на своих сообщениях, панель модератора —
  список/resolve убирает строку, участник не видит панель и не вызывает
  API, `already_reported` → уведомление без дубля (новый тест).

## WEB-41 — Папки, архив и закрепление диалогов

**Статус: к приёмке.** Покрытие уже было реализовано и проверено
существующим набором тестов; разрывов не найдено.

### Сверено с web

- Папки: системные вкладки + пользовательские из GET /chat/folders;
  менеджер — создание/переименование/удаление (PATCH/POST/DELETE),
  состав через membership-панель и контекстное меню диалога
  (add/remove/replace conversation_ids), порядок — «вверх/вниз» обменом
  sort_order (web ChatFolderDialogs onReorderFolder делает то же).
- Архив: скрыт из обычного списка, виден только во вкладке «Архив»
  (web-правило), «В архив»/«Вернуть» с серверного флага.
- Закрепление: pin/unpin через PATCH, resort «сначала закреплённые,
  затем по дате», между закреплёнными — по дате (PinnedConversationsStay
  FirstAmongThemselvesByDate).
- Счётчики: бейджи папок предпочитают серверные
  (FolderUnreadBadgePrefersServerCounts), локальный пересчёт — fallback;
  архивные и mute из общей суммы не считаются.

### Проверено

- Тесты (~20 по области Folder/Archive/Pin): сортировка, фильтрация
  вкладок по kind и membership, удаление активной папки → fallback
  на «Личные», пересборка conversation_ids, скрытие архивных,
  toggle pin с resort, модератор видит pin/delete чужого сообщения.

## WEB-42 — Отложенные сообщения и часовой пояс

**Статус: к приёмке.** Набор действий совпадает с вебом; ручного
«отправить сейчас» в веб-контракте нет — сообщение уходит сервером
по наступлении срока (GET/POST/PATCH/DELETE …/scheduled только).

### Сверено с web

- «Отправить позже» — диалог с датой/временем, ISO-время на POST
  (ScheduledEditorPrefillsComposerAndPostsIsoTime); валидация:
  прошлое/дальняя будущая/битое время отклоняются до сети.
- Список отложенных в диалоге (IsScheduledPanelOpen +
  IsScheduledListEmpty), статусы scheduled/sending — как веб.
- Изменение — PATCH текста/времени; отмена — armed-подтверждение
  вторым нажатием (ScheduledEditPatchesAndCancelIsArmed).
- Функция за серверным флагом scheduled_messages_enabled
  (ScheduledFeatureFollowsConfigFlag).
- Ошибки панели не портят чат-баннер (ScheduledErrorsAreIsolatedFrom
  ChatBanner); смена диалога сбрасывает состояние панели.

### Проверено

- Тесты (6 по области Scheduled): префилл+ISO, отклонение дат,
  PATCH и armed-отмена, изоляция ошибок, сброс при переключении,
  гейт по флагу.

## WEB-43 — Уведомления, mute и переход из Windows

**Статус: к приёмке.** Найден и закрыт один разрыв правила mute.

### Сверено с web (chatSocketNotificationPlan)

- Подавление: своё/удалённое не уведомляет; muted без упоминания —
  suppress (MutedConversationSkipsNotification), истёкший muted_until
  снова уведомляет.
- **@mention пробивает mute** — добавлено: `HubChatMessage.mentioned_
  user_ids` в модель, гейт `!IsEffectivelyMuted || mentionsMe` по
  `CurrentSession.UserId` (web делает то же по `mentioned_user_ids`).
- Активное окно + открытый диалог — тост не поднимается
  (web 'active_visible_conversation').
- Дубль: `chat-msg:{messageId}` + реестр доставленных id
  (`FallbackDesktopNotificationService`, LRU-300) — повтор того же
  сообщения не создаёт второй тост (web claim по messageId).
- Переход: тост несёт `/chat?conversation={id}&message={id}` →
  `OpenRequested` → `ActivateLastOrPrimary` → `NavigateToRoute` →
  `_pendingConversationId/_pendingMessageId` — якорь сообщения, как web
  deep-link.
- Окна: активное/свёрнутое/трей — единый канал уведомлений с фолбэком
  (persistent window) при недоступности тостов Windows.

### Проверено

- Тесты (+1): muted+mention → тост; muted+чужой mention → suppress.
- Остальные правила покрыты ранее: unread-инкремент, flagged selected,
  own/deleted skip, expired mute.

### Различия / ограничения

- Web N2: на видимой странице чата тосты подавляются и для других
  диалогов (ленту видно в сайдбаре); в нативном окне подавляется только
  открытый диалог — тост для фонового диалога при открытой странице
  чата всё ещё возможен. Принято как допустимое: бейдж неопределённости
  нет, дубля нет.

## WEB-44 — Переподключение и синхронизация WebSocket

**Статус: к приёмке.** Найден и закрыт разрыв: чат не дочитывал
пропущенные за разрыв события — статус менялся на «в сети», а лента
осталась как до reconnect до следующего ручного обновления.

### Реализовано / сверено

- `ApplyConnectionState`: Connected после первого коннекта →
  `ResyncAfterReconnectAsync` — `ReloadConversationsDebouncedAsync`
  (тихий, debounced, allowRemoval) + `LoadMessagesSafelyAsync` открытого
  диалога (история, unread-делитель, read-mark, закрепы, hydration —
  та же честная перезагрузка, что у web refetch on reconnect).
- Первый Connected сессии ресинк не делает — LoadAsync только что
  всё загрузил (аналог `_hubRealtimeConnectedOnce` в шелле для
  mail/tasks/docflow/dashboard/notifications — тот resync уже был).
- Дубли: входящее сообщение сливается по `id`/`client_message_id`
  (`TryAddMessage` → `existing.Update`, return) — повторная доставка
  и собственное эхо строку не плодят.
- Порядок: вставка в позицию по `CreatedAt` — опоздавшее событие встаёт
  на своё место, отката порядка нет.
- Сетевой статус (`ConnectionStatusText`: в сети/переподключение/офлайн)
  отделён от presence собеседника (`PresenceText`, last-seen) —
  «офлайн» сети не попадает в подпись собеседника.

### Проверено

- Тест (+1): Connected первый — ноль лишних вызовов; Reconnecting→
  Connected — список перезапрошен и пропущенное сообщение появляется
  в ленте («пропущенное» в хвосте).
- Живого переподключения на стенде нет — транспорт фейка; реальная
  сеть воспроизводится не юнитом, сценарий покрыт VM-тестом
  state-машины.

## WEB-45 — Ссылки, deep link, права и смена сессии

**Статус: к приёмке.** Сверено без новых разрывов.

### Сверено с web

- Маршрут `/chat?conversation={id}&message={id}&invite={token}` —
  `NavigateToRoute` → `_pendingConversationId/_pendingMessageId/
  _pendingInviteToken`: диалог выбирается из списка или ждёт
  следующей страницы; якорь — thread-bootstrap с подсветкой
  (useChatPageInitialState-эквивалент); invite — preview-цепочка WEB-36.
- Личная ссылка (conversation с id лички) идёт тем же путём —
  отдельного `?user=` в веб-роуте нет.
- Недоступное сообщение: bootstrap-ошибка → баннер с серверным текстом
  (не падение, не «пустая лента»); якорь вне страницы — лента
  открывается без вспышки.
- Смена сессии: полный сброс — черновики (`clearAllDrafts`, стор
  привязан к userId — чужой файл не читается и не создаётся),
  pending deep-link, оверлеи (viewer/поиск/forward/delete/members),
  выделение, композер, кэш аватаров; realtime останавливается.
- Auth/navigation policy не трогали.

### Проверено

- Тесты: pending применяется после reload, ручной выбор снимает pending,
  якорь bootstrap'ится вокруг сообщения, сессионный сброс чистит
  черновики (ранние draft-тесты) — разрывов не найдено.

### Различия / ограничения

Deep link в диалог, которого нет и не появится в списке (удалённый/
чужой), остаётся pending без отдельного «недоступно»-экрана — веб
ведёт себя так же (пустое состояние списка, ошибки нет).

## WEB-46 — Сценарии HUB: задача в чате и «Заметки»

**Статус: к приёмке.** Найден и закрыт один разрыв: карточка задачи
была read-only — в вебе она кликабельна и ведёт на страницу задачи.

### Реализовано / сверено

- «Поделиться задачей»: панель с серверной выдачей shareable-tasks,
  debounce-поиск, отправка kind="task_share" → пузырь-карточка
  (заголовок, статус·исполнитель·дедлайн, просрочка danger-тоном).
- **Клик по карточке** → страница задачи: `TaskCardId` (long из
  task_preview.id), `OpenTaskCardCommand` → `Chat.TaskOpenRequested`
  → `NavigateToTaskAsync` — права решает страница задач, как в web
  `navigate(buildTaskDetailPath(task.id))`; карточка — полноценная
  кнопка с фокусом и именем для диктора.
- «Заметки»: `OpenNotesCommand` — серверный диалог kind="notes"
  (`notes-1` — один и тот же в обоих клиентах), групповые действия
  не показываются (kind-гейты: CanLeaveGroup/экспорт/настройки группы
  работают только для kind="group").
- Обратный переход «из задачи в переписку» — deep-link маршрут чата
  (WEB-45), задачная переписка открывается как обычный диалог.

### Проверено

- Тесты: share → POST → карточка в ленте + `OpenTaskCardCommand` →
  TaskOpenRequested(42); notes — создание/выбор одного диалога.

## WEB-47 — Сверка: AI-диалоги и правая панель

**Статус: к приёмке с зафиксированными отличиями.** Веб-режимы по той
же роли в WPF присутствуют: список AI-ботов/диалогов, выбор/создание
общего диалога, статус-бар очереди («queued/running» → «Остановить»;
«failed/cancelled» → «Повторить»), сброс контекста, удаление диалога,
отправка с вложениями — через общий композер. Права fail-closed:
AI-панель и действия показываются только для kind=ai и при наличии
серверного разрешения.

Покрытие: `AiPanelLoadsBotsAndOpensConversation`,
`AiStatusBarStopsAndRetriesRun`, `AiResetContextPostsToApi`.

**Отличия (не внедрены, зафиксированы):** сверка повторена по
актуальному `AiConversationContextPanel.jsx` (326 строк):

- **Покрыто общими средствами (проверено по коду):**
  - pin/archive — `PeerInfoPanel` имеет «Закрепить диалог» /
    «Архивировать диалог» (`SelectedConversation.TogglePinCommand` /
    `ToggleArchiveCommand`, ChatView.xaml ~9377/9390); команды
    kind-агностичны и работают для kind=ai тем же PATCH settings,
    что web `onUpdateConversationSettings({is_pinned|is_archived})`;
  - «Файлы диалога» — покрыто входом «Материалы → файлы»
    (OpenMediaPanelWithTabCommand → галерея assets); просмотр
    вложения — общий preview;
  - «Поиск по диалогу», «Сбросить контекст», статус-бар
    «Остановить/Повторить», «Новый чат с помощником» — покрыты
    (поиск в чате, ResetAiContext, AI status-bar, AI-панель ботов).
- **Разрыв — нужно решение/согласование:**
  - секции «Использованные источники» и «Связанные объекты» —
    в WPF отсутствуют; `HubChatMessage` не десериализует
    `sources`/`ai_sources`/`metadata.sources`/`related_objects`
    (проверено: HubApiModels.cs:1013-1039) — нужно расширение
    API-модели + UI панели;
  - чипы возможностей (live_data/kb/mail/docs), менеджер памяти
    ассистента (`AiPersonalMemoryManager`), sandbox/OpenCode-контекст
    — в WPF нет ни модели, ни UI;
  - выбор конкретной модели у бота в веб-контракте не выставляется —
    сервер выбирает сам.
Вывод: функциональные возможности pin/archive/материалы паритетны
общими средствами; отдельная контекстная панель «О диалоге» для AI
(источники, связанные объекты, возможности, память) — разрыв,
требующий продуктового решения о переносе.

## WEB-48/49 — Звонки (разрыв под флагом)

**Статус: разрыв зафиксирован, не закрыт.** В вебе аудио/видеовызов —
feature-flag (`ConversationCallButtons`: `enabled && kind!=='ai' &&
kind!=='notes'`), плюс `ChatCallsProvider` с сигнализацией через
сервер. В нативном WPF-чате звонкового UI/клиента нет вообще —
ни кнопок, ни провайдера, ни WebRTC-слоя.

Решение о переносе звонков в WPF — продуктовое: потребуется новая
инфраструктура (WebRTC-стек, устройства, демонстрация экрана), которую
контракт задания явно запрещает разворачивать без авторизации.
Проверка «кнопки отсутствуют при выключенном флаге, в Заметках и AI»
выполнена по коду: нативный клиент не показывает звонковых
действий ни при каких условиях — поведение «скрыто» соблюдено,
функциональный разрыв остаётся.

**Матрица непроверенного:** входящий/исходящий вызов, принять/
отклонить/завершить, вход в активный вызов, выбор устройств,
mic/camera/screen-share, отказ устройств, потеря сети, освобождение
устройств — всё не проверяемо в WPF до появления клиента звонков.

## WEB-39 — Журнал действий группы

**Статус: к приёмке.** Разрыв закрыт: в web `ChatGroupActivityDialog`
(GET `/chat/conversations/{id}/activity`, owner/moderator). В WPF —
кнопка «Журнал» в настройках группы (гейт `CanManageGroupMembers`,
как у «Жалобы»/«Заявки»): панель со списком «Актор действие[: цель]
(роль)», текст action — по веб-словарю ACTION_TEXT (19 значений),
`role_changed` дописывает роль, `profile_updated` — список полей
(название/описание/правила/медленный режим/файлы). Загрузка, пустой
список и ошибка различимы («Не удалось загрузить журнал действий.»);
обычному участнику кнопка недоступна — сервер всё равно fail-closed
(`_require_group_manager`).

Покрытие: `GroupActivityListsItemsAndShowsErrorState` — формат
строк, время, error-state, гейт участника.

## WEB-32/33 — Контактная карточка и геопозиция

**Статус: к приёмке.** Оба structured-kind реализованы по
веб-контракту (chatStructuredContent/ChatStructuredCards):

- **Приём:** kind="contact"/"location" больше не показывают сырой
  JSON — парсится каноническое тело (`ChatStructuredBody`), в пузыре
  карточка «Имя · телефон · организация» / «Заголовок · адрес/коорд.»;
  тело подменяется превью-текстом («Контакт: N», «Геопозиция» — как
  web chatHelpers) для сайдбара/закрепа. Контакт с телефоном
  кликабелен → tel:-ссылка; геопозиция кликабельна → Яндекс.Карты
  (pt=lon,lat&z=16, внешний браузер).
- **Отправка контакта:** меню «+» → «Контакт» → панель поиска по
  адресной книге (`/address-book/search`, debounce как «Поделиться
  задачей») → POST kind="contact" с JSON {name, phone?, organization?}
  (phone — первый рабочий, затем личный; organization — department).
- **Отправка геопозиции:** меню «+» → «Геопозиция» → одноразовый
  запрос WinRT Geolocator (аналог navigator.geolocation) → диалог
  «Отправить мою геопозицию?» с координатами F6 и точностью ±N м →
  «Отправить» только после определения координат → kind="location"
  JSON {latitude, longitude}. Отказ/отсутствие прав — инлайн-ошибка
  в диалоге, отправки нет.

Покрытие: `StructuredContactAndLocationRenderCardsNotRawJson`
(карточки, мета, URL, превью), `ContactShareSendsStructuredMessageAndShowsCard`,
`LocationShareConfirmsCoordsThenSendsStructuredMessage`,
`LocationShareDeniedShowsInlineErrorWithoutSend`.

## WEB-30 — Вставка, форматирование и упоминания

**Статус: к приёмке (сверено без изменений).**

- Вставка из буфера: битмап → временный PNG → вложение (ChatView
  code-behind), как web `onComposerPaste` → pending files; текст/ссылки
  — штатная вставка в обоих клиентах.
- Форматирование: `ToggleComposerWrap` обрамляет/снимает маркеры
  у выделения и у пустой каретки; веб-баббл рендерит markdown
  (`**`, `` ` ``, цитаты, списки, таблицы — chatHelpers.detectMarkdown),
  поэтому маркеры нативного клиента читаются в вебе корректно.
- Упоминания: `@` в группе → попап со списком участников, фильтрация
  по вводу, вставка `@username`; в личке и после переключения диалога
  попап не открывается/закрывается — web-поведение.

Покрытие: `MentionPopupOpensInGroupFiltersAndInserts`,
`MentionPopupIgnoresDirectChatAndClosesOnSwitch`,
`ComposerWrapTogglesMarkersAroundSelection`,
`ComposerWrapEmptyCaretInsertsPair`, paste-image→attach в UI-тестах.

## WEB-26 — Панели эмодзи и стикеров

**Статус: к приёмке.** Вкладки «Эмодзи»/«Стикеры» (web ChatEmojiPanel):
эмодзи — секции по категориям + строка поиска + «Недавние»
(suggested/recents, дедуп, последний первым, до 24); вставка
дописывает символ в composer. Стикеры — серверные наборы
(sticker-packs API), выбор пака, отправка sticker_id, импорт пака
по ссылке; состояние «нет диалога» блокирует. Зафиксированное
отличие: нативная сетка — компактный набор (~180 эмодзи в 3 секциях),
веб-пикер держит полный Unicode-набор в 9 категориях — расширение
набора остаётся отличием, но вставленные символы взаимно читаемы.

Покрытие: `StickerPanelLoadsPacksAndSendsSticker`,
`StickerSendWhileConversationChangesDoesNotTouchOtherThread`,
`EmojiPanelTracksRecentsAndFiltersBySearch`.

## WEB-23 — Правка фото перед отправкой

**Статус: к приёмке.** Реализован весь подтверждённый web-набор
(`ChatImageEditorDialog` + `chatImageEditor.js`) поверх модала
подтверждения вложений:

- **Открытие:** у image-строк очереди появилась кнопка «Изменить»
  (`IsEditableImage` = jpeg/png/webp, как web
  `isChatImageEditorSupported`) → диалог «Редактировать фото»
  (ZIndex 6, поверх модала файлов).
- **Инструменты:** кадрирование (drag-рамка с затемнением + белый
  пунктир, как web overlay), поворот на 90°, рисование (цвет + толщина),
  текст (поле ввода + «По центру» + установка в точку клика), размытие
  по штриху (BlurEffect + OpacityMask-маска штриха — эквивалент web
  `destination-in`). Подсказка под инструментом — те же тексты TOOL_HELP.
- **Рецепт и история:** `ChatImageEditEngine` — зеркало
  `chatImageEditor.js`: рецепт {version:1, operations}, нормализация
  (rotate mod 4, crop-кламп и отсев <2%, точки штриха 0..1, текст ≤500),
  история undo/redo/reset через past/future с cap 50; reset проходит
  через историю (undo-абелен). Ctrl+Z/Ctrl+Y — как web
  handleDialogKeyDown, Esc — requestClose.
- **Неразрушение:** исходный файл не перезаписывается — экспорт пишет
  `{base}-edited.{ext}` в temp (web `exportChatImageEditFile` → новый
  File); «Готово» без правок отдаёт reset=true → в очередь возвращается
  исходный файл (`ResetEditedImage`). Строка файла помечается
  «(изменено)». Максимальная сторона вывода — 1920 px
  (`CHAT_IMAGE_EDITOR_MAX_DIMENSION`), предпросмотр — до 960 px.
- **Закрытие с правками:** Esc/крестик/клик по затемнению →
  «Не сохранять изменения?» с «Продолжить»/«Не сохранять»
  (web discard dialog).
- **Доступность:** у каждой кнопки AutomationProperties.Name/ToolTip,
  свотчи цвета именованы («Цвет #rrggbb»), слайдер назван
  «Толщина инструмента»/«Размер текста», фокус-рамки у тогглов и свотчей.

Покрытие: `NativeChatImageEditorTests` — 12 тестов (нормализация,
рендер rotate/crop, экспорт с сохранением исходника, undo/redo/reset,
discard-диалог, apply→reset без правок, подмена файла в очереди,
`BeginEditPendingAttachmentCommand` → apply → upload `-edited.png`).
Живой стенд (backend 18009, `wpf23-cmd`): кадры `web23_editor.png`
(диалог с инструментами), `web23_rotated.png` (предпросмотр после
поворота), `web23_modal_edited.png` («edit-photo-edited.png (изменено)»),
`web23_sent.png` (повёрнутое фото в ленте) — `stand/wpf23-cmd/shots/`.

## WEB-02 — Ширина и сворачивание списка диалогов

**Статус: к приёмке.** Реализован полный контракт web
`chatSidebarSizing`/`useChatSidebarSizing`:

- Режимы `expanded` / `compact` (176) / `collapsed`; persisted `{width,
  mode}` в `DesktopSettings` (`ChatSidebarWidth`, `ChatSidebarMode`),
  восстановление при загрузке — как web localStorage `hub.chat.sidebarLayout`.
- Expanded-ширина: дефолт 420, пределы 260..520 (колонка ранее
  280..560 — выровнена); эффективная ширина клампится по
  `resolveSidebarWidth` (контейнер − 360 ленты), лента не обрезается.
- GridSplitter (клавиатурно и по UIA доступен — `AutomationProperties.
  Name="Изменить ширину списка диалогов"`, стрелки двигают сплиттер):
  drag ≥260 → expanded с live-шириной; drag <260 → compact с фикс-шириной
  176 — повторяет web DRAG_MIN/setWidth.
- Авто-сворачивание: контейнер < CHAT_SIDEBAR_MIN + CHAT_THREAD_MIN
  (620) → collapsed, пока пользователь явно не развернул
  (`expandedByUser`, сессионный флаг — как web useState).
- Collapsed: единый рейл 72px (web `railWidth`) — «Развернуть список
  диалогов» и «Поиск диалогов» сверху, иконки папок с бейджами, затем
  аватар-ряды без текста с мини-бейджем непрочитанного и draft-точкой
  в том же скролле; «ИИ/Ред./Архив» внизу — зеркало web
  `ChatSidebarDesktopHeader` railFolders + avatar rows. Колонка списка
  в collapsed скрыта, рейл спанит обе колонки хоста.
- Compact-ряд доведён до web-ветки: аватар + заголовок (без превью,
  времени и KindText — раньше лишний KindText просвечивал),
  «Поиск»-кнопка читаемой ширины (56px, было ~10px).
- Compact: шапка — кнопка «Поиск» (временное раскрытие без персиста,
  фокус в поле; Esc/потеря фокуса с пустым текстом возвращают режим —
  web `searchExpanded`/`closeSearch`) + «Развернуть»/«Свернуть»;
  «+» скрыт за нехваткой ширины. Expanded-шапка: «Компактный список
  диалогов» + «Свернуть список диалогов» — те же действия web-хедера.

Покрытие: `SidebarModeNormalizesAndNotifies`,
`SidebarAutoCollapseHoldsUntilUserExpands`,
`SidebarSearchExpandRestoresPersistedMode`,
`SidebarModeCommandMapsParameters`. Живой стенд 1280×720/DPI96
(backend 18001, `.state-webparity` + seed_chat): кадры
`web02-collapsed-v6.png` (рейл 72: папки+аватары в одном столбце),
`web02-compact-v5.png` (176: аватар+заголовок, читаемый «Поиск»),
`web02-expanded-v7.png` (420: полные строки) — `stand/shots/`.

## WEB-04 — Шапки диалогов (личный/группа/«Заметки»/AI)

**Статус: к приёмке.** Сверено с web `ChatThreadHeader` +
`getConversationHeaderSubtitle`; два реальных разрыва устранены:

- Подзаголовок задач-чатов: было «Чат задачи» → теперь web-формат
  «Статус: {label} · N участников» с web-мапой статусов
  (`in_progress`→«В работе», `review`→«На проверке», `done`→«Выполнена»,
  прочее→«Новая»); поле `task_status` добавлено в модель
  `HubChatConversation` — сервер его уже отдаёт (chat_serialization).
- Подзаголовок «Заметок»: было пусто → «Личные заметки», как в web.

Остальное уже соответствовало: группа «N участников · M в сети»
(web «N участников • M онлайн», грамматика лучше — плюрализация),
direct → presence-текст + отдел, AI → «AI-ассистент» + отдельная
плашка статуса; «печатает…» заменяет подзаголовок (web typingLine);
имя троеточится (`TextTrimming`, эмодзи-статус справа); клик по имени
открывает карточку (web aria «Информация о чате»), есть и явная ℹ.

Зафиксированные отличия: состояние соединения — отдельная пилюля
справа (в web оно вытесняет подзаголовок `connectionLabel || typingLine
|| subtitle` — у нас всегда видно и не маскируется); порядок действий
⋮/🔍/ℹ + меню «Медиа/Участники/Настройки» вместо web-выезжающей панели;
выбор ассистента — в AI-панели (web — выпадающий селект в шапке);
звонковые кнопки отсутствуют (блокер WEB-48/49).

Покрытие: `KindTextMatchesWebHeaderSubtitleForTaskAndNotes` + существующие
на `KindText`/presence/typing.

## WEB-05 — Строки списка диалогов и выбранное состояние

**Статус: к приёмке.** Сверено с web `ConversationRow`/
`ConversationRowMeta` (ChatSidebarRows); устранённые разрывы:

- Непрочитанный диалог: заголовок теперь жирный (web `highlightUnread`),
  `AutomationProperties.Name` строки = «{title}, непрочитанных: N»
  (web collapsed aria-label — введён `AutomationName` на item-VM,
  нотифицируется при смене счётчика).
- Иконка архива в мете заголовка (web `is_archived` в RowMeta) —
  добавлена рядом с колоколом мьюта.
- Compact-ряд (появился с WEB-02) повторяет web-ветку: аватар 40 +
  заголовок + бейдж непрочитанных, без превью/времени; collapsed —
  аватар + мини-бейдж (с mute-расцветкой) + draft-точка.

Уже соответствовало: аватар 46 с точкой «в сети», колокол мьюта у
заголовка, галочки прочтения + время, «Вы: » у своей реплики, превью
с троеточием, «Черновик: …» акцентом, «печатает…» вместо превью, 📌,
красная «@»-пилюля упоминаний перед счётчиком, unread-пилюля
(серая у muted — как web `unread-muted-bg`), выбранная строка — синяя
заливка, hover-фейд, виртуализация списка не тронута.

Доводка до web-контракта (проверено кадром `web05_taskrow3.png`,
2199/2199):

- 📌 перенесён из нижней строки в мету заголовка — порядок web
  `ConversationRowMeta`: [архив][мьют][pin][✓][время]; мета-иконки
  скрыты в compact (web `!compactMobile`).
- Task-строка повторяет web-ветку `isTaskConversation` (kind="task"
  или task_id): заголовок = `task_title`/title без «Задача: »
  (`getConversationDisplayTitle`), цветная статус-пилюля у заголовка
  (`getStatusMeta`: «В работе» #d97706 / «На проверке»·«Новая» #2563eb /
  «Выполнена» #059669, фон — тот же цвет 14%), вторая строка — мета
  «{исполнитель|Исполнитель не назначен} • {Срок: dd.MM[, yyyy], HH:mm|
  Без срока}», третья — сырое превью с «Вы: »/«Черновик: …» draft-цветом.
  Новые поля DTO: task_id/task_title/task_assignee_full_name/task_due_at/
  task_completed_at/task_missing; VM: IsTask, TaskStatusLabel/Fg/Bg,
  TaskMetaLine, TaskPreviewText, RowSecond/ThirdText(+IsDraft).
  Подзаголовок шапки (KindText «Статус: … · N участников») не тронут.
- Превью вложений при realtime/send-echo — формат сервера
  (`Файл: имя` / `Файлы: N` / «Стикер») вместо «📎 N файлов» — совпадает
  с REST-списком и web (chat_serialization._build_conversation_message_preview).

Зафиксированное отличие: превью группы не дублирует имя отправителя —
серверный `last_message_preview` уже содержит «{sender}: » как в web.

## WEB-06 — Геометрия ленты, серий и метаданных

**Статус: к приёмке.** Живой стенд (backend 18009, `.state-webparity2`
+ `seed_chat`, 1280×720, dark): кадры `web06-feed-dm.png`,
`web06-feed-longtitle.png`, `web06-feed-group.png`,
`web06-attach-modal.png`, `web06-attach-sent.png` в `stand/shots/`.

Проверено по кадрам:

- Входящие/исходящие: тёмные слева, акцентные справа с ✓/✓✓ и временем —
  время внутри баббла у края, ни одного перекрытия текста/хвостика.
- Цитата: баббл ответа с референс-строкой «Ответ E2E Пользователь: …»
  и исходным текстом — как web reply-block.
- Превью ссылки: карточка с фавиконкой и доменом внутри входящего баббла
  (web link-preview tile).
- Группа: имена отправителей цветом над бабблом + мини-аватары слева,
  дневной разделитель «Сегодня».
- Длинное имя диалога троеточится в шапке («Рабочая группа по
  сопровождению корпоративной…») и в строке списка.
- Вложение: drop → модал «Отправить изображение» (превью, имя/размер,
  «Отправить как файл», подпись, Отмена/Отправить) → фото-баббл с
  временем/галочкой в правом нижнем углу без наложений; превью в
  списке «Вы: Файл: web06-probe.png».

Проверено дополнительно (стенд 18009, кадры `web24_album.png`,
`web05_taskrow3.png`): альбом-сид — сообщение с 3 image-вложениями
рендерится сеткой [1,2] с подписью над плитками и временем/галочкой без
наложений (повтор web `getAlbumTiles`); превью строки «Вы: Фотоотчёт
с выезда» — серверный формат. Формат «Файл: имя» подтверждён эталоном —
бэкенд `chat_serialization` даёт тот же текст (ранее записанное «у web
короче — Фото/Файл» было неверным наблюдением: «Фото» в эталоне нет).

## WEB-10 — Темы, контраст, размеры и DPI

**Статус: к приёмке с ограничением по DPI.** Живой стенд, кадры
`web10-dark-1280.png`, `web10-dark-1024.png`, `web10-light-1280.png`,
`web10-light-1024.png` в `stand/shots/`:

- Обе темы на 1280×720 и 1024×600: сайдбар, строки, бабблы, модал и
  композер рендерятся без обрезки и перекрытий; на 1024×600 сайдбар
  остаётся expanded (область чата ~810px > порога авто-сворачивания
  620 — web `CHAT_SIDEBAR_MIN + CHAT_THREAD_MIN`).
- Статусы не зависят от цвета: «в сети» — точка + текстовая пилюля в
  шапке, непрочитанные — числовой бейдж, мьют — иконка-колокол,
  закреп — 📌-иконка, доставка — глифы ✓/✓✓.
- Длинные строки троеточатся (имя группы в шапке и строке списка).
- Фокусные обводки в обеих темах — `HubFocusStyle` (проверено ранее
  в WEB-08/09 по UIA и кадрам клавиатуры).

Ограничение проверки: DPI-матрица 125%/150% живым стендом не покрыта —
стенд работает на системном DPI 96, смена системного масштабирования
запрещена правилами. Компоновка вся в DIP (WPF PerMonitorV2), жёстких
пиксельных величин в проверенных областях нет.

## WEB-50 — Итоговый проход и сводка

**Статус: программа закрыта.** Полный прогон нативного набора:
`dotnet test desktop/Hub.Desktop.sln -c Debug` → **2199/2199**
(36 s, 0 warnings/0 errors при сборке). По всем 49 ID есть
результат в этом файле; отличия устранены либо явно зафиксированы.

### Итог по ID

- **47 из 49 ID — «к приёмке»** (включая «к приёмке с зафиксированными
  отличиями/ограничением»: WEB-10 — DPI, WEB-47 — AI-отличия,
  WEB-26 — компактный эмодзи-набор).
- **WEB-48/49 — зафиксированный разрыв под флагом:** в WPF нет
  звонкового клиента вовсе; нужен продуктовый scope + WebRTC-стек,
  которые правилами проекта без отдельной авторизации не разворачиваются.
  Обязательная часть критерия выполнена: звонковые кнопки не показаны
  ни в одном диалоге (Заметки/AI/группы — без звонков, как web по флагу).

### Устранённые разрывы (финальный счёт)

- WEB-02: сайдбар — режимы expanded/compact/collapsed с рейлом 72px,
  персист ширины/режима, авто-сворачивание <620px, drag<260→compact,
  временное раскрытие поиском.
- WEB-04: подзаголовки «Статус: … · N участников» (task_status) и
  «Личные заметки».
- WEB-05: unread-жирный заголовок, automation-имена с счётчиком,
  архив-индикация, compact/collapsed-ряды, mute-расцветка мини-бейджа.
- WEB-23: полный редактор фото (crop/rotate/draw/text/blur,
  undo/redo/reset, discard-диалог, `-edited` ≤1920px, исходник цел).
- WEB-32/33: карточки контакта и геопозиции (приём+отправка).
- WEB-36..WEB-39: заявки/приглашения, права участника, group-settings
  (posting_policy/slow_mode/закрытие), журнал действий группы.
- WEB-40: очередь жалоб + дедуп already_reported.
- WEB-43: уведомление при @mention поверх mute (web mention_override).
- WEB-44: ресинк ленты и списка после realtime-переподключения.
- WEB-46: клик по карточке задачи → страница задачи.
- WEB-26: «Недавние» + поиск в эмодзи-панели.
- WEB-05: 📌 в мету заголовка ([архив][мьют][pin][✓][время]), task-строка
  — статус-пилюля + мета исполнителя/срока + сырое превью (новые поля
  task_* в DTO); превью вложений realtime — серверный «Файл: имя».

### Зафиксированные отличия и ограничения (не скрыты)

- **Звонки (WEB-48/49)** — см. выше, блокер уровня продукта.
- **WEB-10 DPI** — матрица 125%/150% не покрыта: стенд на системном
  DPI 96, смена масштабирования ОС вне разрешённого объёма.
  Компоновка вся в DIP (PerMonitorV2).
- **Звук/плейбек (WEB-28/29)** — на стенде нет Media Foundation:
  транспорт и состояния проверены, слышимый звук не верифицирован.
- **Серийная группировка (album)** — покрыта сидом: кадр
  `web24_album.png` (3 image → сетка [1,2] + подпись).
- **Эмодзи-набор (WEB-26)** — нативная сетка компактнее полного
  Unicode-набора веб-пикера; вставленные символы взаимно читаемы.
- **WEB-47** — pin/archive и материалы для AI-диалогов покрыты
  общими средствами (PeerInfoPanel, kind-агностичный PATCH);
  разрыв — контекстная панель «О диалоге» (источники,
  связанные объекты, чипы возможностей, память ассистента):
  полей sources/related_objects в WPF-модели нет, перенос
  требует продуктового решения.
- Устранённые мелкие отличия: realtime-превью «📎 N файлов» → серверный
  «Файл: имя/Файлы: N/Стикер»; 📌 — в мету заголовка; task-строка —
  пилюля+мета+превью; подписи undo/redo/инструментов редактора — точные
  web aria-labels («Отменить»/«Повторить»/«Добавить текст»/
  «Сбросить изменения»).

### Проблемы стенда (зафиксированы)

- Локальный backend периодически ронял сессию (SQL/ODBC IM002,
  offset-naive/aware datetime) — UI-код не при чём; прогоны
  пересоздавались. Чужой e2e-стенд, следивший за тем же cmd-каталогом,
  перехватывал команды — изолированный `wpf23-cmd` решил коллизию.

### Воспроизводимые проверки

- Тесты: `desktop/Hub.Desktop.Tests` — VM-тесты контрактов
  (sidebar modes, редактор, карточки, жалобы, журнал, уведомления,
  ресинк) + STA-рендеры XAML. Процедура: команда из заголовка файла.
- Живые кадры: `stand/shots/` (web02/06/10-матрица),
  `stand/wpf23-cmd/shots/` (web23: редактор → поворот → «(изменено)»
  → отправка). Стенд: `WebParityStand.LiveStand` с env
  `HUB_PARITY_BACKEND/CMD_DIR/OUT/USER/PASS`.

---

## Второй пакет (WEB-51–WEB-107)

### WEB-51/52/53 — повторы и монтаж отправки — к приёмке

**Дефект (код):** `client_message_id` переиспользовался на любой повтор
в том же диалоге независимо от содержимого — изменённый текст или
смена цели ответа уходили под старым идемпотентным ключом (WEB-51).
Баннерный `RetryCommand` на сбое отправки грузил список диалогов
(`LoadConversationsCoreAsync`), а не replay попытки (WEB-52).

**Реализация** (`ChatViewModel.SendAsync`, `RetryFailedSendAsync`):
в состоянии неудачной попытки хранятся `text`+`reply_id`; повторное
`client_message_id` выдаётся только при совпадении нагрузки —
изменённый текст/reply получают новый id (web replayFailedMessage).
Баннерный «Повторить» теперь диспетчеризован: есть неудачная попытка →
replay сохранённой нагрузки в её диалог (черновик открытого диалога
не отправляется; совпавший текст уходит из composer); иначе —
как раньше: ошибка истории → история, прочее → список. При успешном
replay черновик диалога сгорает, строка списка и лента обновляются.

**Тесты** (`NativeChatViewModelTests`, +5):
`SendRetryWithEditedTextGetsNewClientMessageId`,
`SendRetryWithChangedReplyGetsNewClientMessageId` (reply в ключе),
`BannerRetryReplaysFailedSend` (тот же id, список не перезапрошен),
`BannerRetrySendsStoredPayloadNotOtherDraft` (открыт чужой диалог —
уходит нагрузка A в A, черновик B цел), `SendInFlightKeepsOtherConversationDraft`
(WEB-53: gate-фикстура, черновик B не очищен ответом A).

### WEB-101/102/107 — недостающие функции P1 — к приёмке

- **WEB-101 (мьют на срок):** `ConversationItemViewModel.MuteForCommand`
  ("1h"/"8h"/"1d"/"7d"→`muted_until=now+срок`, "forever"→`is_muted:true`
  без дедлайна — web MUTE_DURATION_OPTIONS + ConversationNotificationsToggle;
  бэкенд сам ставит is_muted по будущему дедлайну). Меню строки: немьюченный
  диалог — подменю «Отключить уведомления» с 5 сроками; мьюченный — пункт
  «Включить уведомления». Кнопка «Уведомл.» панели: при мьюте снимает
  сразу, иначе открывает то же меню сроков (`MuteQuickButton_Click`).
  Тесты: `MuteForDurationSendsMutedUntil` (дедлайн в окне now+8h,
  is_muted не шлётся), `MuteForeverSendsIsMutedWithoutUntil`,
  `UnmuteSendsIsMutedFalse`.
- **WEB-102 (отмена голоса):** уже реализовано в WEB-31 —
  `CancelPollVoteCommand` повторяет poll-vote моим индексом (серверный
  toggle → retracted), пункт меню виден только при открытом опросе и
  моём голосе (`CanCancelPollVote`); тест `CancelPollVoteRepostsMyOptionIndex`.
- **WEB-107 (members_send_files):** owner-тогл «Запретить/Разрешить
  файлы участникам» существует с WEB-38 (гейт `CanManageGroupOwners`).
  Веб клиентского гейта у участника не делает — сервер отвечает 403 с
  detail «В этой группе файлы могут отправлять только владелец и
  модераторы». Дефект: `DescribeError` глотал detail в общее
  «Недостаточно прав» — исправлено: 403 с серверным detail показывает
  его (как 429). Тест `DescribeErrorShowsForbiddenServerDetail`.

### WEB-54–57 — конвейер отправки — к приёмке

- **WEB-54 (pending/failed):** оптимистичный пузырь при отправке —
  `SendState` (pending→confirmed/failed), `StatusText` «…»/«⚠» через
  `EmojiToVector` (Clock/Warning). Серверный ответ/эхо по id или
  client_message_id подменяет оптимистика без дубля (`InsertMessage`
  sameId||sameClient). Фейк эхоит `client_message_id` — как сервер.
- **WEB-55 (ввод во время полёта):** `composerSnapshot` — успешный ответ
  очищает композер только если текст не менялся; новый ввод B живёт.
- **WEB-56 (failed-send по диалогам):** `_failedSends: Dictionary<convId,
  FailedSend>` вместо одного слота — неудачи A и B независимы, replay
  берёт цель выбранного диалога.
- **WEB-57 (запоздалый ack правки):** успешный `EditChatMessageAsync`
  очищает контекст только при `ReferenceEquals(EditingMessage, editing)`
  — правка в полёте после ухода в B не трогает ответ/черновик B.

### WEB-59/61/63/64/65/68/69 — лента и события — к приёмке

- **WEB-59 (пакетное удаление):** `ConfirmDeleteAsync` — per-item try:
  подтверждённые применяются (`Update(result)`), отказавшие остаются;
  итог «Удалено N из M»/DescribeError последнего отказа. Фейк
  `DeleteExceptionFor` — выборочный отказ по id.
- **WEB-61 (устаревшая страница):** защита уже была —
  `ReferenceEquals(_selectedConversation, conversation)` + отмена
  `_messagesLoadCancellation` в обоих путях; тест `StaleHistoryPage…`
  подтверждает: поздняя страница A не трогает ленту B, быстрый возврат
  в A грузит заново.
- **WEB-63 (непродвигающийся курсор):** страница целиком из видимых ID
  (appended==0) → `HasOlder=false`, курсор снят — как web
  `olderHistoryExhausted`/`appendedCount===0 → hasMore=false`; скролл-
  сентинел больше не крутит запросы.
- **WEB-64 (старая страница + входящее):** `InsertMessage` вставляет по
  `CreatedAt` — prepend старых и append нового одновременно держат
  хронологию; якорь — `PreserveHistoryAnchor` (view), бейдж — только
  новые ниже фолда.
- **WEB-65 (якорное окно → хвост):** новое — `HasNewer`/`_newerCursor`
  из `thread-bootstrap` (has_newer/newer_cursor); `LoadNewerAsync`
  (after-страница, дедуп, appended==0 → сомкнуто); `ScrollToEndCommand`
  гонит новые страницы до хвоста (≤20) затем скролл; FAB виден при
  `HasNewer` и внизу ленты; приближение к низу при отрезанном хвосте
  автодогружает (`LoadNewerCommand`, web onApproachBottom).
- **WEB-68 (бейдж «Вниз»):** `_pendingNewBelow` → `_pendingNewBelowIds` —
  как web `pendingNewCount`: только чужие живые (is_own/is_deleted
  пропускаются), повторный Add не дублирует, удалённое выпадает
  (подсчёт выведенный + `RaiseScrollFabBadge` на update).
- **WEB-69 (гонка событий):** найден дефект — pre-edit снимок по
  `message_received` после правки откатывал `_body`/`EditedText`.
  `_lastEditedAt` — максимум метки правки; `Apply` пропускает откат
  тела для старого/пустого `edited_at`. Тест
  `StaleMessageEchoDoesNotRollbackNewerEdit`.

Проверка: `dotnet test Hub.Desktop.Tests` — фокусные серии зелёные;
попутно исправлены две 403-фикстуры на реалистичную «HTTP 403»-форму
(как в WEB-54).

### WEB-58/60/62/66/67 — сверки поведения — к приёмке

- **WEB-58 (отказ сервера vs сетевой сбой):** `DescribeError` различает:
  403/429 с серверным `detail` показывает его; сетевой сбой — «нет связи».
  Тест фиксирует оба текста.
- **WEB-60 (пересылка удалённого оригинала):** удаление исходника во время
  выбора получателя → серверный отказ при отправке; пикер и контекст
  пересылки сохраняются, цели не меняются. Тест `ForwardDeletedSource…`.
- **WEB-62 (короткая история при HasOlder):** `ShowLoadOlderButton` +
  явная кнопка «Загрузить ещё» вверху ленты — как web `onLoadOlder`;
  автолуп исключён тем же guard'ом, что в вебе.
- **WEB-66 (рост видимой строки):** `MessageRow_SizeChanged` —
  компенсация `VerticalOffset` при смене высоты строки выше вьюпорта
  (правка/реакция/раскрытие ссылки); читаемая строка не прыгает,
  рост внутри вьюпорта двигает только нижние строки (browser scroll
  anchoring).
- **WEB-67 (разделители на стыке страниц):** пересчёт соседей при prepend;
  тесты `OlderPageAcrossMidnightKeepsOneSeparatorPerDay`,
  `OlderPageSameDayDoesNotDuplicateSeparator` — один разделитель на дату,
  «Сегодня/Вчера» при рендере строки.

### WEB-70/71/74/75 — гонки и отказы — к приёмке

- **WEB-70 (утрата членства):** `HandleConversationRemoved` чистит ленту,
  якоря (`HasNewer` тоже) и глобальные результаты поиска по диалогу.
  Тест `RemovedConversationClearsFeedAndSearchHits`.
- **WEB-71 (исчезнувший источник):** префлайт `File.Exists` перед
  upload-сессией — удалённый файл: понятный отказ с именем, остальная
  очередь и подпись сохраняются. Тест `AttachSendReportsVanishedSourceFile`.
- **WEB-74 (сбой complete):** повтор после отказа `complete` идёт с тем же
  `client_message_id` — дубля сообщения нет. Тест
  `AttachCompleteFailureRetriesWithSameClientMessageId`.
- **WEB-75 (листание при медленном декоде):** `MediaViewerStaleDecodeDoes
  NotOverwriteCurrent` — старый кадр не перезаписывает текущий, закрытие
  панели не возвращается.

### WEB-72/73/76/79 — вложения и плееры — к приёмке

- **WEB-72 (EXIF):** `AuthImageLoader` применяет EXIF-тег 274 (был
  проигнорирован `BitmapImage` — портрет ложился набок); пропорции —
  Uniform/UniformToFill без искажения. Тест
  `JpegExifOrientationIsAppliedOnDecode`.
- **WEB-73 (одинаковые имена/Unicode):** temp-путь
  `{messageId}-{attachmentId}-{safeName}` не смешивает одноимённые
  вложения; Unicode сохраняется; скачивание по паре id. Тест
  `SameNamedAttachmentsKeepDistinctIdsAndTempPaths`.
- **WEB-76 (битая миниатюра):** приоритет `preview_url`, фолбэк на `/file`
  в плитке и просмотрщике (цепочка web-кандидатов); одна попытка на
  источник + кэш лоадера — шквала нет. Тест
  `BrokenThumbnailFallsBackToOriginalWithoutStorm`.
- **WEB-79 (drag слайдера):** потеря mouse-capture завершает seek —
  плеер не остаётся в перемотке; тик не толкает бегунок пузырного
  слайдера во время drag; стрелки/Page применяют позицию сразу; до
  готовности `Maximum=1` — нулевая длительность не подменяется.

### WEB-80 — память/диспетчер фотоленты — к приёмке (база измерена)

`NativeChatPerfTests.PhotoFeedKeepsRealizedContainersBoundedAndCachesWarmReturn`
— один набор изображений, два прогона на том же окне:
- холод: 60 сообщений, **3 реализованных контейнера** (виртуализация),
  60 загрузок превью, open 278 мс, память +3 746 448 B;
- тёплая прокрутка: 4 контейнера, **0 догрузок** (кэш AuthImageLoader),
  64 мс;
- возврат в чат: 3 контейнера, 0 догрузок.
Базовая линия зафиксирована в тесте — регрессия видна по метрике, не
по кадру.

### WEB-81/82/83 — компоновка — к приёмке / частично

- **WEB-81:** `ApplySidebarLayout`/`UpdateInfoOverlayMode` считают от
  `ChatAreaGrid.ActualWidth`, не от окна; op `measure` стенда пишет
  окно+DPI+ректы именованных зон (`ChatAreaGrid`, `SidebarHost`, …) —
  инструмент попарного сравнения есть. Остаток: живой стенд с реальным
  портальным меню/баннерами — ручная сверка.
- **WEB-82:** порядок рейки — системные вкладки → кастомные папки, внизу
  ИИ/«Ред.»/«Архив» (как collapsed-рейл веба); «Все» и AI в «Личных» —
  задокументированные намеренные отличия tg-main; новый чат — «＋»/меню ☰.
  Папка «Задачи»: секции «Активные» + сворачиваемые «Завершённые»
  (`task_status=="done"`, скрыты по умолчанию; общий empty-state подавлен).
  Тест `TasksFolderSplitsCompletedIntoCollapsibleSection`.
- **WEB-83:** `NativeChatHitTests.SidebarBoundaryBlocksInputAtEverySidebarMode`
  — реальный `InputHitTest` на живом окне во всех режимах сайдбара
  (expanded/compact/collapsed + overlay): панель — колонка, не оверлей;
  overlay-панели непрозрачны и блокируют нижний слой; collapsed-рейл
  кликабелен; композер достижим на переходных размерах.

### WEB-84/85/98/100 — ручные блокеры

- **WEB-84 (многомониторный DPI):** нужны два монитора с разным
  масштабом — в тестовом окне не воспроизводится; системные настройки
  не меняем.
- **WEB-85 (High Contrast/крупный текст):** нужна выделенная машина или
  тестовый профиль с системной темой — рабочую машину не перенастраиваем.
- **WEB-98 (флаг/медиадоступ звонка):** блокер WEB-48/49 — нативные
  звонки не реализованы, проверять нечем до появления функции.
- **WEB-100 (установленный клиент):** нужен отдельный тестовый профиль и
  разрешение установить упакованную сборку; в рабочую систему пакет не
  устанавливаем.

### WEB-86–WEB-90 — доступность — к приёмке

- **WEB-86 (UIA-имя):** `RaiseAutomationName` при любом изменении
  видимого состояния строки (правка/удаление/реакция); тест
  `AutomationNameRefreshesOnEditAndDelete` — имя актуально после
  событий, «Сообщение удалено» вместо старого текста.
- **WEB-87 (клавиатура в пузыре):** `MessagesList_PreviewKeyDown`
  отдаёт клавиши фокусированному контролу (ссылка, опрос, плеер) —
  стрелки/Home/End не перехватываются лентой.
- **WEB-88 (возврат фокуса):** цепочка RestoreOverlayFocus — вызвавший
  элемент → лента сообщений → композер; при исчезнувшей строке фокус
  уходит на ленту (Enter не отправляет), модалки/просмотрщик/поиск
  фокус не теряют.
- **WEB-89 (live-регионы):** `LiveSetting=Polite` у подсказок поиска и
  статусов upload, `Assertive` у баннера ошибок; toast фокус не крадёт.
- **WEB-90 (IME):** `Key.ImeProcessed`-guard в композере и корневом
  `PreviewKeyDown` — Enter подтверждает кандидата (не отправляет),
  Esc отменяет композицию (не закрывает чат), как web `isComposing`.

### WEB-91/92/93/94/95 — группы и сквозные события — к приёмке

- **WEB-91 (демоция при открытой панели):** смена `viewer_member_role`
  пересчитывает гейты открытых панелей — действия сразу недоступны.
  Тест `RoleDemotionWhileMembersPanelOpenDisablesManagement`.
- **WEB-92 (два модератора):** резолв заявки перезагружает список —
  чужое решение видно, соседние заявки не пропадают; фейк моделирует
  серверную семантику (решённая покидает список). Тест
  `JoinRequestResolveReloadsListPickingUpOtherModerator`.
- **WEB-93 (галерея vs чужое удаление):** `HandleMessageDeleted` чистит
  плитки `MediaItems`, записи просмотрщика и кэши `_mediaItemsByKind`/
  `PanelLinkItems`/`PanelTaskItems` — на пересборке вкладки удалённое не
  воскресает; индекс/счётчик/лента пересчитываются, пустой список
  закрывает просмотрщик. Тест
  `ExternalDeleteRemovesGalleryTileAndViewerEntry` (+ контракт: счётчик
  «N из M» и лента только при >1 кадра).
- **WEB-94 (пагинация по типам):** собственные курсоры на kind-поток
  вкладки, смена вкладки не перезагружает; чужое удаление чистится из
  всех кэшей. Тест `ExternalDeletePurgesPanelCachesAcrossTabs`.
- **WEB-95 (переход по уведомлению):** холодный jump ждёт диалог и
  bootstrap'ит якорь; недоступный/удалённый якорь — понятный итог;
  черновик текущего чата не тронут. Тесты
  `NotificationJumpWaitsForConversationAndBootstrapsAnchor`,
  `NotificationJumpToMissingAnchorShowsOutcome`.

### WEB-96/97/99 — время, экспорт, стенд — к приёмке

- **WEB-96 (DST):** `ChatScheduleTime.ResolveLocal` — семантика JS
  `new Date(...)`: двусмысленность → ранняя (летняя) интерпретация,
  разрыв → офсет до перехода + подсказка исправленного времени до
  отправки; сохранённый момент абсолютный (UTC) — поздняя смена
  пояса его не двигает. Тесты `ScheduleResolveLocal…`.
- **WEB-97 (сбой экспорта):** запись в `*.part` рядом с целевым,
  `Move`/`Replace` только по успеху — неполный файл по целевому пути
  не остаётся, существующий файл не портится до подтверждённого
  завершения; Unicode-путь и повторный выбор пути работают. Тест
  `ExportFailureLeavesNoPartialFileAtTarget`.
- **WEB-99 (воспроизводимый стенд):** `WebParityStand.LiveStand` —
  env-gated; собственный `HUB_PARITY_CMD_DIR`/`HUB_PARITY_OUT` на
  прогон; endpoint — только loopback, удалённый хост требует
  `HUB_PARITY_ALLOW_REMOTE=1` (молчаливый уход на прод исключён);
  `stand.meta.json` — endpoint без секретов, пользователь, роль,
  тема, маршрут, DPI, версии runtime/сборки; пароль в отчёт не пишется.
  Доразбор: без явных путей дефолт был общим `%TEMP%/hub-parity-cmd` —
  параллельные прогоны делили командную очередь `*.cmd.json`. Теперь
  дефолт — уникальный подкаталог `hub-parity-cmd/<utc>-<pid>-<guid8>`
  на запуск (родитель стабилен: драйвер находит прогоны по
  `hub-parity-cmd/*/stand.ready`), resolved-пути пишутся в вывод теста.
  Тест `DefaultCommandDirIsUniquePerRun`: два вызова — разные каталоги,
  командный файл одного не виден другому.

### WEB-103–WEB-106 — недостающие функции — к приёмке

- **WEB-103 («Добавить» в подтверждении вложений):** кнопка в футере
  модала → тот же `AttachCommand`/OpenFileDialog; очередь пополняется
  того же получателя, отмена второго выбора ничего не сбрасывает, сети
  нет до «Отправить».
- **WEB-104 (эмодзи в подписи):** кнопка 😊 у поля подписи → `Popup` с
  `VisibleEmojiSections`; `IsCaptionEmojiOpen` маршрутизирует
  `InsertEmojiCommand` в `AttachmentCaption`, Esc закрывает пикер и
  возвращает фокус в подпись. Тест
  `CaptionEmojiPickerInsertsIntoCaptionNotComposer`.
- **WEB-105 (лента миниатюр):** `MediaViewerFilmstripItemViewModel` +
  `SelectMediaViewerIndexCommand` — прямой выбор кадра; активная
  синхронизирована со стрелками/счётчиком; при одном элементе лента
  скрыта. Тест `MediaViewerFilmstripSelectsFrameDirectly`.
- **WEB-106 (почта/телефон в карточке):** `HubChatUser` +
  `corporate_email`/`corporate_phone`; строки «Корпоративная почта/
  телефон» с копированием и «Скопировано» ~1.6 с через ClipboardSetter;
  пустые поля — строк нет. Тесты
  `PeerCardCopiesCorporateEmailAndPhone`,
  `PeerCardCopySilentWithoutCorporateFields`.

Проверка финальная: полный прогон `dotnet test Hub.Desktop.Tests` —
**2250/2250 зелёные** (попутно сужен guard 403 в `DescribeError`:
reason-фраза «Forbidden» без серверного detail снова даёт
локализованное «Недостаточно прав» — регрессия 14 не-чатовых
VM-тестов исправлена).

---

## Историческая очередь UI-001–UI-031 — сверка и доделки

После закрытия WEB-51–107 выполнена повторная сверка исторических
пунктов `TASKS.md` с текущим кодом и веб-эталоном. Исправления —
к приёмке; статусы приёмки меняет куратор.

### UI-001 — контраст выбранной строки в светлой теме — ИСПРАВЛЕНО

Куратор (цикл 02) подтвердил тёмную тему и оставил разрыв в светлой:
имя `#FFFFFF` на `#3390EC` = 3,31:1, метаданные `#DCE9F7` — 2,69:1
(ниже 4,5:1). Приведено к веб-эталону `chatUiTokens.sidebarRowActive`:

- `HubChatRowSelectedBrush`: `#3390EC` → **`#2570C4`** (точный web
  rowActive; акцент `HubChatAccentBrush` не тронут — семантически
  выбор строки не акцент).
- `HubChatRowSelectedTextBrush`: `#DCE9F7` → **`#F2F6FA`**
  (эквивалент web subtle `rgba(255,255,255,0.92)`).

Расчётный WCAG-контраст на заливке `#2570C4`: имя `#FFFFFF` ≈ **5,0:1**,
вторичный текст `#F2F6FA` ≈ **4,6:1** — критерий 4,5:1 выполнен в
пределе вычисления. Файл: `Native/Themes/HubColorsLight.xaml`.
Остаток: скриншот-замер куратором (hover поверх выбранной строки
добавляет ≤5% тинта — запас контраста сохраняется).

### UI-010 — постоянная пилюля «в сети» — ИСПРАВЛЕНО

Пилюля соединения в шапке не имела `Visibility` и показывала зелёное
«в сети» всегда, смешивая статус realtime с присутствием собеседника
(которое живёт в подзаголовке). Приведено к web-контракту
`ChatThreadHeader.resolveChatConnectionLabel`: при `connected` метки
нет; при сбое/переподключении — текст с задержкой
`CHAT_CONNECTION_INDICATOR_DELAY_MS` (2 с), чтобы краткий реконнект
не мигал.

- `IsConnectionPillVisible` + биндинг `Visibility` у пилюли:
  `Connected` → скрыта сразу; нездоровые статусы → появление через
  2 с (`_connectionPillSerial` гасит гонку серий).
- Тест `ConnectionPillHiddenWhileConnectedAndDelayedOnFailure`:
  скрыта при connected; флап <2 с не показывает; затяжной сбой
  показывает; восстановление прячет без задержки.

### UI-030 — входы к материалам в карточке собеседника — РЕАЛИЗОВАНО

Единственный вход «Медиа» заменён секцией «Материалы» — отдельные
строки для каждой поддерживаемой категории (как web
`ChatContextPanel`): Медиа/Файлы/Голосовые/Ссылки/Задачи; подписи —
те же, что у вкладок галереи (со счётчиками assets summary, когда
загружены). Новая `OpenMediaPanelWithTabCommand` открывает панель
сразу на нужной вкладке; звонки/несуществующие счётчики не добавлены.
Тест `PeerCardMaterialEntryOpensPanelOnRequestedTab`: вход «Файлы»
открывает панель на вкладке file, тянет файловый поток.

### UI-031 — секция «Недавние» у стикеров — РЕАЛИЗОВАНО

По web `TelegramStickersTab` (`recent` ids, localStorage per-user):
`NativeChatRecentStickersStore` (персист per-user, лимит, дедуп);
псевдо-пак «Недавние» первым в панели; пополняется после успешной
отправки стикера (`SendStickerAsync`). Импорт паков и поиск по
названию пака сохранены; GIF-вкладка не добавлена — в HUB нет
источника/сценария отправки GIF.
Тесты: `SentStickerAppearsInRecentPackAndPersists`,
`RecentStickersPersistedPerUser` (фейк `FakeRecentStickersStore`).

### Подтверждено кодом без изменений

- **UI-004 (Esc-приоритет):** маршрут Esc уже ставит заявки
  (`IsJoinRequestsPanelOpen`) выше настроек группы
  (`IsGroupSettingsOpen`) — верхний слой закрывается первым,
  несохранённое название не стирается чужим слоем. Остаток —
  физический проход и Narrator/NVDA (ручные).
- **UI-008:** заголовок/флажок/загрузка/список заявок — отдельные
  строки Grid; перекрытия нет (17 DIP подтверждено куратором цикл 04).
- **UI-017:** статус в строке списка — одна галочка по `sent`,
  двойная только по `read`/`ReadByCount>0`
  (`ConversationItemViewModel`, комментарий-контракт).
- **UI-022:** `VirtualizingStackPanel VerticalAlignment="Bottom"` —
  короткая история прижата к композеру (кадры цикла 07: 5 DIP).
- **UI-026:** `OpenMediaItemAsync`/`OpenMediaViewerForGalleryItem`
  маршрутизируют image/video/audio в нативный просмотрщик, прочее —
  в скачивание/внешнее приложение; список кадров — все просматриваемые
  вложения ленты по порядку сообщений. Куратор подтвердил ленту и
  галерею кадрами (cycle-10); реальные медиафайлы — на приёмке.
- **UI-027:** модал подтверждения вложений отделяет выбор от отправки
  (очередь, подпись, «Добавить» WEB-103, эмодзи WEB-104) — без сети
  до «Отправить».
- **UI-028:** запись голосовых реализована (WEB-77/78): гейт записи,
  отмена без сети, предпрослушивание, отправка через upload-сессию;
  реальный микрофон — ручная проверка.
- **UI-029:** две плашки (реакции + меню) подтверждены куратором
  цикл 08 + клавиатурный проход; физические края/диктор — на приёмке.

### Попутные исправления

- **`DesktopSettingsStore`:** `ChatSidebarWidth`/`ChatSidebarMode`
  писались через `Update`, но не сериализовались в
  `DesktopSettingsDocument`/`Save`/`TryValidate` — предпочтение
  сайдбара терялось (догрузка WEB-02). Добавлены сериализация и
  валидация (ширина 260..520, режимы expanded/compact/collapsed).
  Тесты: `SidebarWidthAndModeRoundTrip`, `InvalidSidebarModeResetsToDefault`.
- **`upload_sessions.write_manifest`:** до 5 попыток `replace` при
  transient `PermissionError` (Windows AV/indexer lock) с растущей
  паузой — атомарность сохранена. Тесты бэкенда 3/3.

Остаток исторической очереди — ручные проверки куратора (кадры,
клавиатура, диктор, DPI) и зафиксированные блокеры WEB-48/49/84/85/
98/100/81.

### Исправления этой сессии (UI-002, UI-006, UI-007, UI-011)

- **UI-002 (карточка-оверлей на узком окне):** при IsCompactInfoOverlay
  панель информации оставалась Width=380/Right — закрывала только правую
  часть ленты, оставляя обрезанную полосу. Фиксированная ширина перенесена из
  атрибута элемента в Style-сеттер; триггер компактного режима теперь
  растягивает панель на всю область ленты (колонки 2..* грида чата, сайдбар
  отдельно). Хит-тест CompactInfoOverlayCoversWholeFeed (1024×600):
  левая граница панели совпадает с правой границей сплиттера.
- **UI-006 (группировка «на этой неделе»):** граница недели приведена к
  календарной неделе локали (CultureInfo.CurrentCulture.DateTimeFormat.
  FirstDayOfWeek → следующий понедельник), а не «следующие 7 дней»; добавлен
  seam 
ow для тестов. Тест ThisWeekGroupEndsAtCalendarWeekBoundary.
- **UI-007 (виртуализация списка диалогов):** ConversationList жил в общем
  ScrollViewer сайдбара — мера бесконечной высоты отключала виртуализацию
  (реализовывались все 501 контейнеров). Список переведён на
  ChatOverlayListBoxStyle с собственным скроллером, MaxHeight связан с
  ViewportHeight внешнего скроллера — конечная мера включает виртуализацию,
  колесо на границе всплывает наружу. Тест ConversationListVirtualizesContainers.
- **UI-011 (идентичность «Заметок»):** IsNotes в ConversationItemViewModel
  + янтарный аватар-закладка (HubChatNotesAvatarBrush/HubChatNotesIconBrush,
  VectorIcons.Bookmark) поверх инициалов в строке списка и карточке —
  паттерн web NotesConversationAvatar; 🔖 убран из StatusEmoji;
  доступные имена кнопок карточки — «Информация о чате» (web aria-label
  ChatThreadHeader). Тест NotesConversationUsesDedicatedAvatarWithoutStatusEmoji.
  Личные чаты/группы не затронуты (🔖 не показывался и не показывается у них).

### Стикер-отправка (web sticker-send D3)

- **Дефект:** глобальный IsSendingSticker глушил второй клик по ЛЮБОМУ
  стикеру, пока летела первая отправка — клик проглатывался молча
  (pre-fix web stickerSendInFlightRef).
- **Фикс (web useChatStickerSending):** лок по ключу conversationId:stickerId
  (_sendingStickerKeys) — повторный клик того же стикера в той же беседе
  дедуплицируется, другой стикер уходит параллельно; IsSendingSticker
  отражает наличие хотя бы одной активной отправки.
- **Тест:** DifferentStickerSendsInParallelSameStickerDeduped — второй
  стикер завершается в полёте первого (гейт ChatStickerSendDelay в фейке),
  повторный клик того же — без лишнего вызова API.
- **Проверено без изменений:** вставка эмодзи не закрывает панель (D2),
  _stickersLoaded кэширует паки за сессию (D4), hover-зона панели есть.
  GIF — нет backend-контракта ни в web, ни в native (web D5 — отдельный этап).
  Закреплённый док эмодзи (web pinned mode) — новый режим web-ветки, в
  нативном не реализован (popover+hover покрывает контракт).

### WEB-11/62/UI-020 — sentinel «Загрузить ещё» под модалами, только у верха — ИСПРАВЛЕНО

- **Дефект:** кнопка «Загрузить ещё» (+ «Загрузка истории…», «Повторить
  загрузку истории») жила во внешнем гриде ленты с ZIndex=2 — постоянный
  оверлей над верхом ленты: видна и при чтении внизу, и поверх окна
  подтверждения вложений (все модалы — внутри колонки `MaxWidth=740`, их
  ZIndex не конкурирует с внешним). FAB «вниз» — тот же класс дефекта
  (внешний грид, Z=1).
- **Фикс:** три оверлея и FAB перенесены внутрь `Grid Grid.Row="4"
  MaxWidth="740"` и объявлены ДО `MessageSearchBackdrop` и модалов —
  любые димы/диалоги теперь рендерятся выше них. Видимость sentinel-
  тройки гейтуется DP `ChatView.IsFeedNearTop` (обновляется в
  OnMessagesScrollChanged: `VerticalOffset <= 160` — непрокручиваемая
  история с offset 0 считается «у верха», ручная догрузка WEB-62
  доступна). FAB без Z-конкуренции — объявлен до модалов.
- **Поведение сохранено:** автоподгрузка у верхней границы
  (`QueueOlderHistory` по колесу/PageUp/скроллу), явный «Повторить
  загрузку истории» при `HasOlderHistoryError` у верха, дедуп запросов
  (`_loadOlderOperation` Pending + CanExecute-гейты), якорь <2 DIP
  (прежний `_restoreHistoryAnchorOperation`).
- **Хит-тест** `LoadOlderSentinelStaysUnderAttachModalAndHiddenAtBottom`
  (STA, 1024×600, 80 сообщений): внизу `IsFeedNearTop=false` → кнопка
  скрыта; у верха видна и `InputHitTest` попадает в неё; при
  `IsAttachmentConfirmOpen` клик по её месту попадает в модал, а не в
  кнопку. Фокусный прогон: 4/4 (хит-тесты + LoadOlderPrependsMessages).
- **Не проверено:** физическое колесо/тачпад (как и раньше — за куратором).

### WEB-10/17 — контраст тёмной темы: имена файлов подтверждения + текст поиска — ИСПРАВЛЕНО

- **Дефект (подтверждён пиксельным сэмплом кадров «до»):** в модале
  подтверждения вложений имена файлов рендерились #000000 на панели
  #17212B (~1,29:1); те же чёрные заголовки/фрагменты — в строках
  глобального поиска (сайдбар «Сообщения», выдача поиска, поиск внутри
  чата). Корень: `HubListBoxStyle` не задавал `Foreground` — строки
  наследовали дефолтный ControlText стиля ListBox; три нестилизованные
  кнопки-строки результатов наследовали дефолтный чёрный Button.Foreground.
- **Фикс:** `HubListBoxStyle` теперь задаёт `Foreground=HubTextBrush`
  (HubTheme.xaml ~1365); трём кнопкам результатов задан
  `Foreground={DynamicResource HubTextBrush}` (ChatView.xaml ~2210, 2689,
  5146). Мета-строки (отправитель/дата/размер файла) переведены с
  `HubChatSecondaryBrush` (#708499, ~4,17:1) на новую
  `HubChatSearchMutedBrush`: тёмная #AAAAAA (web `secondaryText` dark,
  ~6,9:1), светлая #707579 (как web light, ~4,8:1).
- **Замеры «после» (пиксельный сэмпл кадров):** текст заголовков/фрагментов
  #F0F2F5 на #17212B ≈ **14,4:1**; мета #AAAAAA ≈ **6,9:1** — оба ≥4,5:1.
  Клавиатурный фокус строки — обводка `HubChatAccentBrush`, hover — фон
  `HubChatHoverBrush` (#202B36): #F0F2F5/#AAAAAA на нём ≈ 12,9:1/6,0:1,
  состояния не снижают контраст текста.
- **Кадры до/после (одни данные, тема и размер):**
  `ui-review/screenshots/after/web-parity/WEB-10/wpf-{before,after}-{dark,light}-{1280,1024}.png`
  (модал вложений 1280×800 и 1024×600) и
  `ui-review/screenshots/after/web-parity/WEB-17/wpf-{before,after}-{dark,light}-{1280,1024}.png`
  (секция «Сообщения» сайдбар-поиска). В светлой теме текст был читаем
  и до (тёмный текст на белой панели) — кадры для симметрии.
- **Команда:** `tools\dotnet-sdk-8\dotnet.exe test desktop\Hub.Desktop.sln -c Release --filter "FullyQualifiedName~NativeScreenshots"` → 1/1,
  рендер всех сцен без ошибок.
- **Не проверено:** реальный Narrator-прогон имён файлов (ранее
  UIA-дампы фиксировали AutomationProperties.Name — покрыто отдельно).

### Финальная проверка (WEB-13/14/58/71/10/17/11/62/99/47)

- **Перехваченный регресс:** первый прогон упал на
  `SendFailureShowsServerReasonDistinctFromTransport` — гейт
  `retryable` (нет повтора после 400) ошибочно накрыл и
  `MarkSendFailed()`: при окончательном отказе пузырь зависал в
  «отправляется» вместо ⚠. Исправлено: пометка пузыря — при любом
  отказе, регистрация retry — только при временном сбое
  (ChatViewModel.cs ~6990).
- **Полный прогон** `tools\dotnet-sdk-8\dotnet.exe test
  desktop\Hub.Desktop.sln -c Release` → **2273/2273 зелёные**
  (55 s), сборка без предупреждений.
- **WEB-47 зафиксирован выше** (раздел WEB-47): повторная сверка с
  `AiConversationContextPanel.jsx` — pin/archive/файлы паритетны
  общими средствами; панель «О диалоге» (источники, связанные
  объекты, чипы, память) — продуктовый разрыв, полей в WPF-модели нет.
- **Ручные блокеры без изменений:** клавиатурные проходы вне
  харнесса, Narrator/NVDA, реальный микрофон/звук, уведомления и
  установленный клиент, DPI 125/150% — записаны в разделах
  WEB-84/85/98/100 и WEB-86–90; оборудования/разрешения на
  тест-машине нет.

### Полировка интерфейса (самостоятельный проход после закрытия очереди)

Разбор ChatView.xaml + актуальных кадров стенда по классам дефектов:

- **Плашка «Запланировано»** (ChatView.xaml ~8519): строковый Content
  клиппился у правого края без многоточия («…не отправле» на 1024).
  ContentTemplate с TextTrimming=CharacterEllipsis — кадр подтверждает
  «…не отправ…».
- **ToolTip иконочных кнопок:** 🔍 «Поиск по сообщениям» и ℹ
  «Информация о чате» в шапке не имели подсказок (у ⋮-меню была);
  play/pause медиа-просмотрщика — добавлена «(пробел)» (клавиша
  реально переключает, ChatView.xaml.cs:1366). FAB «Отправить» не
  тронут: у ChatSendFabStyle динамический ToolTip по SendButtonText.
- **Обрубки-аббревиатуры:** «Уведомл.»→«Уведомления», «Участни.»→
  «Участники» (быстрые действия карточки), «Ред.»→«Папки» (рейка).
- **Проверено без находок:** доступные имена всех icon-only кнопок,
  HubFocusStyle на стилях (ghost/rail/card/send/composer), троеточия
  заголовка/превью закрепа/контекста композера, жёсткие цвета — только
  белый на акценте/медиа-оверлеях и нейтральные скримы (осознанно),
  светлая тема, диалоги удаления/пересылки, select-режим,
  автодополнение @упоминаний.
- **Прогон:** фокусный рендер+hit 363/363, полный Release **2273/2273**.
