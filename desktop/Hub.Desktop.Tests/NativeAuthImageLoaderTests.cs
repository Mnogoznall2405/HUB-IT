using System.IO;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using Hub.Desktop.Native;
using Hub.Desktop.Native.Api;
using Hub.Desktop.Tests.Fakes;
using Xunit;

namespace Hub.Desktop.Tests;

/// <summary>Минимальная валидная картинка для тестов (1×1 PNG).</summary>
internal static class TestImageBytes
{
    public static readonly byte[] Png1X1 = Convert.FromBase64String(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==");
}

public sealed class NativeAuthImageLoaderTests
{
    /// JPEG с EXIF-тегом ориентации (ifd0 / tag 274) — для WEB-72.
    private static byte[] EncodeJpegWithExifOrientation(int width, int height, ushort orientation)
    {
        var pixels = new byte[width * height * 4];
        var source = BitmapSource.Create(
            width, height, 96, 96, PixelFormats.Bgra32, null, pixels, width * 4);
        var metadata = new BitmapMetadata("jpg");
        metadata.SetQuery("/app1/ifd/{ushort=274}", orientation);
        var encoder = new JpegBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(source, null, metadata, null));
        using var stream = new MemoryStream();
        encoder.Save(stream);
        return stream.ToArray();
    }

    [Fact]
    public async Task JpegExifOrientationIsAppliedOnDecode()
    {
        // WEB-72: кадр 4×2 с поворотом EXIF (orientation=6, 90° по часовой)
        // декодируется уже ориентированным — портрет не ложится набок.
        var jpeg = EncodeJpegWithExifOrientation(width: 4, height: 2, orientation: 6);
        var api = new FakeHubApiClient { ImageDownloadBytes = jpeg };
        var loader = new AuthImageLoader(api);

        var image = await loader.LoadAsync("chat/messages/m1/attachments/a1/file");

        Assert.NotNull(image);
        Assert.Equal(2, image!.PixelWidth);
        Assert.Equal(4, image.PixelHeight);
    }

    [Fact]
    public void JpegFixtureCarriesExifOrientationTag()
    {
        // Контроль фикстуры: тег 274 реально записан в JPEG (иначе тест выше
        // проверял бы не поворот, а отсутствие метаданных).
        var jpeg = EncodeJpegWithExifOrientation(width: 4, height: 2, orientation: 6);
        using var stream = new MemoryStream(jpeg);
        var decoder = new JpegBitmapDecoder(
            stream, BitmapCreateOptions.PreservePixelFormat, BitmapCacheOption.OnLoad);
        var metadata = (BitmapMetadata)decoder.Frames[0].Metadata!;
        Assert.Equal((ushort)6, metadata.GetQuery("/app1/ifd/{ushort=274}"));
    }

    [Fact]
    public async Task LoadReturnsFrozenBitmapForImageBytes()
    {
        var api = new FakeHubApiClient { ImageDownloadBytes = TestImageBytes.Png1X1 };
        var loader = new AuthImageLoader(api);

        var image = await loader.LoadAsync("/api/v1/address-book/photos/001");

        Assert.NotNull(image);
        Assert.True(image!.IsFrozen); // результат безопасен на любом потоке
        Assert.True(image.PixelWidth > 0);
        Assert.Equal("/api/v1/address-book/photos/001", Assert.Single(api.ImageDownloadCalls));
    }

    [Fact]
    public async Task LoadReturnsNullOnApiError()
    {
        var api = new FakeHubApiClient
        {
            ImageDownloadException = new HubApiException(HubApiErrorKind.Http, "404"),
        };
        var loader = new AuthImageLoader(api);

        var image = await loader.LoadAsync("/api/v1/address-book/photos/001");

        Assert.Null(image);
    }

    [Fact]
    public async Task LoadReturnsNullOnNonImageBytes()
    {
        var api = new FakeHubApiClient { ImageDownloadBytes = "не картинка"u8.ToArray() };
        var loader = new AuthImageLoader(api);

        Assert.Null(await loader.LoadAsync("equipment/5/photos/1/content?thumb=true"));
    }

    [Fact]
    public async Task SameKeySharesTaskAndHitsApiOnce()
    {
        var api = new FakeHubApiClient { ImageDownloadBytes = TestImageBytes.Png1X1 };
        var loader = new AuthImageLoader(api);

        var first = loader.LoadAsync("path/one");
        var second = loader.LoadAsync("path/one");
        // Дедуп: один ключ — одна задача и один сетевой вызов.
        Assert.Same(first, second);

        Assert.NotNull(await first);
        Assert.Single(api.ImageDownloadCalls);
        Assert.Equal(1, loader.CachedCount);
    }

    [Fact]
    public async Task ConcurrentSameKeyMakesSingleApiCall()
    {
        var api = new FakeHubApiClient { ImageDownloadBytes = TestImageBytes.Png1X1 };
        var loader = new AuthImageLoader(api);

        var images = await Task.WhenAll(Enumerable.Range(0, 8)
            .Select(_ => Task.Run(() => loader.LoadAsync("path/shared"))));

        Assert.All(images, Assert.NotNull);
        Assert.Single(api.ImageDownloadCalls);
    }

    [Fact]
    public async Task EmptyPathDoesNotHitApi()
    {
        var api = new FakeHubApiClient { ImageDownloadBytes = TestImageBytes.Png1X1 };
        var loader = new AuthImageLoader(api);

        Assert.Null(await loader.LoadAsync(null));
        Assert.Null(await loader.LoadAsync("   "));
        Assert.Empty(api.ImageDownloadCalls);
    }

    [Fact]
    public async Task CacheEvictsLeastRecentlyUsed()
    {
        var api = new FakeHubApiClient { ImageDownloadBytes = TestImageBytes.Png1X1 };
        var loader = new AuthImageLoader(api, capacity: 2);

        await loader.LoadAsync("a");
        await loader.LoadAsync("b");
        await loader.LoadAsync("a"); // поднимает «a» над «b»
        await loader.LoadAsync("c"); // вытесняет «b» — кэш уже полон

        Assert.Equal(3, api.ImageDownloadCalls.Count);
        Assert.Equal(2, loader.CachedCount);

        await loader.LoadAsync("a"); // свежая запись — запроса нет
        Assert.Equal(3, api.ImageDownloadCalls.Count);

        await loader.LoadAsync("b"); // вытеснена — снова сеть
        Assert.Equal(4, api.ImageDownloadCalls.Count);
    }

    [Fact]
    public async Task ClearEmptiesCacheSoNextLoadHitsApiAgain()
    {
        var api = new FakeHubApiClient { ImageDownloadBytes = TestImageBytes.Png1X1 };
        var loader = new AuthImageLoader(api);

        await loader.LoadAsync("a");
        Assert.Equal(1, loader.CachedCount);

        // Сброс сессии: записи исчезают, повторный запрос ключа снова идёт в сеть.
        loader.Clear();
        Assert.Equal(0, loader.CachedCount);

        await loader.LoadAsync("a");
        Assert.Equal(2, api.ImageDownloadCalls.Count);
    }
}
