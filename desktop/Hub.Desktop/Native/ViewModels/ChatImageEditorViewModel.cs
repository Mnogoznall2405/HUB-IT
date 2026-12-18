using System.Windows.Media;
using System.Windows.Media.Imaging;
using Point = System.Windows.Point;
using Rect = System.Windows.Rect;

namespace Hub.Desktop.Native.ViewModels;

/// <summary>
/// Вью-модель редактора фото — зеркало web ChatImageEditorDialog:
/// инструменты crop/rotate/draw/text/blur, история undo/redo/reset (cap 50),
/// предпросмотр рецепта до 960px, экспорт «-edited» до 1920px без записи
/// поверх исходника. Черновые жесты (рамка кадрирования, линия штриха)
/// рисует представление — сюда приходят уже нормализованные 0..1 операции.
/// </summary>
public sealed class ChatImageEditorViewModel : ObservableObject
{
    public const string ToolCrop = "crop";
    public const string ToolDraw = "draw";
    public const string ToolText = "text";
    public const string ToolBlur = "blur";

    /// <summary>Палитра инструментов (web color input — свободный выбор;
    /// у нас компактный набор preset'ов, покрывающий сценарии разметки).</summary>
    public static readonly string[] PresetColors =
    [
        "#ffffff", "#111111", "#ef4444", "#f97316",
        "#eab308", "#22c55e", "#3b82f6", "#a855f7",
    ];

    private readonly string _sourcePath;
    private readonly BitmapSource _source;
    private readonly ChatImageEditEngine.Recipe _initialRecipe;
    private readonly List<ChatImageEditEngine.Recipe> _past = [];
    private readonly List<ChatImageEditEngine.Recipe> _future = [];
    private ChatImageEditEngine.Recipe _present = ChatImageEditEngine.Recipe.Empty;

    private string _activeTool = ToolCrop;
    private string _brushColor = "#ffffff";
    private double _brushSize = 2.2;
    private string _textValue = string.Empty;
    private ImageSource? _preview;
    private bool _isApplying;
    private string? _errorText;
    private bool _isDiscardConfirmOpen;

    /// <summary>Результат Apply: (path, fileName) нового файла или null при reset.</summary>
    public event Action<(string Path, string FileName)?>? Applied;
    public event Action? Cancelled;

    public ChatImageEditorViewModel(string sourcePath, BitmapSource source,
        ChatImageEditEngine.Recipe? initialRecipe = null)
    {
        _sourcePath = sourcePath;
        _source = source;
        _present = _initialRecipe = ChatImageEditEngine.Normalize(initialRecipe);

        SelectToolCommand = new NativeRelayCommand(
            param => ActiveTool = param as string ?? ToolCrop);
        SelectColorCommand = new NativeRelayCommand(
            param => BrushColor = param as string ?? _brushColor);
        RotateCommand = new NativeRelayCommand(
            _ => Commit(new ChatImageEditEngine.Operation("rotate", Turns: 1)),
            _ => CanInteract);
        UndoCommand = new NativeRelayCommand(_ => Undo(), _ => CanUndo);
        RedoCommand = new NativeRelayCommand(_ => Redo(), _ => CanRedo);
        ResetCommand = new NativeRelayCommand(_ => Reset(), _ => HasEdits);
        AddCenteredTextCommand = new NativeRelayCommand(
            _ => CommitTextCentered(), _ => HasTextValue && CanInteract);
        ApplyCommand = new NativeRelayCommand(_ => Apply(), _ => CanInteract);
        CancelCommand = new NativeRelayCommand(_ => RequestClose());
        DiscardChangesCommand = new NativeRelayCommand(_ =>
        {
            IsDiscardConfirmOpen = false;
            Cancelled?.Invoke();
        });
        KeepEditingCommand = new NativeRelayCommand(_ => IsDiscardConfirmOpen = false);

        RefreshPreview();
    }

    public NativeRelayCommand SelectToolCommand { get; }
    public NativeRelayCommand SelectColorCommand { get; }
    public NativeRelayCommand RotateCommand { get; }
    public NativeRelayCommand UndoCommand { get; }
    public NativeRelayCommand RedoCommand { get; }
    public NativeRelayCommand ResetCommand { get; }
    public NativeRelayCommand AddCenteredTextCommand { get; }
    public NativeRelayCommand ApplyCommand { get; }
    public NativeRelayCommand CancelCommand { get; }
    public NativeRelayCommand DiscardChangesCommand { get; }
    public NativeRelayCommand KeepEditingCommand { get; }

    public string ActiveTool
    {
        get => _activeTool;
        set
        {
            // RadioButton при снятии отдаёт null — инструмент остаётся
            // активным до выбора другого (web setTool не имеет «none»).
            if (value is null)
            {
                return;
            }
            if (SetProperty(ref _activeTool, value))
            {
                OnPropertyChanged(nameof(ToolHelpText));
                OnPropertyChanged(nameof(IsBrushTool));
                OnPropertyChanged(nameof(IsTextTool));
                OnPropertyChanged(nameof(ShowColorPicker));
                OnPropertyChanged(nameof(ShowSizeSlider));
                OnPropertyChanged(nameof(BrushSizeMaximum));
                OnPropertyChanged(nameof(SizeSliderLabel));
            }
        }
    }

    public string BrushColor
    {
        get => _brushColor;
        set => SetProperty(ref _brushColor, value);
    }

    /// <summary>Позиция слайдера как в web: draw/blur 1–8 (size=/100),
    /// text 1–5 (size=/40). Дефолт 2.2.</summary>
    public double BrushSize
    {
        get => _brushSize;
        set => SetProperty(ref _brushSize, Math.Clamp(value, 1, 8));
    }

    public double BrushSizeMaximum => IsTextTool ? 5 : 8;

    public string SizeSliderLabel => IsTextTool ? "Размер текста" : "Толщина инструмента";

    public string TextValue
    {
        get => _textValue;
        set
        {
            var trimmed = value.Length > 500 ? value[..500] : value;
            if (SetProperty(ref _textValue, trimmed))
            {
                AddCenteredTextCommand.RaiseCanExecuteChanged();
            }
        }
    }

    public bool HasTextValue => !string.IsNullOrWhiteSpace(_textValue);

    public bool IsBrushTool => _activeTool is ToolDraw or ToolBlur;
    public bool IsTextTool => _activeTool == ToolText;
    public bool IsCropTool => _activeTool == ToolCrop;
    public bool ShowColorPicker => _activeTool is ToolDraw or ToolText;
    public bool ShowSizeSlider => _activeTool is ToolDraw or ToolBlur or ToolText;

    public string ToolHelpText => _activeTool switch
    {
        ToolCrop => "Проведите по фото, чтобы выделить новую область.",
        ToolDraw => "Рисуйте по фото мышью или пальцем.",
        ToolText => "Введите текст и нажмите на фото или добавьте его по центру.",
        ToolBlur => "Проведите по участкам, которые нужно скрыть.",
        _ => string.Empty,
    };

    public ImageSource? Preview
    {
        get => _preview;
        private set => SetProperty(ref _preview, value);
    }

    public bool HasEdits => _present.HasEdits;
    public bool CanUndo => _past.Count > 0 && !_isApplying;
    public bool CanRedo => _future.Count > 0 && !_isApplying;
    public bool IsApplying => _isApplying;
    public bool CanInteract => !_isApplying;

    /// <summary>web dirty: текущий рецепт отличается от входного.</summary>
    public bool IsDirty => !RecipeEquals(_present, _initialRecipe);

    public bool IsDiscardConfirmOpen
    {
        get => _isDiscardConfirmOpen;
        private set => SetProperty(ref _isDiscardConfirmOpen, value);
    }

    public string? ErrorText
    {
        get => _errorText;
        private set
        {
            if (SetProperty(ref _errorText, value))
            {
                OnPropertyChanged(nameof(HasError));
            }
        }
    }

    public bool HasError => !string.IsNullOrEmpty(_errorText);

    /// <summary>Клик по крестику/«Отмена»/Escape: при несохранённых правках —
    /// подтверждение «Не сохранять изменения?» (web discard dialog).</summary>
    public void RequestClose()
    {
        if (_isApplying)
        {
            return;
        }
        if (IsDirty)
        {
            IsDiscardConfirmOpen = true;
            return;
        }
        Cancelled?.Invoke();
    }

    // ---- Коммиты операций из представления (координаты нормализованы 0..1) ----

    public void CommitCrop(Rect normalizedRect)
    {
        Commit(new ChatImageEditEngine.Operation(
            "crop",
            X: normalizedRect.X, Y: normalizedRect.Y,
            Width: normalizedRect.Width, Height: normalizedRect.Height));
    }

    public void CommitStroke(IReadOnlyList<Point> normalizedPoints, bool isBlur)
    {
        var points = normalizedPoints
            .Select(p => new ChatImageEditEngine.EditPoint(p.X, p.Y))
            .ToList();
        Commit(new ChatImageEditEngine.Operation(
            isBlur ? "blur" : "draw",
            Points: points,
            Size: _brushSize / 100.0,
            Color: isBlur ? null : _brushColor));
    }

    public void CommitText(Point normalizedAnchor)
    {
        var text = _textValue.Trim();
        if (text.Length == 0)
        {
            return;
        }
        Commit(new ChatImageEditEngine.Operation(
            "text",
            X: normalizedAnchor.X, Y: normalizedAnchor.Y,
            Text: text, Color: _brushColor, Size: _brushSize / 40.0));
    }

    public void CommitTextCentered() => CommitText(new Point(0.5, 0.5));

    public void Commit(ChatImageEditEngine.Operation operation)
    {
        if (_isApplying)
        {
            return;
        }
        var next = ChatImageEditEngine.Append(_present, operation);
        if (RecipeEquals(next, _present))
        {
            return;
        }
        _past.Add(_present);
        if (_past.Count > 50)
        {
            _past.RemoveAt(0);
        }
        _present = next;
        _future.Clear();
        OnRecipeChanged();
    }

    public void Undo()
    {
        if (_past.Count == 0 || _isApplying)
        {
            return;
        }
        _future.Insert(0, _present);
        if (_future.Count > 50)
        {
            _future.RemoveAt(_future.Count - 1);
        }
        _present = _past[^1];
        _past.RemoveAt(_past.Count - 1);
        OnRecipeChanged();
    }

    public void Redo()
    {
        if (_future.Count == 0 || _isApplying)
        {
            return;
        }
        _past.Add(_present);
        if (_past.Count > 50)
        {
            _past.RemoveAt(0);
        }
        _present = _future[0];
        _future.RemoveAt(0);
        OnRecipeChanged();
    }

    /// <summary>web reset: рецепт → пустой, но проходит через историю (undo-абельно).</summary>
    public void Reset()
    {
        if (!HasEdits || _isApplying)
        {
            return;
        }
        _past.Add(_present);
        _present = ChatImageEditEngine.Recipe.Empty;
        _future.Clear();
        OnRecipeChanged();
    }

    /// <summary>web apply: без правок — reset=true (восстановить исходный файл),
    /// с правками — экспорт «-edited» в temp. Исходник не перезаписывается.</summary>
    public void Apply()
    {
        if (_isApplying)
        {
            return;
        }
        if (!HasEdits)
        {
            Applied?.Invoke(null);
            return;
        }
        _isApplying = true;
        NotifyHistoryState();
        ErrorText = null;
        try
        {
            var (path, fileName) = ChatImageEditEngine.ExportEditedFile(_sourcePath, _present);
            Applied?.Invoke((path, fileName));
        }
        catch (Exception)
        {
            ErrorText = "Не удалось сохранить изменения. Исходное фото не изменено.";
        }
        finally
        {
            _isApplying = false;
            NotifyHistoryState();
        }
    }

    private void OnRecipeChanged()
    {
        RefreshPreview();
        NotifyHistoryState();
    }

    private void NotifyHistoryState()
    {
        OnPropertyChanged(nameof(HasEdits));
        OnPropertyChanged(nameof(CanUndo));
        OnPropertyChanged(nameof(CanRedo));
        OnPropertyChanged(nameof(IsDirty));
        OnPropertyChanged(nameof(IsApplying));
        OnPropertyChanged(nameof(CanInteract));
        RotateCommand.RaiseCanExecuteChanged();
        UndoCommand.RaiseCanExecuteChanged();
        RedoCommand.RaiseCanExecuteChanged();
        ResetCommand.RaiseCanExecuteChanged();
        ApplyCommand.RaiseCanExecuteChanged();
        AddCenteredTextCommand.RaiseCanExecuteChanged();
    }

    private void RefreshPreview()
    {
        try
        {
            Preview = ChatImageEditEngine.Render(
                _source, _present, ChatImageEditEngine.PreviewMaxDimension);
        }
        catch (Exception)
        {
            ErrorText = "Не удалось обновить предпросмотр изображения.";
        }
    }

    private static bool RecipeEquals(
        ChatImageEditEngine.Recipe left, ChatImageEditEngine.Recipe right)
        => left.Operations.SequenceEqual(right.Operations);
}
