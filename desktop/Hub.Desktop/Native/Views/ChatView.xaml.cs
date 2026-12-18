using System.Collections.Specialized;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using Hub.Desktop.Configuration;
using Hub.Desktop.Native.ViewModels;
using DataFormats = System.Windows.DataFormats;
using DataObject = System.Windows.DataObject;
using DragDropEffects = System.Windows.DragDropEffects;
using DragEventArgs = System.Windows.DragEventArgs;
using IDataObject = System.Windows.IDataObject;
using IInputElement = System.Windows.IInputElement;
using ICommand = System.Windows.Input.ICommand;
using Key = System.Windows.Input.Key;
using Keyboard = System.Windows.Input.Keyboard;
using KeyEventArgs = System.Windows.Input.KeyEventArgs;
using ModifierKeys = System.Windows.Input.ModifierKeys;
using MouseButtonEventArgs = System.Windows.Input.MouseButtonEventArgs;
using MouseEventArgs = System.Windows.Input.MouseEventArgs;
using Point = System.Windows.Point;
using Brush = System.Windows.Media.Brush;
using Brushes = System.Windows.Media.Brushes;
using Color = System.Windows.Media.Color;
using ColorConverter = System.Windows.Media.ColorConverter;
using UserControl = System.Windows.Controls.UserControl;

namespace Hub.Desktop.Native.Views;

/// <summary>
/// Страница «Чат»: список диалогов, пузырьковая лента и composer.
/// Enter — отправить, Shift+Enter — новая строка. Автоскролл к последнему
/// сообщению при добавлении в конец ленты.
/// </summary>
public partial class ChatView : UserControl
{
    // Скролл-память по диалогам (tg restore position): офсет храним как долю
    // ScrollableHeight — устойчива к росту истории; «у конца» возвращается
    // в конец. Восстановление — после IsLoadingMessages=false, когда лента
    // уже отрисована; первый заход в диалог — стандартный автоскролл вниз.
    private readonly Dictionary<string, double> _scrollFractions = new(StringComparer.Ordinal);
    private string? _activeConversationId;
    private double _pendingRestoreFraction = -1;
    private ScrollViewer? _messagesScroller;
    private DispatcherOperation? _loadOlderOperation;
    private DispatcherOperation? _restoreHistoryAnchorOperation;
    private const double OlderHistoryThreshold = 160;

    /// <summary>
    /// WEB-11/62/UI-020: лента у верхней границы истории (или без прокрутки
    /// вовсе — офсет 0). Управляет видимостью sentinel «Загрузить ещё» —
    /// внизу ленты кнопка не висит над сообщениями, при короткой истории
    /// остаётся доступной для ручной догрузки.
    /// </summary>
    public static readonly DependencyProperty IsFeedNearTopProperty =
        DependencyProperty.Register(nameof(IsFeedNearTop), typeof(bool), typeof(ChatView),
            new PropertyMetadata(true));

    public bool IsFeedNearTop
    {
        get => (bool)GetValue(IsFeedNearTopProperty);
        private set => SetValue(IsFeedNearTopProperty, value);
    }
    private readonly DispatcherTimer _stickerHoverTimer = new();
    private bool _stickerHoverOpening;
    private bool _stickerHoverPreview;

    public ChatView()
    {
        InitializeComponent();
        NativeThemeManager.EnsureFallbackPalette(this);
        DataContextChanged += ChatView_DataContextChanged;
        _stickerHoverTimer.Tick += OnStickerHoverTick;
        _mediaPositionTimer.Tick += OnMediaPositionTick;
        Unloaded += (_, _) =>
        {
            _stickerHoverTimer.Stop();
            _mediaPositionTimer.Stop();
            StopViewerPlayback();
            if (_stickerHoverPreview && DataContext is ChatViewModel model)
            {
                model.CloseStickerPanelCommand.Execute(null);
            }
        };
        // Ctrl+V перехватываем до TextBox: файлы/картинка из буфера уходят
        // в upload-пайплайн, обычный текст вставляется как раньше.
        DataObject.AddPastingHandler(ComposerInput, OnComposerPasting);
        // ScrollChanged внутреннего ScrollViewer всплывает через ListBox —
        // здесь же ведём позицию активного диалога.
        MessagesList.AddHandler(
            ScrollViewer.ScrollChangedEvent,
            new ScrollChangedEventHandler(OnMessagesScrollChanged));
        // UI-002: на узком окне «Информация» уходит в оверлей поверх ленты,
        // иначе колонка 380 оставляет истории ~30px (1024−216−420−5−380).
        // Сплиттер меняет колонку без изменения общей ширины — слушаем оба.
        ChatAreaGrid.SizeChanged += (_, _) =>
        {
            UpdateInfoOverlayMode();
            ApplySidebarLayout();
        };
        SidebarHost.SizeChanged += (_, _) => UpdateInfoOverlayMode();
        // WEB-02: ширина/режим сайдбара переживают перезапуск (web persistSidebarLayout).
        Loaded += (_, _) =>
        {
            if (DataContext is ChatViewModel vm)
            {
                RestoreSidebarLayout(vm);
            }
        };
    }

    // WEB-02: геометрия сайдбара по web chatSidebarSizing —
    // expanded 260..520 (дефолт 420), compact 176, collapsed — рейл +
    // аватар-ряды; лента держит минимум CHAT_THREAD_MIN = 360.
    private const double SidebarWidthMin = 260;
    private const double SidebarWidthMax = 520;
    private const double SidebarCollapsedWidth = 72;
    private const double SidebarCompactWidth = 176;
    private const double SidebarThreadMin = 360;
    private const double SidebarDefaultWidth = 420;
    private double _sidebarExpandedWidth = SidebarDefaultWidth;
    private bool _sidebarLayoutRestored;

    private void RestoreSidebarLayout(ChatViewModel model)
    {
        if (_sidebarLayoutRestored)
        {
            return;
        }
        _sidebarLayoutRestored = true;
        try
        {
            var settings = new DesktopSettingsStore(DesktopPaths.SettingsFile).Load();
            if (settings.ChatSidebarWidth >= SidebarWidthMin && settings.ChatSidebarWidth <= SidebarWidthMax)
            {
                _sidebarExpandedWidth = settings.ChatSidebarWidth;
            }
            if (!string.IsNullOrEmpty(settings.ChatSidebarMode))
            {
                model.SetSidebarMode(settings.ChatSidebarMode, persist: false);
            }
        }
        catch (Exception)
        {
            // Нечитаемый файл настроек — остаются дефолты expanded/420.
        }
        ApplySidebarLayout();
    }

    private void ApplySidebarLayout()
    {
        if (DataContext is not ChatViewModel model)
        {
            return;
        }
        var container = ChatAreaGrid.ActualWidth;
        model.UpdateSidebarAutoCollapse(
            container > 0 && container < ChatViewModel.ChatSidebarAutoCollapseWidth);
        var column = ChatAreaGrid.ColumnDefinitions[0];
        double width;
        if (model.SidebarCollapsed)
        {
            width = SidebarCollapsedWidth;
        }
        else if (model.SidebarCompact)
        {
            width = SidebarCompactWidth;
        }
        else
        {
            // resolveSidebarWidth: не больше контейнер минус лента и правой панели.
            var available = container > 0
                ? Math.Max(SidebarWidthMin, Math.Min(SidebarWidthMax, container - SidebarThreadMin))
                : SidebarWidthMax;
            width = Math.Max(SidebarWidthMin, Math.Min(available, _sidebarExpandedWidth));
        }
        if (Math.Abs(column.Width.Value - width) > 0.5)
        {
            column.Width = new GridLength(width);
        }
        // Кнопка «Поиск» временно развернула сайдбар — сразу фокусируем поле.
        if (model.SidebarSearchExpanded && !ConversationSearchInput.IsFocused)
        {
            ConversationSearchInput.Focus();
        }
    }

    private void PersistSidebarLayout()
    {
        try
        {
            var mode = (DataContext as ChatViewModel)?.SidebarMode;
            var width = _sidebarExpandedWidth;
            new DesktopSettingsStore(DesktopPaths.SettingsFile).Update(
                settings => settings with { ChatSidebarWidth = width, ChatSidebarMode = mode });
        }
        catch (Exception)
        {
            // Сбой записи настроек не должен ломать перетаскивание.
        }
    }

    private void OnSidebarSplitterDragDelta(object sender, System.Windows.Controls.Primitives.DragDeltaEventArgs e)
    {
        if (DataContext is not ChatViewModel model)
        {
            return;
        }
        var width = ChatAreaGrid.ColumnDefinitions[0].ActualWidth;
        // web setWidth: ниже CHAT_SIDEBAR_MIN → compact, иначе expanded + width.
        if (width < SidebarWidthMin)
        {
            model.SetSidebarMode(ChatViewModel.ChatSidebarModeCompact, persist: false);
        }
        else
        {
            _sidebarExpandedWidth = width;
            model.SetSidebarMode(ChatViewModel.ChatSidebarModeExpanded, persist: false);
        }
    }

    private void OnSidebarSplitterDragCompleted(object sender, System.Windows.Controls.Primitives.DragCompletedEventArgs e)
    {
        PersistSidebarLayout();
    }

    private void OnSidebarModePersisted(string mode)
    {
        PersistSidebarLayout();
    }

    private void OnConversationSearchLostFocus(object sender, RoutedEventArgs e)
    {
        if (DataContext is ChatViewModel model
            && model.SidebarSearchExpanded
            && string.IsNullOrEmpty(ConversationSearchInput.Text))
        {
            model.SetSidebarSearchExpanded(false);
        }
    }

    private void OnConversationSearchKeyDown(object sender, KeyEventArgs e)
    {
        if (e.Key == Key.Escape
            && DataContext is ChatViewModel model
            && model.SidebarSearchExpanded)
        {
            model.SetSidebarSearchExpanded(false);
            e.Handled = true;
        }
    }

    // Ширина панели «Информация» в колоночном режиме и минимально читаемая
    // лента; значение feedWouldBe не зависит от текущего режима — гистерезис
    // не нужен, оверлей не мечется на пороге.
    private const double InfoPanelWidth = 380;
    private const double MinReadableFeedWidth = 360;

    private void UpdateInfoOverlayMode()
    {
        if (DataContext is not ChatViewModel model)
        {
            return;
        }

        var sidebarWidth = ChatAreaGrid.ColumnDefinitions[0].ActualWidth;
        var feedWouldBe = ChatAreaGrid.ActualWidth - sidebarWidth - 5 - InfoPanelWidth;
        model.IsCompactInfoOverlay = feedWouldBe < MinReadableFeedWidth;
    }

    private void ChatView_DataContextChanged(object sender, DependencyPropertyChangedEventArgs e)
    {
        if (e.OldValue is ChatViewModel oldModel)
        {
            _stickerHoverTimer.Stop();
            _stickerHoverPreview = false;
            _focusBeforeMessageSearch = null;
            oldModel.Messages.CollectionChanged -= Messages_CollectionChanged;
            oldModel.PropertyChanged -= ChatModel_PropertyChanged;
            oldModel.SidebarLayoutChanged -= ApplySidebarLayout;
            oldModel.SidebarModeChanged -= OnSidebarModePersisted;
            oldModel.RequestComposerCaret = null;
            oldModel.RequestComposerSelection = null;
            oldModel.RequestScrollToMessage = null;
        }

        if (e.NewValue is ChatViewModel model)
        {
            model.Messages.CollectionChanged += Messages_CollectionChanged;
            model.PropertyChanged += ChatModel_PropertyChanged;
            model.AttachmentPicker = PickAttachmentFiles;
            model.ExportTargetPicker = PickExportTarget;
            model.GroupAvatarPicker = PickGroupAvatarFile;
            model.FocusComposer = FocusComposerInput;
            model.RequestComposerCaret = SetComposerCaret;
            model.RequestComposerSelection = SetComposerSelection;
            model.RequestScrollToMessage = ScrollMessageIntoView;
            model.SidebarLayoutChanged += ApplySidebarLayout;
            model.SidebarModeChanged += OnSidebarModePersisted;
            _activeConversationId = model.SelectedConversation?.Id;
            RestoreSidebarLayout(model);
            ScrollToLastMessage();
        }
    }

    private void ChatModel_PropertyChanged(object? sender, System.ComponentModel.PropertyChangedEventArgs e)
    {
        if (sender is not ChatViewModel model)
        {
            return;
        }

        if (e.PropertyName == nameof(ChatViewModel.SelectedConversation))
        {
            _stickerHoverTimer.Stop();
            _activeConversationId = model.SelectedConversation?.Id;
            _pendingRestoreFraction =
                _activeConversationId is { } id && _scrollFractions.TryGetValue(id, out var fraction)
                    ? fraction
                    : -1;
        }
        else if (e.PropertyName == nameof(ChatViewModel.IsLoadingMessages)
            && !model.IsLoadingMessages
            && _pendingRestoreFraction >= 0)
        {
            var fraction = _pendingRestoreFraction;
            _pendingRestoreFraction = -1;
            Dispatcher.BeginInvoke(
                System.Windows.Threading.DispatcherPriority.Loaded,
                new Action(() => _messagesScroller?.ScrollToVerticalOffset(
                    fraction * _messagesScroller.ScrollableHeight)));
        }
        else if (e.PropertyName == nameof(ChatViewModel.IsStickerPanelOpen) && !model.IsStickerPanelOpen)
        {
            _stickerHoverTimer.Stop();
            _stickerHoverPreview = false;
            if (StickerPanel.IsKeyboardFocusWithin)
            {
                StickerPanelButton.Focus();
            }
        }
        else if (e.PropertyName == nameof(ChatViewModel.IsMessageSearchOpen))
        {
            if (model.IsMessageSearchOpen)
            {
                _focusBeforeMessageSearch = Keyboard.FocusedElement;
                FocusMessageSearchInput(model);
            }
            else
            {
                if (MessageSearchPanel.IsKeyboardFocusWithin || Keyboard.FocusedElement is null)
                {
                    RestoreOverlayFocus(_focusBeforeMessageSearch);
                }

                _focusBeforeMessageSearch = null;
            }
        }
        else if (e.PropertyName == nameof(ChatViewModel.IsDeleteConfirmOpen))
        {
            // UI-004: модал — фокус на безопасное действие «Отмена» (Enter сразу
            // не удаляет), при закрытии — обратно к вызвавшему элементу.
            if (model.IsDeleteConfirmOpen)
            {
                _focusBeforeDeleteConfirm = Keyboard.FocusedElement;
                Dispatcher.BeginInvoke(
                    System.Windows.Threading.DispatcherPriority.Loaded,
                    new Action(() => DeleteCancelButton.Focus()));
            }
            else
            {
                RestoreOverlayFocus(_focusBeforeDeleteConfirm);
                _focusBeforeDeleteConfirm = null;
            }
        }
        else if (e.PropertyName == nameof(ChatViewModel.IsPollCreateOpen))
        {
            // «Новый опрос»: автофокус на поле вопроса (web autoFocus),
            // при закрытии — обратно к вызвавшему элементу.
            if (model.IsPollCreateOpen)
            {
                _focusBeforePollCreate = Keyboard.FocusedElement;
                Dispatcher.BeginInvoke(
                    System.Windows.Threading.DispatcherPriority.Loaded,
                    new Action(() => PollQuestionInput.Focus()));
            }
            else
            {
                RestoreOverlayFocus(_focusBeforePollCreate);
                _focusBeforePollCreate = null;
            }
        }
        else if (e.PropertyName == nameof(ChatViewModel.IsGroupSettingsOpen))
        {
            // Немодальная панель: при открытии фокус не перехватываем, но если
            // при закрытии он остался внутри — возвращаем предсказуемо.
            if (model.IsGroupSettingsOpen)
            {
                _focusBeforeGroupSettings = Keyboard.FocusedElement;
            }
            else if (GroupSettingsPanel.IsKeyboardFocusWithin)
            {
                RestoreOverlayFocus(_focusBeforeGroupSettings);
            }

            if (!model.IsGroupSettingsOpen)
            {
                _focusBeforeGroupSettings = null;
            }
        }
        else if (e.PropertyName == nameof(ChatViewModel.MediaViewerMediaSource))
        {
            // UI-026: VM отдал локальный путь — играем в нужном элементе;
            // null (смена элемента/закрытие) — гасим звук детерминированно.
            ApplyViewerMediaSource(model);
        }
        else if (e.PropertyName == nameof(ChatViewModel.IsMediaViewerOpen))
        {
            if (model.IsMediaViewerOpen)
            {
                _focusBeforeMediaViewer = Keyboard.FocusedElement;
            }
            else
            {
                // Звук гасим вместе со слоем; фокус — обратно на элемент,
                // открывший просмотрщик (паттерн остальных оверлеев).
                StopViewerPlayback();
                RestoreOverlayFocus(_focusBeforeMediaViewer);
                _focusBeforeMediaViewer = null;
            }
        }
        else if (e.PropertyName is nameof(ChatViewModel.MediaViewerIsVideo)
            or nameof(ChatViewModel.MediaViewerIsAudio)
            or nameof(ChatViewModel.MediaViewerIsUnsupported))
        {
            UpdateMediaViewerTransport(model);
        }
        else if (e.PropertyName is nameof(ChatViewModel.VoicePreviewSource)
            or nameof(ChatViewModel.IsVoicePreviewPlaying)
            or nameof(ChatViewModel.VoiceBarVisible))
        {
            ApplyVoicePreviewState(model);
        }
        else if (e.PropertyName is nameof(ChatViewModel.BubbleAudioSource)
            or nameof(ChatViewModel.IsBubbleAudioPlaying))
        {
            ApplyBubbleAudioState(model);
        }
    }

    // Фокус, который был до оверлея; элемент мог исчезнуть (контекстное меню,
    // удалённая строка) — тогда логичная замена: поле ввода.
    private IInputElement? _focusBeforeDeleteConfirm;
    private IInputElement? _focusBeforeGroupSettings;
    private IInputElement? _focusBeforeMessageSearch;
    private IInputElement? _focusBeforeMediaViewer;
    private IInputElement? _focusBeforePollCreate;

    private void FocusMessageSearchInput(ChatViewModel model)
    {
        Dispatcher.BeginInvoke(
            System.Windows.Threading.DispatcherPriority.Background,
            new Action(() =>
            {
                if (ReferenceEquals(DataContext, model) && model.IsMessageSearchOpen)
                {
                    MessageSearchInput.Focus();
                }
            }));
    }

    private void RestoreOverlayFocus(IInputElement? element)
    {
        // WEB-88: цепочка возврата — вызвавший элемент → лента сообщений →
        // composer. Удалённая/виртуализованная строка не фокусируется, тогда
        // лента: фокус не теряется и следующий Enter не отправляет черновик.
        if (element is not UIElement target || !target.Focus())
        {
            if (!MessagesList.Focus())
            {
                ComposerInput.Focus();
            }
        }
    }

    private void StickerPanelButton_MouseEnter(object sender, MouseEventArgs e)
    {
        _stickerHoverTimer.Stop();
        if (DataContext is ChatViewModel { IsStickerPanelOpen: false } && StickerPanelButton.IsEnabled)
        {
            QueueStickerHover(opening: true);
        }
    }

    private void StickerPanel_MouseEnter(object sender, MouseEventArgs e) => _stickerHoverTimer.Stop();

    private void StickerPanel_MouseLeave(object sender, MouseEventArgs e)
    {
        _stickerHoverTimer.Stop();
        if (_stickerHoverPreview)
        {
            QueueStickerHover(opening: false);
        }
    }

    private void QueueStickerHover(bool opening)
    {
        _stickerHoverOpening = opening;
        _stickerHoverTimer.Interval = TimeSpan.FromMilliseconds(opening ? 250 : 400);
        _stickerHoverTimer.Start();
    }

    private void OnStickerHoverTick(object? sender, EventArgs e)
    {
        _stickerHoverTimer.Stop();
        if (DataContext is not ChatViewModel model || !IsVisible)
        {
            return;
        }

        if (_stickerHoverOpening && !model.IsStickerPanelOpen && !model.IsAttachmentConfirmOpen
            && model.ToggleStickerPanelCommand.CanExecute(null))
        {
            _stickerHoverPreview = true;
            model.ToggleStickerPanelCommand.Execute(null);
        }
        else if (!_stickerHoverOpening && _stickerHoverPreview && !StickerPanel.IsKeyboardFocusWithin)
        {
            model.CloseStickerPanelCommand.Execute(null);
        }
    }

    /// <summary>
    /// Кнопка «Уведомл.» в панели диалога (WEB-101): при активном мьюте —
    /// сразу включает уведомления; иначе открывает меню выбора срока,
    /// как web-переключатель с duration-меню.
    /// </summary>
    private void MuteQuickButton_Click(object sender, RoutedEventArgs e)
    {
        if (sender is not System.Windows.Controls.Button button || DataContext is not ChatViewModel model)
        {
            return;
        }

        if (model.SelectedConversation is { IsMuted: true } muted)
        {
            muted.ToggleMuteCommand.Execute(null);
            return;
        }

        if (button.ContextMenu is { } menu)
        {
            menu.PlacementTarget = button;
            menu.Placement = PlacementMode.Bottom;
            menu.IsOpen = true;
        }
    }

    private void StickerPanelButton_Click(object sender, RoutedEventArgs e)
    {
        _stickerHoverTimer.Stop();
        if (DataContext is not ChatViewModel model)
        {
            return;
        }

        if (model.IsStickerPanelOpen && !_stickerHoverPreview)
        {
            model.CloseStickerPanelCommand.Execute(null);
            return;
        }

        _stickerHoverPreview = false;
        if (!model.IsStickerPanelOpen && model.ToggleStickerPanelCommand.CanExecute(null))
        {
            model.ToggleStickerPanelCommand.Execute(null);
        }

        Dispatcher.BeginInvoke(DispatcherPriority.Loaded, new Action(() =>
        {
            if (ReferenceEquals(DataContext, model) && model.IsStickerPanelOpen)
            {
                (model.IsEmojiTab ? StickerEmojiTab : StickerPacksTab).Focus();
            }
        }));
    }

    private void OnMessagesScrollChanged(object sender, ScrollChangedEventArgs e)
    {
        if (e.OriginalSource is not ScrollViewer scroller
            || !ReferenceEquals(scroller, MessagesList.Template.FindName("HistoryScrollViewer", MessagesList)))
        {
            return;
        }

        _messagesScroller = scroller;
        // Sentinel у верхней границы: offset 0 и у непрокручиваемой истории.
        IsFeedNearTop = scroller.VerticalOffset <= OlderHistoryThreshold;
        if (scroller.ScrollableHeight > 0 && _activeConversationId is { } id)
        {
            _scrollFractions[id] = scroller.VerticalOffset / scroller.ScrollableHeight;
        }

        // Дошли до конца — бейдж «новых под фолдом» на FAB чист.
        if (scroller.ScrollableHeight - scroller.VerticalOffset <= ChatScrollAssist.NearEndThreshold
            && DataContext is ChatViewModel endModel)
        {
            endModel.ClearPendingNewBelow();
            // Якорное окно у низа, но хвост отрезан (has_newer) — догружаем
            // следующую новую страницу (web onApproachBottom → loadNewer).
            if (endModel.HasNewer && endModel.LoadNewerCommand.CanExecute(null))
            {
                endModel.LoadNewerCommand.Execute(null);
            }
        }

        if (e.VerticalChange < 0)
        {
            QueueOlderHistory(scroller);
        }
    }

    private void MessagesList_PreviewMouseWheel(object sender, System.Windows.Input.MouseWheelEventArgs e)
    {
        if (e.Delta > 0 && _messagesScroller is { } scroller)
        {
            QueueOlderHistory(scroller);
        }
    }

    // Клавиатурная прокрутка ленты: элементы сообщений нефокусируемы, поэтому
    // стандартная навигация ListBox по PageUp/PageDown/стрелкам не скроллит.
    // В вебе фокус на треде прокручивает его клавишами — повторяем то же.
    private void MessagesList_PreviewKeyDown(object sender, KeyEventArgs e)
    {
        // WEB-87: фокус внутри интерактива пузыря (кнопка опроса/меню, ссылка,
        // слайдер плеера, поле) — клавиши принадлежат контролу и навигации
        // фокуса, глобальная прокрутка их не перехватывает.
        if (Keyboard.FocusedElement is DependencyObject focused
            && !ReferenceEquals(focused, MessagesList)
            && focused is not ListBoxItem)
        {
            return;
        }

        if (_messagesScroller is not { } scroller)
        {
            return;
        }

        switch (e.Key)
        {
            case Key.Prior:
                scroller.PageUp();
                // WEB-62: верх истории без полосы прокрутки — дожимаем до
                // старших страниц тем же триггером, что и колесо.
                QueueOlderHistory(scroller);
                e.Handled = true;
                break;
            case Key.Next:
                scroller.PageDown();
                e.Handled = true;
                break;
            case Key.Up:
                scroller.LineUp();
                QueueOlderHistory(scroller);
                e.Handled = true;
                break;
            case Key.Down:
                scroller.LineDown();
                e.Handled = true;
                break;
            case Key.Home:
                scroller.ScrollToTop();
                QueueOlderHistory(scroller);
                e.Handled = true;
                break;
            case Key.End:
                scroller.ScrollToEnd();
                e.Handled = true;
                break;
        }
    }

    private void QueueOlderHistory(ScrollViewer scroller)
    {
        if (scroller.VerticalOffset > OlderHistoryThreshold
            || _loadOlderOperation is { Status: DispatcherOperationStatus.Pending }
            || DataContext is not ChatViewModel
                { IsLoadingMessages: false, IsLoadingOlder: false, HasOlderHistoryError: false } model
            || !model.LoadOlderCommand.CanExecute(null))
        {
            return;
        }

        var conversation = model.SelectedConversation;
        _loadOlderOperation = Dispatcher.BeginInvoke(DispatcherPriority.Background, new Action(() =>
        {
            if (IsLoaded && IsVisible && ReferenceEquals(DataContext, model)
                && ReferenceEquals(model.SelectedConversation, conversation)
                && !model.IsLoadingMessages && !model.HasOlderHistoryError
                && scroller.VerticalOffset <= OlderHistoryThreshold
                && model.LoadOlderCommand.CanExecute(null))
            {
                model.LoadOlderCommand.Execute(null);
            }
        }));
    }

    /// <summary>Каретка в точный индекс после вставки меншна (FocusComposer — в конец).</summary>
    private void SetComposerCaret(int caretIndex)
    {
        if (ComposerInput.Focus())
        {
            ComposerInput.CaretIndex = Math.Clamp(caretIndex, 0, ComposerInput.Text.Length);
        }
    }

    /// <summary>Выделение после markdown-обёртки (Ctrl+B/I/K): VM уже подменил
    /// текст через binding — здесь только возвращаем caret+selection.</summary>
    private void SetComposerSelection(int start, int length)
    {
        if (!ComposerInput.Focus())
        {
            return;
        }

        var clampedStart = Math.Clamp(start, 0, ComposerInput.Text.Length);
        ComposerInput.SelectionStart = clampedStart;
        ComposerInput.SelectionLength =
            Math.Clamp(length, 0, ComposerInput.Text.Length - clampedStart);
    }

    /// <summary>
    /// Фокус в поле ввода после восстановления черновика: Dispatcher откладывает
    /// до конца маршрута смены диалога — иначе фокус перехватит строка списка.
    /// </summary>
    private void FocusComposerInput() =>
        Dispatcher.BeginInvoke(() =>
        {
            if (ComposerInput.Focus())
            {
                ComposerInput.CaretIndex = ComposerInput.Text.Length;
            }
        });

    /// <summary>Диалог выбора файлов для «скрепки» — view-слой, VM не тянет Win32.
    /// «media» фильтрует изображения+видео (пункт «Фото или видео»),
    /// остальное — общий «Документ» (UI-027).</summary>
    /// WEB-104: 😊 у поля подписи — открывает пикер эмодзи попапом над кнопкой;
    /// вставка идёт в AttachmentCaption (маршрут в VM по IsCaptionEmojiOpen).
    private void CaptionEmojiButton_Click(object sender, RoutedEventArgs e)
    {
        if (DataContext is ChatViewModel model)
        {
            model.IsCaptionEmojiOpen = !model.IsCaptionEmojiOpen;
        }
    }

    private IReadOnlyList<string> PickAttachmentFiles(string? kind)
    {
        var dialog = new Microsoft.Win32.OpenFileDialog
        {
            Multiselect = true,
            Title = kind == "media" ? "Прикрепить фото или видео" : "Прикрепить документ",
            Filter = kind == "media"
                ? "Изображения и видео|*.png;*.jpg;*.jpeg;*.gif;*.webp;*.bmp;*.mp4;*.mov;*.mkv;*.webm;*.avi|Все файлы (*.*)|*.*"
                : "Все файлы (*.*)|*.*",
        };
        var owner = Window.GetWindow(this);
        var result = owner is null ? dialog.ShowDialog() : dialog.ShowDialog(owner);
        return result == true ? dialog.FileNames : [];
    }

    /// <summary>Диалог выбора фото группы — только изображения, один файл.</summary>
    private string? PickGroupAvatarFile()
    {
        var dialog = new Microsoft.Win32.OpenFileDialog
        {
            Multiselect = false,
            Title = "Фото группы",
            Filter = "Изображения (*.png;*.jpg;*.jpeg;*.gif;*.webp)|*.png;*.jpg;*.jpeg;*.gif;*.webp",
        };
        var owner = Window.GetWindow(this);
        var result = owner is null ? dialog.ShowDialog() : dialog.ShowDialog(owner);
        return result == true ? dialog.FileName : null;
    }

    /// <summary>
    /// SaveFileDialog для «Экспорт»: фильтр txt|json выбирает формат запроса
    /// (как два пункта меню в web), имя файла — от Content-Disposition сервера
    /// недоступно до открытия диалога, поэтому подставляем имя диалога.
    /// </summary>
    private ChatExportTarget? PickExportTarget(ConversationItemViewModel conversation)
    {
        var dialog = new Microsoft.Win32.SaveFileDialog
        {
            Title = "Экспорт истории диалога",
            FileName = "chat-" + conversation.Id,
            Filter = "Текст (*.txt)|*.txt|JSON (*.json)|*.json",
            FilterIndex = 1,
            AddExtension = true,
        };
        var owner = Window.GetWindow(this);
        var result = owner is null ? dialog.ShowDialog() : dialog.ShowDialog(owner);
        if (result != true)
        {
            return null;
        }

        return new ChatExportTarget(dialog.FileName, dialog.FilterIndex == 2 ? "json" : "txt");
    }

    private void Messages_CollectionChanged(object? sender, NotifyCollectionChangedEventArgs e)
    {
        if (e.Action == NotifyCollectionChangedAction.Add && e.NewStartingIndex == 0
            && DataContext is ChatViewModel { IsLoadingOlder: true } model
            && _messagesScroller is { } scroller
            && _restoreHistoryAnchorOperation is not { Status: DispatcherOperationStatus.Pending })
        {
            PreserveHistoryAnchor(model, scroller);
        }

        // Скроллим только при добавлении в конец: подгрузка «ранее» вверх
        // ленты не должна дёргать позицию пользователя.
        var appendedAtEnd = e.Action == NotifyCollectionChangedAction.Add
            && e.NewItems is not null
            && e.NewStartingIndex >= MessagesList.Items.Count - e.NewItems.Count;
        if (appendedAtEnd && DataContext is ChatViewModel { IsLoadingMessages: false } awayModel
            && ChatScrollAssist.GetIsAwayFromEnd(MessagesList))
        {
            // Пришло ниже фолда: позиция держится, счётчик уходит на FAB «вниз».
            awayModel.NotifyMessagesBelowViewport(e.NewItems!);
        }
        else if (appendedAtEnd && (DataContext is ChatViewModel { IsLoadingMessages: true }
            || !ChatScrollAssist.GetIsAwayFromEnd(MessagesList)))
        {
            ScrollToLastMessage();
        }
    }

    /// WEB-66: строка над вьюпортом выросла/сжалась (реакция, правка, превью
    /// ссылки, декод медиа) — компенсируем сдвиг, чтобы читаемая строка не
    /// прыгала. Рост внутри вьюпорта штатно двигает только строки ниже.
    private void MessageRow_SizeChanged(object sender, SizeChangedEventArgs e)
    {
        var delta = e.NewSize.Height - e.PreviousSize.Height;
        if (Math.Abs(delta) < 0.5 || e.PreviousSize.Height <= 0
            || sender is not ListBoxItem row || _messagesScroller is not { } scroller
            || DataContext is ChatViewModel { IsLoadingOlder: true }
            || DataContext is ChatViewModel { IsLoadingMessages: true })
        {
            return;
        }

        if (scroller.Template.FindName("PART_ScrollContentPresenter", scroller) is not FrameworkElement viewport)
        {
            return;
        }

        if (row.TranslatePoint(new System.Windows.Point(), viewport).Y < -0.5)
        {
            scroller.ScrollToVerticalOffset(Math.Max(0, scroller.VerticalOffset + delta));
        }
    }

    private void PreserveHistoryAnchor(ChatViewModel model, ScrollViewer scroller)
    {
        if (scroller.Template.FindName("PART_ScrollContentPresenter", scroller) is not FrameworkElement viewport)
        {
            return;
        }

        var panel = FindHistoryPanel(viewport);
        if (panel is null)
        {
            return;
        }

        for (var i = 0; i < VisualTreeHelper.GetChildrenCount(panel); i++)
        {
            if (VisualTreeHelper.GetChild(panel, i) is not ListBoxItem { DataContext: ChatMessageViewModel message } row)
            {
                continue;
            }

            var y = row.TranslatePoint(new System.Windows.Point(), viewport).Y;
            if (y < 0 || y >= viewport.ActualHeight)
            {
                continue;
            }

            var conversation = model.SelectedConversation;
            _restoreHistoryAnchorOperation = Dispatcher.BeginInvoke(DispatcherPriority.Loaded, new Action(() =>
            {
                if (!IsLoaded || !ReferenceEquals(DataContext, model)
                    || !ReferenceEquals(model.SelectedConversation, conversation)
                    || !MessagesList.Items.Contains(message))
                {
                    return;
                }

                if (MessagesList.ItemContainerGenerator.ContainerFromItem(message) is not ListBoxItem)
                {
                    MessagesList.ScrollIntoView(message);
                    MessagesList.UpdateLayout();
                }

                if (MessagesList.ItemContainerGenerator.ContainerFromItem(message) is ListBoxItem anchor)
                {
                    var delta = anchor.TranslatePoint(new System.Windows.Point(), viewport).Y - y;
                    if (Math.Abs(delta) >= 0.5)
                    {
                        scroller.ScrollToVerticalOffset(scroller.VerticalOffset + delta);
                    }
                }
            }));
            return;
        }
    }

    private static VirtualizingStackPanel? FindHistoryPanel(DependencyObject element)
    {
        if (element is VirtualizingStackPanel panel)
        {
            return panel;
        }

        for (var i = 0; i < VisualTreeHelper.GetChildrenCount(element); i++)
        {
            if (FindHistoryPanel(VisualTreeHelper.GetChild(element, i)) is { } found)
            {
                return found;
            }
        }

        return null;
    }

    private void ScrollToLastMessage()
    {
        if (MessagesList.Items.Count == 0)
        {
            return;
        }

        var last = MessagesList.Items[MessagesList.Items.Count - 1];
        Dispatcher.BeginInvoke(new Action(() => MessagesList.ScrollIntoView(last)));
    }

    /// <summary>Переход к якорю (reply/pinned/search): элемент уже в списке —
    /// ScrollIntoView; BeginInvoke — после settle ленты, как у автоскролла.</summary>
    private void ScrollMessageIntoView(ChatMessageViewModel message) =>
        Dispatcher.BeginInvoke(() => MessagesList.ScrollIntoView(message));

    // ── Drag&drop файлов на чат (tg-drop): оверлей ведёт VM, пути — в
    //    AttachDroppedFilesCommand → тот же upload-пайплайн, что и «скрепка». ──

    /// <summary>Счётчик вложенных DragEnter/DragLeave: проводка курсора между
    /// дочерними элементами колонки не должна моргать оверлеем.</summary>
    private int _fileDragDepth;

    private void OnChatAreaDragEnter(object sender, DragEventArgs e)
    {
        _fileDragDepth++;
        UpdateFileDragEffects(e);
        if (e.Effects == DragDropEffects.Copy
            && DataContext is ChatViewModel model)
        {
            model.SetFileDropOverlay(true);
        }
    }

    private void OnChatAreaDragOver(object sender, DragEventArgs e) =>
        UpdateFileDragEffects(e);

    private void OnChatAreaDragLeave(object sender, DragEventArgs e)
    {
        if (--_fileDragDepth <= 0)
        {
            _fileDragDepth = 0;
            (DataContext as ChatViewModel)?.SetFileDropOverlay(false);
        }
    }

    private void OnChatAreaDrop(object sender, DragEventArgs e)
    {
        _fileDragDepth = 0;
        if (DataContext is not ChatViewModel model)
        {
            return;
        }

        model.SetFileDropOverlay(false);
        if (e.Data.GetData(DataFormats.FileDrop) is string[] { Length: > 0 } paths
            && model.AttachDroppedFilesCommand.CanExecute(paths))
        {
            model.AttachDroppedFilesCommand.Execute(paths);
            e.Handled = true;
        }
    }

    private static void UpdateFileDragEffects(DragEventArgs e)
    {
        // Курсор «копия» только над настоящими файлами — текст/прочее не принимаем.
        e.Effects = e.Data.GetDataPresent(DataFormats.FileDrop)
            ? DragDropEffects.Copy
            : DragDropEffects.None;
        e.Handled = true;
    }

    // ── Ctrl+V в composer ──

    /// <summary>
    /// Вставка до классового TextBox: файлы из Проводника (CF_HDROP) и картинка
    /// из буфера уходят в тот же upload-пайплайн; текст вставляется штатно.
    /// </summary>
    private void OnComposerPasting(object sender, DataObjectPastingEventArgs e)
    {
        if (DataContext is not ChatViewModel model)
        {
            return;
        }

        var data = e.DataObject;
        if (data.GetDataPresent(DataFormats.FileDrop)
            && data.GetData(DataFormats.FileDrop) is string[] { Length: > 0 } paths)
        {
            e.CancelCommand();
            if (model.AttachDroppedFilesCommand.CanExecute(paths))
            {
                model.AttachDroppedFilesCommand.Execute(paths);
            }

            return;
        }

        if (data.GetDataPresent(DataFormats.Bitmap))
        {
            var tempPath = SaveClipboardBitmapAsTempPng(data);
            if (tempPath is null)
            {
                // Не прочитали битмап — отпускаем штатную вставку.
                return;
            }

            e.CancelCommand();
            _ = AttachPastedImageThenCleanupAsync(model, tempPath);
        }
    }

    /// <summary>Битмап из буфера → временный PNG, который уходит как файл-вложение.</summary>
    private static string? SaveClipboardBitmapAsTempPng(IDataObject data)
    {
        try
        {
            if (data.GetData(DataFormats.Bitmap) is not BitmapSource bitmap)
            {
                return null;
            }

            var tempPath = Path.Combine(
                Path.GetTempPath(), $"hub-paste-{Guid.NewGuid():N}.png");
            var encoder = new PngBitmapEncoder();
            encoder.Frames.Add(BitmapFrame.Create(bitmap));
            using (var stream = File.Create(tempPath))
            {
                encoder.Save(stream);
            }

            return tempPath;
        }
        catch (Exception)
        {
            return null;
        }
    }

    /// <summary>Загрузка вставленной картинки по общему пайплайну, затем
    /// удаление временного файла — AttachFilesAsync сам показывает ошибки.</summary>
    private static async Task AttachPastedImageThenCleanupAsync(
        ChatViewModel model, string tempPath)
    {
        try
        {
            await model.AttachFilesAsync([tempPath], CancellationToken.None);
        }
        finally
        {
            try
            {
                File.Delete(tempPath);
            }
            catch (Exception)
            {
                // Временник мог уйти/занят — сборку мусора оставляет ОС.
            }
        }
    }

    // PreviewKeyDown, а не KeyDown: при AcceptsReturn=True классовый
    // TextBoxBase.OnKeyDown вставляет перевод строки и помечает Enter
    // Handled раньше instance-обработчиков — KeyDown сюда не доходит.
    private void ComposerInput_PreviewKeyDown(object sender, KeyEventArgs e)
    {
        // WEB-90: активная IME-композиция — клавиши принадлежат IME: Enter
        // подтверждает кандидата (не отправляет), Esc отменяет композицию
        // (не снимает контекст и не закрывает чат) — как web isComposing.
        if (e.Key == Key.ImeProcessed)
        {
            return;
        }

        if (DataContext is not ChatViewModel model)
        {
            return;
        }

        // Попап @упоминаний перехватывает клавиши как web mentionList onKeyDown:
        // ↑↓ — выбор, Enter/Tab — вставка, Esc — закрыть. Enter при открытом
        // попапе не отправляет — как в Telegram.
        if (model.IsMentionPopupOpen)
        {
            switch (e.Key)
            {
                case Key.Escape:
                    model.CloseMentionPopup();
                    e.Handled = true;
                    return;
                case Key.Up when model.MentionSuggestions.Count > 0:
                    model.MoveMentionSelection(-1);
                    e.Handled = true;
                    return;
                case Key.Down when model.MentionSuggestions.Count > 0:
                    model.MoveMentionSelection(1);
                    e.Handled = true;
                    return;
                case Key.Tab when model.MentionSuggestions.Count > 0:
                case Key.Enter when model.MentionSuggestions.Count > 0:
                    model.InsertMention(model.SelectedMentionSuggestion);
                    e.Handled = true;
                    return;
            }
        }

        // ↑ в пустом поле — правка последнего своего сообщения (tdesktop).
        if (e.Key == Key.Up
            && Keyboard.Modifiers == ModifierKeys.None
            && ComposerInput.CaretIndex == 0
            && string.IsNullOrEmpty(ComposerInput.Text))
        {
            model.BeginEditLastOwnMessage();
            e.Handled = true;
            return;
        }

        // Esc снимает контекст ответа/правки (tdesktop) — черновик не трогаем:
        // ClearComposerContext возвращает снапшот как было до правки.
        if (e.Key == Key.Escape
            && Keyboard.Modifiers == ModifierKeys.None
            && model.HasComposerContext)
        {
            model.CancelComposerContextCommand.Execute(null);
            e.Handled = true;
            return;
        }

        // Ctrl+B/I/K — markdown-обёртки выделения, как у tdesktop composer.
        if (Keyboard.Modifiers == ModifierKeys.Control)
        {
            var marker = e.Key switch
            {
                Key.B => "**",
                Key.I => "*",
                Key.K => "`",
                _ => null,
            };
            if (marker is not null)
            {
                model.ToggleComposerWrap(
                    marker, ComposerInput.SelectionStart, ComposerInput.SelectionLength);
                e.Handled = true;
                return;
            }
        }

        if (e.Key != Key.Enter || (Keyboard.Modifiers & ModifierKeys.Shift) != 0)
        {
            return;
        }

        if (model.SendCommand.CanExecute(null))
        {
            model.SendCommand.Execute(null);
        }

        e.Handled = true;
    }

    private void ComposerInput_TextChanged(object sender, TextChangedEventArgs e) =>
        QueueMentionTriggerUpdate();

    private void ComposerInput_SelectionChanged(object sender, RoutedEventArgs e) =>
        QueueMentionTriggerUpdate();

    /// <summary>
    /// Пересчёт триггера меншна после settle каретки: вставка меняет Text раньше,
    /// чем RequestComposerCaret выставит позицию — синхронный разбор прочитал бы
    /// старую каретку и переоткрыл попап на вставленном «@handle ».
    /// </summary>
    private void QueueMentionTriggerUpdate() =>
        Dispatcher.BeginInvoke(() =>
        {
            if (DataContext is ChatViewModel model)
            {
                model.UpdateMentionTrigger(ComposerInput.Text, ComposerInput.CaretIndex);
            }
        });

    /// <summary>Клик по строке подсказки — вставка меншна, как в web mentionList.</summary>
    private void MentionList_MouseLeftButtonUp(object sender, MouseButtonEventArgs e)
    {
        if (DataContext is not ChatViewModel model)
        {
            return;
        }

        var container = ItemsControl.ContainerFromElement(
            MentionList, e.OriginalSource as DependencyObject);
        if (container is ListBoxItem { DataContext: ChatGroupMemberItemViewModel candidate })
        {
            model.InsertMention(candidate);
            e.Handled = true;
        }
    }

    /// <summary>
    /// Клавиши оверлеев чата: просмотрщик — Esc/← →, модалы пересылки и
    /// удаления — Esc = «Отмена» (как в Telegram Desktop). PreviewKeyDown
    /// на корне: срабатывает и при фокусе в composer/поле поиска.
    /// </summary>
    private void ChatView_PreviewKeyDown(object sender, KeyEventArgs e)
    {
        // WEB-90: активная IME-композиция — Esc/Enter и стрелки принадлежат IME
        // (кандидат Esc не закрывает чат, Enter подтверждает, не отправляет).
        if (e.Key == Key.ImeProcessed)
        {
            return;
        }

        if (DataContext is not ChatViewModel model)
        {
            return;
        }

        // Навигация по диалогам (tdesktop): Alt+↑/↓ и Ctrl+PgUp/PgDn —
        // перехват на корне, до того как TextBox/список съедят стрелки.
        // При зажатом Alt WPF отдаёт Key.System, реальная клавиша — в SystemKey.
        var navKey = e.Key == Key.System ? e.SystemKey : e.Key;
        var direction = (navKey, Keyboard.Modifiers) switch
        {
            (Key.Up, ModifierKeys.Alt) => -1,
            (Key.Down, ModifierKeys.Alt) => 1,
            (Key.PageUp, ModifierKeys.Control) => -1,
            (Key.PageDown, ModifierKeys.Control) => 1,
            _ => 0,
        };
        if (direction != 0)
        {
            model.SelectAdjacentConversation(direction);
            e.Handled = true;
            return;
        }

        // Ctrl+F — поиск по переписке (tdesktop): закрытая — открыть, открытая —
        // просто вернуть фокус в поле; повторное нажатие панель не закрывает.
        if (e.Key == Key.F && Keyboard.Modifiers == ModifierKeys.Control)
        {
            if (model.IsMessageSearchOpen)
            {
                MessageSearchInput.Focus();
            }
            else if (model.ToggleMessageSearchCommand.CanExecute(null))
            {
                model.ToggleMessageSearchCommand.Execute(null);
            }

            e.Handled = true;
            return;
        }

        ICommand? handled = null;
        if (model.IsImageEditorOpen)
        {
            // WEB-23: редактор фото — верхний слой (ZIndex 6). Esc = requestClose
            // (dirty → диалог «Не сохранять изменения?»), Ctrl+Z/Y — undo/redo
            // (web handleDialogKeyDown).
            if (e.Key == Key.Escape)
            {
                model.ImageEditor?.RequestClose();
                e.Handled = true;
                return;
            }
            if (Keyboard.Modifiers == ModifierKeys.Control && model.ImageEditor is { } editor)
            {
                if (e.Key == Key.Z)
                {
                    editor.Undo();
                    e.Handled = true;
                    return;
                }
                if (e.Key == Key.Y)
                {
                    editor.Redo();
                    e.Handled = true;
                    return;
                }
            }
        }
        else if (model.IsInviteJoinConfirmOpen)
        {
            // Диалог вступления по ссылке — верхний слой; Esc = «Отмена».
            handled = e.Key == Key.Escape ? model.CancelInviteJoinCommand : null;
        }
        else if (model.IsPollCreateOpen)
        {
            // «Новый опрос» — верхний слой (ZIndex 5); Esc = «Отмена»,
            // во время отправки команда недоступна (web handleClose → sending).
            handled = e.Key == Key.Escape ? model.CancelPollCreateCommand : null;
        }
        else if (model.IsPollCloseConfirmOpen)
        {
            handled = e.Key == Key.Escape ? model.CancelPollCloseCommand : null;
        }
        else if (model.IsAttachmentConfirmOpen)
        {
            // UI-027: модал подтверждения вложений — верхний слой (ZIndex 4),
            // Esc отменяет очередь, черновик не трогается.
            // WEB-104: открытый пикер эмодзи подписи — верхнее: Esc сначала
            // закрывает его и возвращает фокус в поле подписи.
            if (e.Key == Key.Escape && model.IsCaptionEmojiOpen)
            {
                model.IsCaptionEmojiOpen = false;
                AttachmentCaptionInput?.Focus();
                e.Handled = true;
                return;
            }

            handled = e.Key == Key.Escape ? model.CancelAttachmentsCommand : null;
        }
        else if (model.IsDeleteConfirmOpen)
        {
            handled = e.Key == Key.Escape ? model.CancelDeleteCommand : null;
        }
        else if (model.IsForwardPanelOpen)
        {
            handled = e.Key == Key.Escape ? model.CloseForwardPanelCommand : null;
        }
        else if (model.IsMediaViewerOpen)
        {
            // Space — пауза/продолжить (tdesktop); только когда фокус не на
            // кнопке, чтобы не спорить с её собственной обработкой Space.
            if (e.Key == Key.Space
                && (model.MediaViewerIsVideo || model.MediaViewerIsAudio)
                && Keyboard.FocusedElement is not System.Windows.Controls.Primitives.ButtonBase)
            {
                ToggleViewerPlayback();
                e.Handled = true;
                return;
            }

            handled = e.Key switch
            {
                Key.Escape => model.CloseMediaViewerCommand,
                Key.Left => model.MediaViewerCanGoBack ? model.MediaViewerPrevCommand : null,
                Key.Right => model.MediaViewerCanGoForward ? model.MediaViewerNextCommand : null,
                _ => null,
            };
        }
        else if (model.IsReportDialogOpen)
        {
            // Вложенные панели настроек по z-порядку разметки: диалог жалобы
            // (4873) > жалобы (4764) > заявки (4647) > настройки (4493).
            // Esc снимает только верхний слой — настройки и черновик живут.
            handled = e.Key == Key.Escape ? model.CancelReportCommand : null;
        }
        else if (model.IsReportsPanelOpen)
        {
            handled = e.Key == Key.Escape ? model.CloseReportsPanelCommand : null;
        }
        else if (model.IsJoinRequestsPanelOpen)
        {
            handled = e.Key == Key.Escape ? model.CloseJoinRequestsPanelCommand : null;
        }
        else if (model.IsGroupSettingsOpen)
        {
            // UI-004: Esc закрывает настройки — но только когда выше их ничего
            // нет (ветка ниже удаления/пересылки/просмотрщика/подпанелей).
            handled = e.Key == Key.Escape ? model.CloseGroupSettingsCommand : null;
        }
        else if (model.IsStickerPanelOpen)
        {
            handled = e.Key == Key.Escape ? model.CloseStickerPanelCommand : null;
        }
        else if (model.IsSelectionMode)
        {
            // WEB-08: web Esc снимает выделение сообщений до закрытия панелей
            // и треда (resolveChatEscapeAction: emoji → selection → panels → thread).
            handled = e.Key == Key.Escape ? model.ExitSelectionCommand : null;
        }
        else if (model.IsMessageSearchOpen)
        {
            // Esc закрывает панель поиска по чату (tdesktop).
            handled = e.Key == Key.Escape ? model.ToggleMessageSearchCommand : null;
        }
        else if (model.VoiceBarVisible)
        {
            // UI-028: Esc обрывает запись/черновик без сети — нижний слой
            // композера, оверлеи выше обрабатывают Esc раньше.
            handled = e.Key == Key.Escape ? model.CancelVoiceRecordingCommand : null;
        }
        else if (model.IsPeerCardOpen)
        {
            // WEB-08: Esc закрывает карточку собеседника (web: панель «Информация
            // о чате» закрывается по Esc в overlay и persistent режимах, фокус
            // возвращается на вызвавшую кнопку). Самый нижний слой: модалы,
            // поиск и голосовая панель обрабатывают Esc раньше.
            handled = e.Key == Key.Escape ? model.ClosePeerCardCommand : null;
        }
        else if (e.Key == Key.Escape && model.SelectedConversation is not null)
        {
            // WEB-08: без открытых слоёв web Esc закрывает тред
            // (close-desktop-thread) — черновик остаётся в хранилище диалога.
            // Контекст ответа/правки и попап меншнов гасит сам композер, но
            // только когда Esc пришёл в него; при фокусе вне поля web закрывает
            // тред глобальным обработчиком — повторяем здесь.
            var composerHandlesEscape = ReferenceEquals(Keyboard.FocusedElement, ComposerInput)
                && (model.HasComposerContext || model.IsMentionPopupOpen);
            if (!composerHandlesEscape)
            {
                model.SelectedConversation = null;
                e.Handled = true;
            }
        }

        if (handled?.CanExecute(null) == true)
        {
            handled.Execute(null);
            e.Handled = true;
        }
    }

    /// <summary>
    /// Клик по затемнению закрывает просмотрщик (Telegram), но только когда
    /// попали в сам фон — клик по картинке/панелям оставляет его открытым.
    /// </summary>
    private void OnMediaViewerBackdropClick(object sender, MouseButtonEventArgs e)
    {
        if (!ReferenceEquals(e.OriginalSource, MediaViewerOverlay)
            || DataContext is not ChatViewModel model)
        {
            return;
        }

        if (model.CloseMediaViewerCommand.CanExecute(null))
        {
            model.CloseMediaViewerCommand.Execute(null);
        }
    }

    /// <summary>Клик по затемнению поиска = «Закрыть» (web-диалог, UI-013):
    /// сама карточка — соседний элемент, сюда попадают только клики мимо неё.</summary>
    private void OnMessageSearchBackdropClick(object sender, MouseButtonEventArgs e)
    {
        if (!ReferenceEquals(e.OriginalSource, MessageSearchBackdrop)
            || DataContext is not ChatViewModel model)
        {
            return;
        }

        if (model.ToggleMessageSearchCommand.CanExecute(null))
        {
            model.ToggleMessageSearchCommand.Execute(null);
            e.Handled = true;
        }
    }

    /// <summary>Клик по затемнению подтверждения удаления = «Отмена» (tdesktop);
    /// сам диалог — соседний элемент, сюда попадают только клики мимо него.</summary>
    private void OnDeleteConfirmBackdropClick(object sender, MouseButtonEventArgs e)
    {
        if (DataContext is ChatViewModel model
            && model.CancelDeleteCommand.CanExecute(null))
        {
            model.CancelDeleteCommand.Execute(null);
            e.Handled = true;
        }
    }

    /// <summary>Клик по затемнению «Остановить опрос?» = «Отмена».</summary>
    private void OnPollCloseConfirmBackdropClick(object sender, MouseButtonEventArgs e)
    {
        if (DataContext is ChatViewModel model
            && model.CancelPollCloseCommand.CanExecute(null))
        {
            model.CancelPollCloseCommand.Execute(null);
            e.Handled = true;
        }
    }

    /// <summary>Клик по затемнению диалога вступления — «Отмена», токен сбрасывается.</summary>
    private void OnInviteJoinBackdropClick(object sender, MouseButtonEventArgs e)
    {
        if (DataContext is ChatViewModel model
            && model.CancelInviteJoinCommand.CanExecute(null))
        {
            model.CancelInviteJoinCommand.Execute(null);
            e.Handled = true;
        }
    }

    /// <summary>Клик по затемнению «Новый опрос» = «Отмена» (web handleClose;
    /// во время отправки команда недоступна — закрытия нет).</summary>
    private void OnPollCreateBackdropClick(object sender, MouseButtonEventArgs e)
    {
        if (DataContext is ChatViewModel model
            && model.CancelPollCreateCommand.CanExecute(null))
        {
            model.CancelPollCreateCommand.Execute(null);
            e.Handled = true;
        }
    }

    /// <summary>Клик по затемнению модала вложений = «Отмена» (UI-027, tg-send-files):
    /// очередь и подпись сбрасываются, черновик composer не затрагивается.</summary>
    private void OnAttachmentConfirmBackdropClick(object sender, MouseButtonEventArgs e)
    {
        if (DataContext is ChatViewModel model
            && model.CancelAttachmentsCommand.CanExecute(null))
        {
            model.CancelAttachmentsCommand.Execute(null);
            e.Handled = true;
        }
    }

    /// <summary>Клик по затемнению редактора = requestClose (web onClose):
    /// при несохранённых правках редактор сам покажет «Не сохранять?».</summary>
    private void OnImageEditorBackdropClick(object sender, MouseButtonEventArgs e)
    {
        if (DataContext is ChatViewModel { ImageEditor: { } editor })
        {
            editor.RequestClose();
            e.Handled = true;
        }
    }

    // ---- WEB-23: черновые жесты редактора фото (web draftOperation) ----

    /// <summary>Точка старта жеста в координатах показанного кадра; commit
    /// переводит её в нормализованные 0..1 (web getCanvasPoint).</summary>
    private Point? _editorDragStart;
    private System.Windows.Shapes.Polyline? _editorStrokeDraft;

    private static double ClampUnit(double value) => Math.Max(0, Math.Min(1, value));

    private Point ImageEditorNormalizedPoint(MouseEventArgs e)
    {
        var position = e.GetPosition(ImageEditorImage);
        return new Point(
            ClampUnit(position.X / Math.Max(1, ImageEditorImage.ActualWidth)),
            ClampUnit(position.Y / Math.Max(1, ImageEditorImage.ActualHeight)));
    }

    private Point ImageEditorImagePoint(MouseEventArgs e)
    {
        var position = e.GetPosition(ImageEditorImage);
        return new Point(
            Math.Clamp(position.X, 0, ImageEditorImage.ActualWidth),
            Math.Clamp(position.Y, 0, ImageEditorImage.ActualHeight));
    }

    private Brush EditorDraftBrush(ChatImageEditorViewModel editor)
    {
        if (editor.ActiveTool == ChatImageEditorViewModel.ToolBlur)
        {
            return new SolidColorBrush(Color.FromArgb(150, 255, 255, 255));
        }
        try
        {
            return new SolidColorBrush(
                (Color)ColorConverter.ConvertFromString(editor.BrushColor));
        }
        catch (FormatException)
        {
            return Brushes.White;
        }
    }

    private double EditorDraftStrokePixels(ChatImageEditorViewModel editor)
        => Math.Max(2, editor.BrushSize / 100.0
            * Math.Min(ImageEditorImage.ActualWidth, ImageEditorImage.ActualHeight));

    private void OnImageEditorSurfaceDown(object sender, MouseButtonEventArgs e)
    {
        if (DataContext is not ChatViewModel { ImageEditor: { } editor })
        {
            return;
        }
        ImageEditorImage.CaptureMouse();
        if (editor.IsTextTool)
        {
            // web pointerDown при tool=text: текст ставится в точку клика.
            editor.CommitText(ImageEditorNormalizedPoint(e));
        }
        else if (editor.IsCropTool || editor.IsBrushTool)
        {
            _editorDragStart = ImageEditorImagePoint(e);
            if (editor.IsBrushTool)
            {
                _editorStrokeDraft = new System.Windows.Shapes.Polyline
                {
                    Stroke = EditorDraftBrush(editor),
                    StrokeThickness = EditorDraftStrokePixels(editor),
                    StrokeStartLineCap = PenLineCap.Round,
                    StrokeEndLineCap = PenLineCap.Round,
                    StrokeLineJoin = PenLineJoin.Round,
                };
                _editorStrokeDraft.Points.Add(_editorDragStart.Value);
                ImageEditorOverlay.Children.Add(_editorStrokeDraft);
            }
        }
        e.Handled = true;
    }

    private void OnImageEditorSurfaceMove(object sender, MouseEventArgs e)
    {
        if (_editorDragStart is null
            || DataContext is not ChatViewModel { ImageEditor: { } editor })
        {
            return;
        }
        var point = ImageEditorImagePoint(e);
        if (_editorStrokeDraft is not null)
        {
            // web: points режутся до последних 600 — снапшот размера тот же.
            if (_editorStrokeDraft.Points.Count < 600)
            {
                _editorStrokeDraft.Points.Add(point);
            }
        }
        else if (editor.IsCropTool)
        {
            DrawImageEditorCropDraft(_editorDragStart.Value, point);
        }
        e.Handled = true;
    }

    private void OnImageEditorSurfaceUp(object sender, MouseButtonEventArgs e)
    {
        if (DataContext is not ChatViewModel { ImageEditor: { } editor })
        {
            return;
        }
        var start = _editorDragStart;
        _editorDragStart = null;
        var stroke = _editorStrokeDraft;
        _editorStrokeDraft = null;
        ImageEditorOverlay.Children.Clear();
        ImageEditorImage.ReleaseMouseCapture();

        // web finishPointerOperation: черновая операция коммитится в рецепт.
        if (editor.IsCropTool && start is { } cropStart)
        {
            var rect = new Rect(cropStart, ImageEditorImagePoint(e));
            if (rect.Width >= 2 && rect.Height >= 2
                && ImageEditorImage.ActualWidth > 0 && ImageEditorImage.ActualHeight > 0)
            {
                editor.CommitCrop(new Rect(
                    ClampUnit(rect.X / ImageEditorImage.ActualWidth),
                    ClampUnit(rect.Y / ImageEditorImage.ActualHeight),
                    ClampUnit(rect.Width / ImageEditorImage.ActualWidth),
                    ClampUnit(rect.Height / ImageEditorImage.ActualHeight)));
            }
        }
        else if (stroke is { Points.Count: > 0 } draft)
        {
            var points = draft.Points.Select(p => new Point(
                ClampUnit(p.X / Math.Max(1, ImageEditorImage.ActualWidth)),
                ClampUnit(p.Y / Math.Max(1, ImageEditorImage.ActualHeight)))).ToList();
            editor.CommitStroke(points, editor.ActiveTool == ChatImageEditorViewModel.ToolBlur);
        }
        e.Handled = true;
    }

    /// <summary>Черновая рамка кадрирования: затемнение вокруг + пунктирная
    /// рамка, как web-канвас (rgba(0,0,0,0.52) + белый dash 8/6).</summary>
    private void DrawImageEditorCropDraft(Point start, Point end)
    {
        var width = ImageEditorImage.ActualWidth;
        var height = ImageEditorImage.ActualHeight;
        var rect = new Rect(start, end);
        ImageEditorOverlay.Children.Clear();
        var shade = new SolidColorBrush(Color.FromArgb(133, 0, 0, 0));
        void AddShade(double x, double y, double w, double h)
        {
            if (w <= 0 || h <= 0)
            {
                return;
            }
            var shadeRect = new System.Windows.Shapes.Rectangle
            {
                Fill = shade,
                Width = w,
                Height = h,
            };
            Canvas.SetLeft(shadeRect, x);
            Canvas.SetTop(shadeRect, y);
            ImageEditorOverlay.Children.Add(shadeRect);
        }
        AddShade(0, 0, width, rect.Top);
        AddShade(0, rect.Top, rect.Left, rect.Height);
        AddShade(rect.Right, rect.Top, Math.Max(0, width - rect.Right), rect.Height);
        AddShade(0, rect.Bottom, width, Math.Max(0, height - rect.Bottom));
        var outline = new System.Windows.Shapes.Rectangle
        {
            Width = rect.Width,
            Height = rect.Height,
            Stroke = Brushes.White,
            StrokeThickness = Math.Max(2, width / 420),
            StrokeDashArray = new DoubleCollection { 8, 6 },
        };
        Canvas.SetLeft(outline, rect.Left);
        Canvas.SetTop(outline, rect.Top);
        ImageEditorOverlay.Children.Add(outline);
    }

    /// <summary>Enter в поле «Текст на фото» = «По центру» (web onKeyDown).</summary>
    private void OnImageEditorTextKeyDown(object sender, KeyEventArgs e)
    {
        if (e.Key == Key.Enter
            && DataContext is ChatViewModel { ImageEditor: { } editor })
        {
            editor.CommitTextCentered();
            e.Handled = true;
        }
    }

    // ---- Встроенное воспроизведение медиа в просмотрщике (UI-026) ----

    /// <summary>Элемент, который сейчас играет: видео — с кадром, аудио — без.</summary>
    private MediaElement? _activeViewerPlayer;
    private readonly DispatcherTimer _mediaPositionTimer =
        new() { Interval = TimeSpan.FromMilliseconds(250) };
    private bool _mediaSeeking;
    private bool _mediaPlaying;

    /// <summary>VM отдал локальный файл — назначаем Source нужному элементу
    /// и стартуем; null (смена элемента/закрытие) — полная остановка.</summary>
    private void ApplyViewerMediaSource(ChatViewModel model)
    {
        StopViewerPlayback();
        if (model.MediaViewerMediaSource is not { } path)
        {
            UpdateMediaViewerTransport(model);
            return;
        }

        var player = model.MediaViewerIsVideo ? MediaViewerPlayer : MediaViewerAudioPlayer;
        _activeViewerPlayer = player;
        try
        {
            player.Source = new Uri(path);
            player.Play();
            _mediaPlaying = true;
            MediaViewerPlayPauseIcon.Data = VectorIcons.Pause;
            _mediaPositionTimer.Start();
        }
        catch (Exception)
        {
            _mediaPlaying = false;
            _activeViewerPlayer = null;
            model.MarkMediaViewerPlaybackFailed();
        }

        UpdateMediaViewerTransport(model);
    }

    /// <summary>Полная остановка обоих элементов: звука после закрытия
    /// просмотрщика или переключения элемента быть не должно (UI-026).</summary>
    private void StopViewerPlayback()
    {
        _mediaPositionTimer.Stop();
        foreach (var player in new[] { MediaViewerPlayer, MediaViewerAudioPlayer })
        {
            try
            {
                player.Stop();
                player.Source = null;
            }
            catch (Exception)
            {
            }
        }

        _activeViewerPlayer = null;
        _mediaPlaying = false;
        _mediaSeeking = false;
        MediaViewerPlayPauseIcon.Data = VectorIcons.Play;
        MediaViewerPosition.Value = 0;
        MediaViewerTimeText.Text = "0:00 / 0:00";
    }

    /// <summary>Транспорт виден только для проигрываемого элемента (video/audio).</summary>
    private void UpdateMediaViewerTransport(ChatViewModel model)
    {
        MediaViewerTransport.Visibility =
            model.MediaViewerIsVideo || model.MediaViewerIsAudio
                ? Visibility.Visible
                : Visibility.Collapsed;
        if (DataContext is ChatViewModel current
            && !current.MediaViewerIsVideo
            && !current.MediaViewerIsAudio
            && _activeViewerPlayer is not null)
        {
            // Элемент сменился на непроигрываемый — гасим звук сразу.
            StopViewerPlayback();
        }
    }

    private void OnMediaViewerPlayPauseClick(object sender, RoutedEventArgs e) =>
        ToggleViewerPlayback();

    /// <summary>Space/кнопка: пауза ↔ продолжить активный элемент.</summary>
    private void ToggleViewerPlayback()
    {
        if (_activeViewerPlayer is not { } player)
        {
            return;
        }

        if (_mediaPlaying)
        {
            player.Pause();
            _mediaPlaying = false;
            MediaViewerPlayPauseIcon.Data = VectorIcons.Play;
        }
        else
        {
            player.Play();
            _mediaPlaying = true;
            MediaViewerPlayPauseIcon.Data = VectorIcons.Pause;
        }
    }

    private void OnMediaViewerMediaOpened(object sender, RoutedEventArgs e)
    {
        if (sender is MediaElement player && player.NaturalDuration.HasTimeSpan)
        {
            MediaViewerPosition.Maximum = player.NaturalDuration.TimeSpan.TotalSeconds;
            UpdateMediaViewerTimeText(player);
        }
    }

    private void OnMediaViewerMediaEnded(object sender, RoutedEventArgs e)
    {
        if (sender is MediaElement player)
        {
            player.Stop();
            player.Position = TimeSpan.Zero;
        }

        _mediaPlaying = false;
        MediaViewerPlayPauseIcon.Data = VectorIcons.Play;
        if (ReferenceEquals(sender, _activeViewerPlayer))
        {
            _activeViewerPlayer = null;
            _mediaPositionTimer.Stop();
        }
    }

    private void OnMediaViewerMediaFailed(object sender, ExceptionRoutedEventArgs e)
    {
        if (DataContext is ChatViewModel model)
        {
            StopViewerPlayback();
            model.MarkMediaViewerPlaybackFailed();
        }
    }

    /// <summary>UI-028: превью черновика — скрытый MediaElement; смена
    /// источника или снятие флага останавливает звук детерминированно.</summary>
    private void ApplyVoicePreviewState(ChatViewModel model)
    {
        var path = model.VoicePreviewSource;
        if (path is null || !model.VoiceBarVisible)
        {
            StopVoicePreview();
            return;
        }

        var source = new Uri(path);
        if (VoicePreviewPlayer.Source != source)
        {
            try
            {
                VoicePreviewPlayer.Source = source;
            }
            catch (Exception)
            {
                StopVoicePreview();
                return;
            }
        }

        if (model.IsVoicePreviewPlaying)
        {
            VoicePreviewPlayer.Play();
        }
        else
        {
            VoicePreviewPlayer.Pause();
        }
    }

    private void StopVoicePreview()
    {
        try
        {
            VoicePreviewPlayer.Stop();
            VoicePreviewPlayer.Source = null;
        }
        catch (Exception)
        {
        }
    }

    private void OnVoicePreviewMediaEnded(object sender, RoutedEventArgs e)
    {
        VoicePreviewPlayer.Position = TimeSpan.Zero;
        (DataContext as ChatViewModel)?.NotifyVoicePreviewEnded();
    }

    private void OnVoicePreviewMediaFailed(object sender, ExceptionRoutedEventArgs e)
    {
        StopVoicePreview();
        (DataContext as ChatViewModel)?.NotifyVoicePreviewEnded();
    }

    // ── Инлайн-плеер аудио-вложений (WEB-28): один MediaElement на ленту,
    // тик позиции пишется в элемент VM, seek — по отпусканию на слайдере. ──
    private readonly DispatcherTimer _bubbleAudioTimer = new()
        { Interval = TimeSpan.FromMilliseconds(250) };

    /// <summary>WEB-79: слайдер в drag — тик не перезаписывает его позицию,
    /// иначе бегунок дёргается обратно под пальцем/курсором.</summary>
    private Slider? _bubbleSeekSlider;

    private void ApplyBubbleAudioState(ChatViewModel model)
    {
        var path = model.BubbleAudioSource;
        if (path is null)
        {
            StopBubbleAudioPlayback();
            return;
        }

        var source = new Uri(path);
        if (BubbleAudioPlayer.Source != source)
        {
            try
            {
                BubbleAudioPlayer.Source = source;
            }
            catch (Exception)
            {
                StopBubbleAudioPlayback();
                return;
            }
        }

        _bubbleAudioTimer.Tick -= OnBubbleAudioTimerTick;
        _bubbleAudioTimer.Tick += OnBubbleAudioTimerTick;

        if (model.IsBubbleAudioPlaying)
        {
            // Повторное нажатие Play после MediaEnded: позиция в конце —
            // крутим с начала, как повторный play в веб-плеере.
            if (BubbleAudioPlayer.NaturalDuration.HasTimeSpan
                && BubbleAudioPlayer.Position >= BubbleAudioPlayer.NaturalDuration.TimeSpan)
            {
                BubbleAudioPlayer.Position = TimeSpan.Zero;
            }
            BubbleAudioPlayer.Play();
            _bubbleAudioTimer.Start();
        }
        else
        {
            BubbleAudioPlayer.Pause();
            _bubbleAudioTimer.Stop();
            UpdateBubbleAudioProgress(model);
        }
    }

    private void OnBubbleAudioTimerTick(object? sender, EventArgs e)
    {
        if (DataContext is ChatViewModel model)
        {
            UpdateBubbleAudioProgress(model);
        }
    }

    private void UpdateBubbleAudioProgress(ChatViewModel model)
    {
        if (_bubbleSeekSlider is not null || model.BubbleAudioItem is not { } item)
        {
            return;
        }

        var duration = BubbleAudioPlayer.NaturalDuration.HasTimeSpan
            ? BubbleAudioPlayer.NaturalDuration.TimeSpan
            : TimeSpan.Zero;
        if (duration > TimeSpan.Zero)
        {
            var position = BubbleAudioPlayer.Position;
            item.AudioProgress = Math.Clamp(position / duration, 0, 1);
            item.AudioProgressText =
                $"{(int)position.TotalMinutes}:{position.Seconds:D2}";
        }
    }

    private void StopBubbleAudioPlayback()
    {
        _bubbleAudioTimer.Stop();
        _bubbleSeekSlider = null;
        try
        {
            BubbleAudioPlayer.Stop();
            BubbleAudioPlayer.Source = null;
        }
        catch (Exception)
        {
        }
    }

    private void OnBubbleAudioMediaEnded(object sender, RoutedEventArgs e)
    {
        _bubbleAudioTimer.Stop();
        (DataContext as ChatViewModel)?.NotifyBubbleAudioEnded();
    }

    private void OnBubbleAudioMediaFailed(object sender, ExceptionRoutedEventArgs e)
    {
        StopBubbleAudioPlayback();
        (DataContext as ChatViewModel)?.MarkBubbleAudioFailed();
    }

    private void OnBubbleAudioSeekDown(object sender, MouseButtonEventArgs e)
    {
        if (sender is Slider slider)
        {
            _bubbleSeekSlider = slider;
        }
    }

    private void OnBubbleAudioSeek(object sender, MouseButtonEventArgs e)
    {
        if (sender is Slider slider)
        {
            ApplyBubbleSeek(slider);
            if (DataContext is ChatViewModel model)
            {
                UpdateBubbleAudioProgress(model);
            }
        }
    }

    /// <summary>WEB-79: mouse-capture потерян посреди drag (Alt-Tab, отпускание
    /// за пределами) — завершаем seek позицией бегунка и отпускаем тик.</summary>
    private void OnBubbleAudioSeekLostCapture(object sender, MouseEventArgs e)
    {
        if (sender is Slider slider && ReferenceEquals(_bubbleSeekSlider, slider))
        {
            ApplyBubbleSeek(slider);
            if (DataContext is ChatViewModel model)
            {
                UpdateBubbleAudioProgress(model);
            }
        }
    }

    /// <summary>WEB-79: стрелки/Page на фокусированном слайдере — тот же seek,
    /// что и по мыши; дельта меньше шага тика игнорирует обратную запись.</summary>
    private void OnBubbleAudioPositionChanged(object sender, RoutedPropertyChangedEventArgs<double> e)
    {
        if (_bubbleSeekSlider is null
            && ReferenceEquals(Keyboard.FocusedElement, sender)
            && sender is Slider slider
            && DataContext is ChatViewModel model
            && ReferenceEquals(model.BubbleAudioItem, slider.Tag)
            && BubbleAudioPlayer.NaturalDuration.HasTimeSpan)
        {
            var duration = BubbleAudioPlayer.NaturalDuration.TimeSpan;
            if (Math.Abs(e.NewValue * duration.TotalSeconds
                         - BubbleAudioPlayer.Position.TotalSeconds) > 0.5)
            {
                BubbleAudioPlayer.Position = duration * e.NewValue;
                UpdateBubbleAudioProgress(model);
            }
        }
    }

    private void ApplyBubbleSeek(Slider slider)
    {
        _bubbleSeekSlider = null;
        if (DataContext is ChatViewModel model
            && ReferenceEquals(model.BubbleAudioItem, slider.Tag)
            && BubbleAudioPlayer.NaturalDuration.HasTimeSpan)
        {
            BubbleAudioPlayer.Position =
                BubbleAudioPlayer.NaturalDuration.TimeSpan * slider.Value;
        }
    }

    private void OnMediaViewerSeekDown(object sender, MouseButtonEventArgs e) =>
        _mediaSeeking = true;

    private void OnMediaViewerSeekUp(object sender, MouseButtonEventArgs e) =>
        ApplyViewerSeek();

    /// <summary>
    /// WEB-79: потеря mouse-capture (отпускание вне окна, Alt-Tab посреди drag)
    /// не оставляет плеер в режиме перемотки — применяем позицию и снимаем
    /// флаг, тик продолжает обновлять слайдер.
    /// </summary>
    private void OnMediaViewerSeekLostCapture(object sender, MouseEventArgs e)
    {
        if (_mediaSeeking)
        {
            ApplyViewerSeek();
        }
    }

    private void ApplyViewerSeek()
    {
        if (_activeViewerPlayer is { } player && player.NaturalDuration.HasTimeSpan)
        {
            player.Position = TimeSpan.FromSeconds(MediaViewerPosition.Value);
        }

        _mediaSeeking = false;
        if (_activeViewerPlayer is { } active)
        {
            UpdateMediaViewerTimeText(active);
        }
    }

    /// <summary>
    /// WEB-79: клавиатурная перемотка — стрелки/Page на фокусированном слайдере
    /// меняют Value без MouseUp; применяем позицию сразу, если дельта больше
    /// шага тика (запись тика реальной позиции seek не инициирует).
    /// </summary>
    private void OnMediaViewerPositionChanged(
        object sender, RoutedPropertyChangedEventArgs<double> e)
    {
        if (_mediaSeeking
            || !ReferenceEquals(Keyboard.FocusedElement, sender)
            || _activeViewerPlayer is not { } player
            || !player.NaturalDuration.HasTimeSpan
            || Math.Abs(e.NewValue - player.Position.TotalSeconds) <= 0.5)
        {
            return;
        }

        player.Position = TimeSpan.FromSeconds(e.NewValue);
        UpdateMediaViewerTimeText(player);
    }

    private void OnMediaPositionTick(object? sender, EventArgs e)
    {
        if (_activeViewerPlayer is not { } player || _mediaSeeking
            || !player.NaturalDuration.HasTimeSpan)
        {
            return;
        }

        MediaViewerPosition.Value = player.Position.TotalSeconds;
        UpdateMediaViewerTimeText(player);
    }

    private void UpdateMediaViewerTimeText(MediaElement player)
    {
        var position = player.Position;
        var duration = player.NaturalDuration.HasTimeSpan
            ? player.NaturalDuration.TimeSpan
            : TimeSpan.Zero;
        MediaViewerTimeText.Text =
            $"{FormatPlaybackTime(position)} / {FormatPlaybackTime(duration)}";
    }

    private static string FormatPlaybackTime(TimeSpan value) =>
        value.TotalHours >= 1
            ? value.ToString(@"h\:mm\:ss")
            : value.ToString(@"m\:ss");
}
