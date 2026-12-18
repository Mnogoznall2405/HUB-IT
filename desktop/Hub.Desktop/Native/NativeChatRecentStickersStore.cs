using System.IO;
using System.Text;
using System.Text.Json;
using Hub.Desktop.Configuration;

namespace Hub.Desktop.Native;

/// <summary>
/// «Недавние» стикеры (web `hubit.chat.recent-stickers.v1:&lt;userId&gt;` в
/// localStorage): id отправленных стикеров, новые в начале, без дублей,
/// максимум 24. Файл chat-recent-stickers.&lt;userId&gt;.json в каталоге
/// настроек, атомарная запись temp+move. В отличие от черновиков, при выходе
/// из сессии не удаляется — как и в вебе, где localStorage переживает logout.
/// </summary>
public interface INativeChatRecentStickersStore
{
    /// <summary>Id стикеров, новые первыми, уже после лимита.</summary>
    IReadOnlyList<string> Load();

    /// <summary>Полностью заменить список (порядок уже применён вызывающим).</summary>
    void Save(IReadOnlyList<string> stickerIds);
}

public sealed class NativeChatRecentStickersStore : INativeChatRecentStickersStore
{
    private const int SchemaVersion = 1;
    private const int MaximumFileBytes = 16 * 1024;

    /// <summary>Лимит из web TelegramStickersTab (RECENT_STICKERS_LIMIT).</summary>
    public const int MaxRecent = 24;

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower,
    };

    private readonly object _sync = new();
    private readonly long _userId;

    public NativeChatRecentStickersStore(long userId, string? directory = null)
    {
        _userId = userId;
        DirectoryPath = Path.GetFullPath(
            string.IsNullOrWhiteSpace(directory) ? DesktopPaths.Root : directory);
        FilePath = Path.Combine(
            DirectoryPath,
            string.Create(
                System.Globalization.CultureInfo.InvariantCulture,
                $"chat-recent-stickers.{userId}.json"));
    }

    public string DirectoryPath { get; }

    public string FilePath { get; }

    public IReadOnlyList<string> Load()
    {
        lock (_sync)
        {
            try
            {
                if (!File.Exists(FilePath))
                {
                    return [];
                }

                var info = new FileInfo(FilePath);
                if (info.Length is <= 0 or > MaximumFileBytes)
                {
                    return [];
                }

                var document = JsonSerializer.Deserialize<RecentStickersDocument>(
                    File.ReadAllText(FilePath, Encoding.UTF8), JsonOptions);
                if (document?.SchemaVersion != SchemaVersion || document.StickerIds is null)
                {
                    return [];
                }

                var seen = new HashSet<string>(StringComparer.Ordinal);
                var result = new List<string>(document.StickerIds.Count);
                foreach (var id in document.StickerIds)
                {
                    if (!string.IsNullOrWhiteSpace(id) && seen.Add(id))
                    {
                        result.Add(id);
                        if (result.Count >= MaxRecent)
                        {
                            break;
                        }
                    }
                }

                return result;
            }
            catch (Exception exception) when (
                exception is IOException or UnauthorizedAccessException or JsonException)
            {
                return [];
            }
        }
    }

    public void Save(IReadOnlyList<string> stickerIds)
    {
        ArgumentNullException.ThrowIfNull(stickerIds);
        lock (_sync)
        {
            try
            {
                Directory.CreateDirectory(DirectoryPath);
                var temporaryPath = FilePath + ".tmp";
                var document = new RecentStickersDocument(
                    SchemaVersion, stickerIds.Take(MaxRecent).ToArray());
                File.WriteAllText(
                    temporaryPath,
                    JsonSerializer.Serialize(document, JsonOptions),
                    new UTF8Encoding(false));
                File.Move(temporaryPath, FilePath, overwrite: true);
            }
            catch (Exception exception) when (
                exception is IOException or UnauthorizedAccessException)
            {
                // Best-effort, как localStorage в web: память в VM и так ведёт список.
            }
        }
    }

    private sealed record RecentStickersDocument(
        int SchemaVersion,
        IReadOnlyList<string>? StickerIds);

    /// <summary>Пользователь файла — для диагностики/тестов.</summary>
    internal long UserId => _userId;
}
