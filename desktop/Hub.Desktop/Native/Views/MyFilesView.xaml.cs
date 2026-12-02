using System.Collections.Generic;
using System.ComponentModel;
using System.Windows;
using System.Windows.Media;
using System.Windows.Threading;
using Hub.Desktop.Native.ViewModels;
using Button = System.Windows.Controls.Button;
using IInputElement = System.Windows.IInputElement;
using KeyEventArgs = System.Windows.Input.KeyEventArgs;
using Keyboard = System.Windows.Input.Keyboard;
using MessageBox = System.Windows.MessageBox;
using MessageBoxButton = System.Windows.MessageBoxButton;
using MessageBoxImage = System.Windows.MessageBoxImage;
using RadioButton = System.Windows.Controls.RadioButton;
using UserControl = System.Windows.Controls.UserControl;

namespace Hub.Desktop.Native.Views;

/// <summary>Страница «Мои файлы»: диски/библиотеки слева, содержимое и действия справа.</summary>
public partial class MyFilesView : UserControl
{
    private MyFilesViewModel? _observedViewModel;
    private IInputElement? _focusBeforeUploadDialog;

    public MyFilesView()
    {
        InitializeComponent();
        NativeThemeManager.EnsureFallbackPalette(this);
        // Швы выбора файла и подтверждения удаления живут в code-behind (UI-зависимость).
        DataContextChanged += (_, _) =>
        {
            if (_observedViewModel is not null)
            {
                _observedViewModel.PropertyChanged -= ViewModel_PropertyChanged;
                _observedViewModel = null;
            }

            if (DataContext is MyFilesViewModel viewModel)
            {
                viewModel.FilePicker = PickUploadFiles;
                viewModel.ConfirmDelete = ConfirmDelete;
                viewModel.PropertyChanged += ViewModel_PropertyChanged;
                _observedViewModel = viewModel;
            }
        };
    }

    /// <summary>Модальный overlay получает фокус при открытии и возвращает его при закрытии.</summary>
    private void ViewModel_PropertyChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName != nameof(MyFilesViewModel.IsUploadDialogOpen)
            || DataContext is not MyFilesViewModel viewModel)
        {
            return;
        }

        if (viewModel.IsUploadDialogOpen)
        {
            _focusBeforeUploadDialog = Keyboard.FocusedElement;
            Dispatcher.BeginInvoke(
                DispatcherPriority.Loaded,
                new Action(() => FocusUploadDialog(viewModel)));
            return;
        }

        if (UploadDialogOverlay.IsKeyboardFocusWithin
            && _focusBeforeUploadDialog is UIElement previous)
        {
            previous.Focus();
        }

        _focusBeforeUploadDialog = null;
    }

    private void FocusUploadDialog(MyFilesViewModel viewModel)
    {
        if (!ReferenceEquals(DataContext, viewModel) || !viewModel.IsUploadDialogOpen)
        {
            return;
        }

        // Основной выбор диалога — срок хранения. В библиотеке сегменты скрыты,
        // поэтому безопасным первым фокусом остаётся явная «Отмена».
        var firstRetention = FindVisualChild<RadioButton>(RetentionOptionsControl);
        if (firstRetention is { IsVisible: true } && firstRetention.Focus())
        {
            return;
        }

        UploadCancelButton.Focus();
    }

    private static T? FindVisualChild<T>(DependencyObject parent)
        where T : DependencyObject
    {
        for (var index = 0; index < VisualTreeHelper.GetChildrenCount(parent); index++)
        {
            var child = VisualTreeHelper.GetChild(parent, index);
            if (child is T match)
            {
                return match;
            }

            var nested = FindVisualChild<T>(child);
            if (nested is not null)
            {
                return nested;
            }
        }

        return null;
    }

    /// <summary>OpenFileDialog для загрузки — паттерн композера почты (Multiselect, owner-окно).</summary>
    private IReadOnlyList<string> PickUploadFiles()
    {
        var dialog = new Microsoft.Win32.OpenFileDialog
        {
            Multiselect = true,
            Title = "Загрузить файлы",
        };
        var owner = Window.GetWindow(this);
        return dialog.ShowDialog(owner) == true ? dialog.FileNames : [];
    }

    /// <summary>Подтверждение удаления перед backend-вызовом (в корзину).</summary>
    private bool ConfirmDelete(string prompt)
    {
        var owner = Window.GetWindow(this);
        return MessageBox.Show(
            owner,
            prompt,
            "Удаление",
            MessageBoxButton.YesNo,
            MessageBoxImage.Warning) == MessageBoxResult.Yes;
    }

    /// <summary>Escape закрывает overlay загрузки независимо от того, где фокус.</summary>
    private void Root_PreviewKeyDown(object sender, KeyEventArgs e)
    {
        if (e.Key != System.Windows.Input.Key.Escape
            || DataContext is not MyFilesViewModel viewModel
            || viewModel.UploadDialog is null)
        {
            return;
        }

        viewModel.UploadDialog.CloseCommand.Execute(null);
        e.Handled = true;
    }

    /// <summary>Enter — подтвердить имя, Esc — отменить редактирование.</summary>
    private void NameEditorInput_KeyDown(object sender, KeyEventArgs e)
    {
        if (DataContext is not MyFilesViewModel viewModel)
        {
            return;
        }

        if (e.Key == System.Windows.Input.Key.Enter)
        {
            viewModel.ConfirmNameEditorCommand.Execute(null);
            e.Handled = true;
        }
        else if (e.Key == System.Windows.Input.Key.Escape)
        {
            viewModel.CancelNameEditorCommand.Execute(null);
            e.Handled = true;
        }
    }
}
