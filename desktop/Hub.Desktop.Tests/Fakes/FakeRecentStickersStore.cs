using Hub.Desktop.Native;

namespace Hub.Desktop.Tests.Fakes;

/// <summary>
/// In-memory INativeChatRecentStickersStore: тесты VM проверяют Save-вызовы
/// и подсовывают начальный список через StoredIds без реального диска.
/// </summary>
public sealed class FakeRecentStickersStore : INativeChatRecentStickersStore
{
    /// <summary>Начальное содержимое, возвращаемое Load().</summary>
    public List<string> StoredIds { get; } = [];

    /// <summary>История записей — проверка порядка и дедупа.</summary>
    public List<IReadOnlyList<string>> SaveCalls { get; } = [];

    public IReadOnlyList<string> Load() => StoredIds.ToArray();

    public void Save(IReadOnlyList<string> stickerIds)
    {
        var snapshot = stickerIds.ToArray();
        SaveCalls.Add(snapshot);
        StoredIds.Clear();
        StoredIds.AddRange(snapshot);
    }
}
