using System.Globalization;
using System.IO;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using Hub.Desktop.Native.Api;

namespace Hub.Desktop.Native;

/// <summary>
/// Общий загрузчик картинок с Bearer-авторизацией: качает байты через
/// IHubApiClient.DownloadImageAsync, декодирует в замороженный BitmapImage
/// (безопасен на любом потоке) и кэширует результат. LRU-кэш ограничен,
/// параллельные запросы одного ключа дедуплицируются — один сетевой вызов.
/// Ошибки (404, сеть, битый контент) не поднимаются в UI: возвращаем null,
/// представление остаётся на инициалах/иконке.
/// </summary>
public sealed class AuthImageLoader
{
    /// <summary>Верх кэша: самые давно неиспользуемые записи вытесняются.</summary>
    public const int DefaultCapacity = 200;

    private readonly IHubApiClient _api;
    private readonly int _capacity;
    private readonly object _gate = new();
    private readonly LinkedList<string> _lru = new();
    private readonly Dictionary<string, CacheEntry> _entries = new(StringComparer.Ordinal);

    private sealed class CacheEntry
    {
        public required LinkedListNode<string> Node { get; init; }
        public required Task<BitmapSource?> ImageTask { get; init; }
    }

    public AuthImageLoader(IHubApiClient api, int capacity = DefaultCapacity)
    {
        _api = api ?? throw new ArgumentNullException(nameof(api));
        _capacity = Math.Max(1, capacity);
    }

    /// <summary>Число записей в кэше — для диагностики и тестов.</summary>
    public int CachedCount
    {
        get
        {
            lock (_gate)
            {
                return _entries.Count;
            }
        }
    }

    /// <summary>
    /// Загрузить картинку по пути/URL. decodePixelWidth &gt; 0 — даунскейл при
    /// декоде (превью галереи чата ~256); ширина входит в ключ кэша.
    /// Пустой путь → null без запроса.
    /// </summary>
    public Task<BitmapSource?> LoadAsync(
        string? uriOrPath,
        int decodePixelWidth = 0,
        CancellationToken cancellationToken = default)
    {
        var path = (uriOrPath ?? string.Empty).Trim();
        if (path.Length == 0)
        {
            return Task.FromResult<BitmapSource?>(null);
        }

        var key = decodePixelWidth > 0
            ? decodePixelWidth.ToString(CultureInfo.InvariantCulture) + "|" + path
            : path;
        lock (_gate)
        {
            if (_entries.TryGetValue(key, out var hit))
            {
                Touch(hit);
                return hit.ImageTask;
            }

            // Задача кладётся в кэш до первого await: повторный запрос ключа
            // (в т.ч. параллельный) ждёт тот же самый сетевой вызов.
            var task = LoadCoreAsync(path, decodePixelWidth, cancellationToken);
            var node = _lru.AddLast(key);
            _entries.Add(key, new CacheEntry { Node = node, ImageTask = task });
            while (_lru.Count > _capacity)
            {
                var eldest = _lru.First!;
                _lru.RemoveFirst();
                _entries.Remove(eldest.Value);
            }

            return task;
        }
    }

    /// <summary>Сброс кэша целиком — logout/смена пользователя (чужие фото не остаются).</summary>
    public void Clear()
    {
        lock (_gate)
        {
            _lru.Clear();
            _entries.Clear();
        }
    }

    /// <summary>Свежесть записи: попадание поднимает её над чередой вытеснения.</summary>
    private void Touch(CacheEntry entry)
    {
        _lru.Remove(entry.Node);
        _lru.AddLast(entry.Node);
    }

    private async Task<BitmapSource?> LoadCoreAsync(
        string path,
        int decodePixelWidth,
        CancellationToken cancellationToken)
    {
        try
        {
            var bytes = await _api.DownloadImageAsync(path, cancellationToken);
            if (bytes is not { Length: > 0 })
            {
                return null;
            }

            return DecodeImage(bytes, decodePixelWidth);
        }
        catch
        {
            // 404/сеть/отмена — без фото: UI показывает инициалы или иконку.
            return null;
        }
    }

    /// <summary>
    /// Байты → BitmapSource: OnLoad читает поток целиком в EndInit (stream можно
    /// сразу закрыть), Freeze делает результат пригодным для любого потока.
    /// WEB-72: BitmapImage игнорирует EXIF-ориентацию JPEG/TIFF (браузер и web-
    /// чат применяют её при рендере) — поворот из тега 274 применяем сами,
    /// иначе фото с камеры ложится набок.
    /// </summary>
    private static BitmapSource? DecodeImage(byte[] bytes, int decodePixelWidth)
    {
        try
        {
            var image = new BitmapImage();
            using (var stream = new MemoryStream(bytes, writable: false))
            {
                image.BeginInit();
                image.CacheOption = BitmapCacheOption.OnLoad;
                if (decodePixelWidth > 0)
                {
                    image.DecodePixelWidth = decodePixelWidth;
                }

                image.StreamSource = stream;
                image.EndInit();
            }

            var source = (BitmapSource)ApplyExifOrientation(image, bytes);
            source.Freeze();
            return source;
        }
        catch
        {
            return null;
        }
    }

    /// <summary>
    /// EXIF orientation (тег 274) → TransformedBitmap: зеркало для {2,4,5,7},
    /// затем поворот (3/4 → 180°, 5/8 → 270°, 6/7 → 90°) — стандартная
    /// раскладка flip-then-rotate, как её применяют браузеры.
    /// </summary>
    private static BitmapSource ApplyExifOrientation(BitmapImage image, byte[] bytes)
    {
        ushort? orientation = null;
        try
        {
            // Метаданные читаем отдельным проходом декодера (только заголовки):
            // у BitmapImage, созданного руками, Metadata не заполнена.
            using var probe = new MemoryStream(bytes, writable: false);
            if (BitmapDecoder.Create(
                        probe, BitmapCreateOptions.PreservePixelFormat, BitmapCacheOption.None)
                    .Frames[0].Metadata is BitmapMetadata metadata)
            {
                foreach (var query in new[] { "/app1/ifd/{ushort=274}", "/ifd/{ushort=274}" })
                {
                    try
                    {
                        if (metadata.GetQuery(query) is ushort tag)
                        {
                            orientation = tag;
                            break;
                        }
                    }
                    catch
                    {
                        // Тега нет в этом контейнере — пробуем следующий путь.
                    }
                }
            }
        }
        catch
        {
            // Метаданные не читаются — показываем кадр как есть.
        }

        if (orientation is null or < 2 or > 8)
        {
            return image;
        }

        var group = new TransformGroup();
        if (orientation is 2 or 4 or 5 or 7)
        {
            group.Children.Add(new ScaleTransform(-1, 1));
        }

        var degrees = orientation switch
        {
            3 or 4 => 180.0,
            5 or 8 => 270.0,
            _ => 90.0,
        };
        group.Children.Add(new RotateTransform(degrees));

        var transformed = new TransformedBitmap();
        transformed.BeginInit();
        transformed.Source = image;
        transformed.Transform = group;
        transformed.EndInit();
        return transformed;
    }
}
