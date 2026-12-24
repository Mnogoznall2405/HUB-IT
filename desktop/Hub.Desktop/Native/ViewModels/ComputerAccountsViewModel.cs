using System.Globalization;
using Hub.Desktop.Native.Api;

namespace Hub.Desktop.Native.ViewModels;

/// <summary>Одна учётная запись в сводке карточки — как AccountRow в AccountPolicyPanel.jsx.</summary>
public sealed class ComputerAccountItemViewModel
{
    public ComputerAccountItemViewModel(HubWindowsAccount account, bool extended)
    {
        ArgumentNullException.ThrowIfNull(account);
        var local = string.Equals(account.Kind, "local", StringComparison.Ordinal);
        var domain = string.Equals(account.Kind, "domain", StringComparison.Ordinal);
        IsLocal = local;
        Title = string.IsNullOrWhiteSpace(account.Name) ? "Учётная запись" : account.Name!.Trim();
        SubtitleText = string.Join(
            " · ",
            new[]
            {
                local ? "Локальная" : domain ? "Доменный профиль" : null,
                account.DirectAdmin == true ? "администратор" : null,
            }.Where(part => !string.IsNullOrWhiteSpace(part)));
        var active = local && account.Enabled == true;
        var locked = local && account.Locked == true;
        StateText = !local
            ? string.Empty
            : locked
                ? "Заблокирована"
                : account.Enabled == false
                    ? "Отключена"
                    : active
                        ? "Активна"
                        : "Нет данных";
        // Никогда не трактуем «нет данных» как «пароль необязателен» — как в веб-панели.
        RuleText = domain
            ? "Политика домена"
            : account.PasswordRequired == false
                ? "Пароль необязателен"
                : account.PasswordRequired == true
                    ? "Пароль обязателен"
                    : "Требование неизвестно";
        if (local && account.PasswordExpires == false)
        {
            RuleText += " · бессрочный";
        }

        PasswordChangeText = local
            ? $"Смена пароля: {ComputerCatalog.FormatTimestamp(account.PasswordLastSet)}"
            : "Не применимо";
        MissingChangeDate = active && account.PasswordLastSet is null or <= 0;

        var lines = new List<string>
        {
            Fact("Администратор напрямую", Answer(account.DirectAdmin)),
        };
        if (local)
        {
            var lifetime = account.PasswordExpires == false
                ? "Бессрочный"
                : account.PasswordExpiresAt is > 0
                    ? ComputerCatalog.FormatTimestamp(account.PasswordExpiresAt)
                    : account.PasswordExpires == true
                        ? "Ограничен"
                        : "Нет данных";
            lines.Add(Fact("Включена", Answer(account.Enabled)));
            lines.Add(Fact("Требование пароля", Answer(account.PasswordRequired)));
            lines.Add(Fact("Непустой пароль", "Не проверялся"));
            lines.Add(Fact("Последняя смена", ComputerCatalog.FormatTimestamp(account.PasswordLastSet)));
            lines.Add(Fact("Срок действия пароля", lifetime));
        }
        else
        {
            lines.Add(Fact("Политика домена", "Нет данных"));
        }

        if (extended)
        {
            lines.Add(Fact("Использование профиля", ComputerCatalog.FormatTimestamp(account.ProfileUsedAt)));
        }

        if (local && extended)
        {
            lines.Add(Fact("Создана · 4720", ComputerCatalog.FormatTimestamp(account.CreatedAt)));
            lines.Add(Fact("Последний вход", ComputerCatalog.FormatTimestamp(account.LastLogonAt)));
            lines.Add(Fact("Заблокирована", Answer(account.Locked)));
            lines.Add(Fact("Может менять пароль", Answer(account.MayChangePassword)));
            lines.Add(Fact("Смена доступна с", ComputerCatalog.FormatTimestamp(account.PasswordChangeableAt)));
            lines.Add(Fact("Запись действует до", ComputerCatalog.FormatTimestamp(account.AccountExpiresAt)));
            var changes = account.AccountChanges?.Take(5).ToList() ?? [];
            lines.Add(Fact(
                "Изменения записи · 4738",
                changes.Count > 0
                    ? string.Join(" · ", changes.Select(c => ComputerCatalog.FormatTimestamp(c)))
                    : "Нет данных"));
        }

        _enabled = account.Enabled;
        _directAdmin = account.DirectAdmin;

        DetailsText = string.Join('\n', lines);
    }

    public string Title { get; }
    public string SubtitleText { get; }
    public string StateText { get; }
    /// <summary>Сводная строка без пустых сегментов — у доменных записей нет разделителей подряд.</summary>
    public string SummaryText => string.Join(
        " · ",
        new[] { SubtitleText, StateText, RuleText, PasswordChangeText }
            .Where(part => !string.IsNullOrWhiteSpace(part)));
    public string RuleText { get; }
    public string PasswordChangeText { get; }
    public bool MissingChangeDate { get; }
    public string DetailsText { get; }
    public bool IsLocal { get; }
    public bool IsActive => IsLocal && _enabled == true;
    public bool IsDisabled => IsLocal && _enabled == false;
    public bool IsDirectAdmin => _directAdmin == true;

    private readonly bool? _enabled;
    private readonly bool? _directAdmin;

    private static string Fact(string label, string value) => $"{label}: {value}";

    internal static string Answer(bool? value)
        => value == true ? "Да" : value == false ? "Нет" : "Нет данных";
}

/// <summary>
/// Секция «Учётные записи» карточки ПК — зеркало AccountPolicyPanel.jsx:
/// поиск по имени, фильтры (активные/отключены/администраторы/без даты смены),
/// политика паролей и журналы. Пароли и сырые данные не показываются никогда.
/// </summary>
public sealed class ComputerAccountsViewModel : ObservableObject
{
    /// <summary>«Все» — первый пункт фильтра (совпадение по умолчанию).</summary>
    internal static readonly ComputerStatusFilterItem AllAccounts = new(null, "Все");

    private readonly HubWindowsAccounts? _report;
    private readonly bool _skipped;
    private readonly List<ComputerAccountItemViewModel> _all = [];
    private string _search = string.Empty;
    private ComputerStatusFilterItem _selectedFilter = AllAccounts;

    public ComputerAccountsViewModel(HubWindowsAccounts? report, bool skipped)
    {
        _report = report;
        _skipped = skipped;
        var extended = report?.Policy is not null;
        foreach (var account in report?.Items ?? [])
        {
            _all.Add(new ComputerAccountItemViewModel(account, extended));
        }

        PolicyText = BuildPolicyText();
    }

    /// <summary>Фильтры строк отчёта — labels из AccountPolicyPanel.jsx.</summary>
    public IReadOnlyList<ComputerStatusFilterItem> Filters { get; } =
    [
        AllAccounts,
        new("active", "Активные"),
        new("disabled", "Отключены"),
        new("admin", "Администраторы"),
        new("no_date", "Без даты смены"),
    ];

    /// <summary>Поиск по имени учётной записи (case-insensitive contains, как в вебе).</summary>
    public string Search
    {
        get => _search;
        set
        {
            if (SetProperty(ref _search, value ?? string.Empty))
            {
                OnPropertyChanged(nameof(Visible));
                OnPropertyChanged(nameof(StatusText));
                OnPropertyChanged(nameof(HasNoMatches));
            }
        }
    }

    public ComputerStatusFilterItem SelectedFilter
    {
        get => _selectedFilter;
        set
        {
            if (SetProperty(ref _selectedFilter, value ?? AllAccounts))
            {
                OnPropertyChanged(nameof(Visible));
                OnPropertyChanged(nameof(StatusText));
                OnPropertyChanged(nameof(HasNoMatches));
            }
        }
    }

    /// <summary>Записи, прошедшие фильтр и поиск.</summary>
    public IReadOnlyList<ComputerAccountItemViewModel> Visible
    {
        get
        {
            var needle = _search.Trim();
            return _all
                .Where(item => MatchesFilter(item) && MatchesSearch(item, needle))
                .ToList();
        }
    }

    /// <summary>Сводный статус секции: пропуск сбора, частичный отчёт, пусто или счётчик.</summary>
    public string StatusText => BuildStatusText();

    /// <summary>Форматированные правила политики паролей и журналы LAPS/4739.</summary>
    public string PolicyText { get; }

    public bool HasPolicy => _report?.Policy is not null;

    /// <summary>Есть записи в отчёте (непустой items).</summary>
    public bool HasAccounts => _report?.Items is { Count: > 0 };

    /// <summary>Записи есть, но фильтр/поиск ничего не оставил — «Нет совпадений».</summary>
    public bool HasNoMatches => HasAccounts && Visible.Count == 0;

    public int TotalCount => _all.Count;

    private bool MatchesFilter(ComputerAccountItemViewModel item)
        => _selectedFilter.Value switch
        {
            null => true,
            "active" => item.IsActive,
            "disabled" => item.IsDisabled,
            "admin" => item.IsDirectAdmin,
            "no_date" => item.MissingChangeDate && item.IsActive,
            _ => true,
        };

    private static bool MatchesSearch(ComputerAccountItemViewModel item, string needle)
        => needle.Length == 0
            || item.Title.Contains(needle, StringComparison.OrdinalIgnoreCase);

    private string BuildStatusText()
    {
        var parts = new List<string>();
        if (_report?.Items is null)
        {
            parts.Add(_skipped
                ? "Полный отчёт сохранён, но агент не смог собрать сведения об учётных записях."
                : "В полном отчёте нет сведений об учётных записях. Проверьте версию агента (1.4.45 или новее) и настройки проверки безопасности.");
            return string.Join(' ', parts);
        }

        if (_report.Partial)
        {
            parts.Add("Часть сведений получить не удалось.");
        }

        if (_all.Count == 0)
        {
            parts.Add("Учётных записей не найдено.");
        }
        else
        {
            if (_report.Policy is null)
            {
                parts.Add("Для истории и правил ПК нужен полный отчёт агента 1.4.46 или новее.");
            }

            parts.Add($"Показано: {Visible.Count} из {_all.Count}");
        }

        return string.Join(' ', parts);
    }

    private string BuildPolicyText()
    {
        var policy = _report?.Policy;
        if (policy is null)
        {
            return string.Empty;
        }

        var changes = policy.PasswordChanges?.Take(10).ToList() ?? [];
        var cycle = policy.LapsCycleOk == true ? "Успешно" : policy.LapsCycleOk == false ? "Ошибка" : "Нет данных";
        var lines = new List<string>
        {
            Fact("Минимальная длина", Numeric(policy.MinLength, " симв.")),
            Fact("Сложность", ComputerAccountItemViewModel.Answer(policy.Complexity)),
            Fact("Срок", policy.MaxAgeDays == 0 ? "Без ограничения" : Numeric(policy.MaxAgeDays, " дн.")),
            Fact("Автовход", ComputerAccountItemViewModel.Answer(policy.AutoLogon)),
            Fact("В домене Windows", ComputerAccountItemViewModel.Answer(policy.DomainJoined)),
            Fact("Минимальный срок", Numeric(policy.MinAgeDays, " дн.")),
            Fact("История паролей", Numeric(policy.HistoryLength)),
            Fact(
                "Порог блокировки",
                policy.LockoutThreshold == 0 ? "Отключён" : Numeric(policy.LockoutThreshold, " попыток")),
        };
        if (policy.LockoutThreshold is > 0)
        {
            lines.Add(Fact(
                "Время блокировки",
                policy.LockoutMinutes == 0 ? "До разблокировки" : Numeric(policy.LockoutMinutes, " мин.")));
            lines.Add(Fact("Сброс счётчика", Numeric(policy.ResetMinutes, " мин.")));
        }

        lines.Add(Fact(
            "Последнее событие в журнале",
            changes.Count > 0 ? ComputerCatalog.FormatTimestamp(changes[0].At) : "Нет данных"));
        lines.Add(Fact(
            "Последний цикл LAPS",
            policy.LapsCycleAt is > 0
                ? $"{cycle} · {ComputerCatalog.FormatTimestamp(policy.LapsCycleAt)}"
                : "Нет данных"));
        lines.Add(Fact("Последняя смена через LAPS", ComputerCatalog.FormatTimestamp(policy.LapsRotationAt)));
        lines.Add(policy.LapsLog != "read"
            ? "Журнал LAPS недоступен."
            : "Успешный цикл LAPS не подтверждает смену пароля.");
        lines.Add("Автовход не означает, что пароль пустой.");

        var journalNote = policy.SecurityLog switch
        {
            "unavailable" => "Журнал безопасности недоступен.",
            "limited" => "Проверена только часть журнала.",
            _ => changes.Count == 0 ? "В доступном журнале изменений не найдено." : null,
        };
        if (!string.IsNullOrEmpty(journalNote))
        {
            lines.Add(journalNote);
        }

        if (changes.Count > 0)
        {
            lines.Add("Изменения правил паролей · 4739:");
            foreach (var change in changes)
            {
                var fields = (change.Fields ?? [])
                    .Select(MapPolicyField)
                    .Where(label => label.Length > 0);
                lines.Add($"  {ComputerCatalog.FormatTimestamp(change.At)} — {string.Join(", ", fields)}");
            }
        }

        lines.Add("Показано до 10 последних событий. Это не обязательно дата введения политики.");
        return string.Join('\n', lines);
    }

    private static string MapPolicyField(string? key) => key switch
    {
        "MinPasswordLength" => "Минимальная длина",
        "PasswordProperties" => "Свойства пароля",
        "MinPasswordAge" => "Минимальный срок",
        "MaxPasswordAge" => "Максимальный срок",
        "PasswordHistoryLength" => "История паролей",
        _ => string.Empty,
    };

    private static string Fact(string label, string value) => $"{label}: {value}";

    /// <summary>numeric() из веб-панели: 0 — валидное значение, null/отрицательное — «Нет данных».</summary>
    private static string Numeric(int? value, string unit = "")
        => value is >= 0
            ? $"{value.Value.ToString(CultureInfo.InvariantCulture)}{unit}"
            : "Нет данных";
}
