using System.Globalization;
using System.IO;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Effects;
using System.Windows.Media.Imaging;
// ImplicitUsings тянут System.Drawing — алиасы фиксируют WPF-типы.
using Brush = System.Windows.Media.Brush;
using Brushes = System.Windows.Media.Brushes;
using Color = System.Windows.Media.Color;
using ColorConverter = System.Windows.Media.ColorConverter;
using FlowDirection = System.Windows.FlowDirection;
using FontFamily = System.Windows.Media.FontFamily;
using Pen = System.Windows.Media.Pen;
using Point = System.Windows.Point;
using Size = System.Windows.Size;

namespace Hub.Desktop.Native;

/// <summary>
/// Рецепт правок фото перед отправкой — зеркало web chatImageEditor.js:
/// {version:1, operations:[crop|rotate|draw|text|blur]}, нормализация тех же
/// параметров и рендер до CHAT_IMAGE_EDITOR_MAX_DIMENSION (1920). Исходный
/// файл не перезаписывается — экспорт пишет «{base}-edited.{ext}» рядом в temp.
/// </summary>
public static class ChatImageEditEngine
{
    public const int MaxDimension = 1920;
    public const int PreviewMaxDimension = 960;

    public sealed record EditPoint(double X, double Y);

    /// <summary>Одна операция рецепта (см. normalizeOperation в web).</summary>
    public sealed record Operation(
        string Type,
        int Turns = 0,
        double X = 0, double Y = 0, double Width = 0, double Height = 0,
        IReadOnlyList<EditPoint>? Points = null,
        double Size = 0,
        string? Color = null,
        string? Text = null);

    public sealed record Recipe(IReadOnlyList<Operation> Operations)
    {
        public static readonly Recipe Empty = new([]);
        public bool HasEdits => Operations.Count > 0;
    }

    private static double Clamp(double value, double min = 0, double max = 1)
        => Math.Min(max, Math.Max(min, value));

    /// <summary>web normalizeOperation: отбрасывает невалидные операции.</summary>
    public static Operation? NormalizeOperation(Operation? operation)
    {
        if (operation is null)
        {
            return null;
        }
        switch (operation.Type)
        {
            case "rotate":
            {
                var turns = ((operation.Turns % 4) + 4) % 4;
                return turns > 0 ? operation with { Turns = turns } : null;
            }
            case "crop":
            {
                var x = Clamp(operation.X);
                var y = Clamp(operation.Y);
                var width = Clamp(operation.Width, 0, 1 - x);
                var height = Clamp(operation.Height, 0, 1 - y);
                if (width < 0.02 || height < 0.02)
                {
                    return null;
                }
                return operation with { X = x, Y = y, Width = width, Height = height };
            }
            case "draw" or "blur":
            {
                var points = (operation.Points ?? [])
                    .Select(p => new EditPoint(Clamp(p.X), Clamp(p.Y)))
                    .ToList();
                if (points.Count == 0)
                {
                    return null;
                }
                return operation with
                {
                    Points = points,
                    Size = Clamp(operation.Size <= 0 ? 0.018 : operation.Size, 0.004, 0.12),
                    Color = operation.Type == "draw" ? operation.Color ?? "#ffffff" : null,
                };
            }
            case "text":
            {
                var text = (operation.Text ?? string.Empty).Trim();
                if (text.Length == 0)
                {
                    return null;
                }
                if (text.Length > 500)
                {
                    text = text[..500];
                }
                return operation with
                {
                    Text = text,
                    X = Clamp(operation.X),
                    Y = Clamp(operation.Y),
                    Color = operation.Color ?? "#ffffff",
                    Size = Clamp(operation.Size <= 0 ? 0.055 : operation.Size, 0.025, 0.16),
                };
            }
            default:
                return null;
        }
    }

    public static Recipe Normalize(Recipe? recipe)
        => new((recipe?.Operations ?? []).Select(NormalizeOperation).Where(o => o is not null).Cast<Operation>().ToList());

    public static Recipe Append(Recipe? recipe, Operation? operation)
    {
        var normalized = NormalizeOperation(operation);
        var current = Normalize(recipe);
        return normalized is null ? current : current with { Operations = [.. current.Operations, normalized] };
    }

    /// <summary>isChatImageEditorSupported: jpeg/png/webp (+avif в web, WPF-декодер его не возьмёт).</summary>
    public static bool IsSupported(string? mimeTypeOrFileName)
    {
        var value = (mimeTypeOrFileName ?? string.Empty).Trim().ToLowerInvariant();
        if (value.StartsWith("image/", StringComparison.Ordinal))
        {
            value = value["image/".Length..];
            return value is "jpeg" or "png" or "webp";
        }
        return value.EndsWith(".jpg") || value.EndsWith(".jpeg") || value.EndsWith(".png") || value.EndsWith(".webp");
    }

    /// <summary>Рендер рецепта: сначала даунскейл до maxDimension, затем операции по порядку.</summary>
    public static BitmapSource Render(BitmapSource source, Recipe? recipe, int maxDimension = MaxDimension)
    {
        if (source.PixelWidth <= 0 || source.PixelHeight <= 0)
        {
            throw new InvalidOperationException("Image has invalid dimensions");
        }

        var scale = Math.Min(1.0, (double)Math.Max(320, maxDimension) / Math.Max(source.PixelWidth, source.PixelHeight));
        var canvas = scale < 1.0 ? ScaleBitmap(source, scale) : source;

        foreach (var operation in Normalize(recipe).Operations)
        {
            canvas = operation.Type switch
            {
                "rotate" => RotateBitmap(canvas, operation.Turns),
                "crop" => CropBitmap(canvas, operation),
                "draw" => DrawStroke(canvas, operation),
                "blur" => BlurStroke(canvas, operation),
                "text" => DrawText(canvas, operation),
                _ => canvas,
            };
        }
        return canvas;
    }

    private static BitmapSource ScaleBitmap(BitmapSource source, double scale)
    {
        var visual = new DrawingVisual();
        using (var context = visual.RenderOpen())
        {
            context.DrawImage(source, new Rect(0, 0, source.PixelWidth * scale, source.PixelHeight * scale));
        }
        return RenderVisual(visual, (int)Math.Max(1, Math.Round(source.PixelWidth * scale)),
            (int)Math.Max(1, Math.Round(source.PixelHeight * scale)));
    }

    private static BitmapSource RotateBitmap(BitmapSource source, int turns)
    {
        var angle = turns * 90;
        var swap = turns % 2 == 1;
        var width = swap ? source.PixelHeight : source.PixelWidth;
        var height = swap ? source.PixelWidth : source.PixelHeight;
        var visual = new DrawingVisual();
        using (var context = visual.RenderOpen())
        {
            context.PushTransform(new RotateTransform(angle, source.PixelWidth / 2.0, source.PixelHeight / 2.0));
            // Центрируем повёрнутое в новых рамках.
            var dx = (width - source.PixelWidth) / 2.0;
            var dy = (height - source.PixelHeight) / 2.0;
            context.PushTransform(new TranslateTransform(dx, dy));
            context.DrawImage(source, new Rect(0, 0, source.PixelWidth, source.PixelHeight));
            context.Pop();
            context.Pop();
        }
        return RenderVisual(visual, width, height);
    }

    private static BitmapSource CropBitmap(BitmapSource source, Operation operation)
    {
        var sourceX = Math.Max(0, (int)Math.Floor(operation.X * source.PixelWidth));
        var sourceY = Math.Max(0, (int)Math.Floor(operation.Y * source.PixelHeight));
        var width = Math.Max(1, Math.Min(source.PixelWidth - sourceX, (int)Math.Round(operation.Width * source.PixelWidth)));
        var height = Math.Max(1, Math.Min(source.PixelHeight - sourceY, (int)Math.Round(operation.Height * source.PixelHeight)));
        var cropped = new CroppedBitmap(source, new Int32Rect(sourceX, sourceY, width, height));
        cropped.Freeze();
        return cropped;
    }

    private static Color ParseColor(string? value, Color fallback)
    {
        try
        {
            return value is not null ? (Color)ColorConverter.ConvertFromString(value) : fallback;
        }
        catch (FormatException)
        {
            return fallback;
        }
    }

    private static double StrokePixelWidth(BitmapSource canvas, double normalized)
        => Math.Max(2, normalized * Math.Min(canvas.PixelWidth, canvas.PixelHeight));

    private static BitmapSource DrawStroke(BitmapSource canvas, Operation operation)
    {
        var points = operation.Points!;
        var color = ParseColor(operation.Color, Colors.White);
        var width = StrokePixelWidth(canvas, operation.Size);
        var pen = new Pen(new SolidColorBrush(color), width)
        {
            StartLineCap = PenLineCap.Round,
            EndLineCap = PenLineCap.Round,
            LineJoin = PenLineJoin.Round,
        };
        var visual = new DrawingVisual();
        using (var context = visual.RenderOpen())
        {
            context.DrawImage(canvas, new Rect(0, 0, canvas.PixelWidth, canvas.PixelHeight));
            if (points.Count == 1)
            {
                context.DrawEllipse(new SolidColorBrush(color), null,
                    new Point(points[0].X * canvas.PixelWidth, points[0].Y * canvas.PixelHeight), width / 2, width / 2);
            }
            else
            {
                var geometry = new StreamGeometry();
                using (var g = geometry.Open())
                {
                    g.BeginFigure(new Point(points[0].X * canvas.PixelWidth, points[0].Y * canvas.PixelHeight), false, false);
                    g.PolyLineTo(points.Skip(1).Select(p => new Point(p.X * canvas.PixelWidth, p.Y * canvas.PixelHeight)).ToList(), true, true);
                }
                geometry.Freeze();
                context.DrawGeometry(null, pen, geometry);
            }
        }
        return RenderVisual(visual, canvas.PixelWidth, canvas.PixelHeight);
    }

    private static BitmapSource BlurStroke(BitmapSource canvas, Operation operation)
    {
        // Размытая копия + маска штриха (web applyBlurStroke: blur → destination-in mask).
        var blurred = BlurBitmap(canvas);
        var mask = new DrawingVisual();
        var width = StrokePixelWidth(canvas, operation.Size);
        var points = operation.Points!;
        using (var context = mask.RenderOpen())
        {
            var pen = new Pen(Brushes.White, width)
            {
                StartLineCap = PenLineCap.Round,
                EndLineCap = PenLineCap.Round,
                LineJoin = PenLineJoin.Round,
            };
            if (points.Count == 1)
            {
                context.DrawEllipse(Brushes.White, null,
                    new Point(points[0].X * canvas.PixelWidth, points[0].Y * canvas.PixelHeight), width / 2, width / 2);
            }
            else
            {
                var geometry = new StreamGeometry();
                using (var g = geometry.Open())
                {
                    g.BeginFigure(new Point(points[0].X * canvas.PixelWidth, points[0].Y * canvas.PixelHeight), false, false);
                    g.PolyLineTo(points.Skip(1).Select(p => new Point(p.X * canvas.PixelWidth, p.Y * canvas.PixelHeight)).ToList(), true, true);
                }
                geometry.Freeze();
                context.DrawGeometry(null, pen, geometry);
            }
        }
        var maskBitmap = RenderVisual(mask, canvas.PixelWidth, canvas.PixelHeight);
        var maskBrush = new ImageBrush(maskBitmap) { Stretch = Stretch.Fill };

        var visual = new DrawingVisual();
        using (var context = visual.RenderOpen())
        {
            context.DrawImage(canvas, new Rect(0, 0, canvas.PixelWidth, canvas.PixelHeight));
            // destination-in из web applyBlurStroke: размытая копия видна
            // только внутри штриха — в WPF это PushOpacityMask.
            context.PushOpacityMask(maskBrush);
            context.DrawImage(blurred, new Rect(0, 0, canvas.PixelWidth, canvas.PixelHeight));
            context.Pop();
        }
        return RenderVisual(visual, canvas.PixelWidth, canvas.PixelHeight);
    }

    private static BitmapSource BlurBitmap(BitmapSource canvas)
    {
        var radius = Math.Max(5, canvas.PixelWidth * 0.01 * 6.5);
        var element = new System.Windows.Controls.Image
        {
            Source = canvas,
            Width = canvas.PixelWidth,
            Height = canvas.PixelHeight,
            Effect = new BlurEffect { Radius = radius },
        };
        element.Measure(new Size(canvas.PixelWidth, canvas.PixelHeight));
        element.Arrange(new Rect(0, 0, canvas.PixelWidth, canvas.PixelHeight));
        element.UpdateLayout();
        return RenderVisual(element, canvas.PixelWidth, canvas.PixelHeight);
    }

    private static BitmapSource DrawText(BitmapSource canvas, Operation operation)
    {
        var color = ParseColor(operation.Color, Colors.White);
        var fontSize = Math.Max(14, operation.Size * Math.Min(canvas.PixelWidth, canvas.PixelHeight));
        var lineHeight = fontSize * 1.18;
        var lines = (operation.Text ?? string.Empty).Split('\n').Take(8).ToList();
        var visual = new DrawingVisual();
        using (var context = visual.RenderOpen())
        {
            context.DrawImage(canvas, new Rect(0, 0, canvas.PixelWidth, canvas.PixelHeight));
            var centerX = operation.X * canvas.PixelWidth;
            var startY = operation.Y * canvas.PixelHeight - ((lines.Count - 1) * lineHeight) / 2;
            var dpi = 96.0;
            for (var index = 0; index < lines.Count; index++)
            {
                var y = startY + index * lineHeight;
                var formatted = new FormattedText(
                    lines[index].Replace("\r", string.Empty),
                    CultureInfo.InvariantCulture,
                    FlowDirection.LeftToRight,
                    new Typeface(new FontFamily("Segoe UI"), FontStyles.Normal, FontWeights.Bold, FontStretches.Normal),
                    fontSize,
                    new SolidColorBrush(color),
                    dpi);
                var x = centerX - formatted.Width / 2;
                var top = y - formatted.Height / 2;
                // Контур, как web strokeText: текст в обводке тёмного halo.
                var outline = new FormattedText(
                    lines[index].Replace("\r", string.Empty),
                    CultureInfo.InvariantCulture,
                    FlowDirection.LeftToRight,
                    new Typeface(new FontFamily("Segoe UI"), FontStyles.Normal, FontWeights.Bold, FontStretches.Normal),
                    fontSize,
                    new SolidColorBrush(Color.FromArgb(184, 0, 0, 0)),
                    dpi);
                var strokeWidth = Math.Max(2, fontSize * 0.09);
                var outlineGeometry = outline.BuildGeometry(new Point(x, top));
                context.DrawGeometry(null, new Pen(new SolidColorBrush(Color.FromArgb(184, 0, 0, 0)), strokeWidth)
                {
                    LineJoin = PenLineJoin.Round,
                }, outlineGeometry);
                context.DrawText(formatted, new Point(x, top));
            }
        }
        return RenderVisual(visual, canvas.PixelWidth, canvas.PixelHeight);
    }

    private static BitmapSource RenderVisual(Visual visual, int width, int height)
    {
        var bitmap = new RenderTargetBitmap(width, height, 96, 96, PixelFormats.Pbgra32);
        bitmap.Render(visual);
        bitmap.Freeze();
        return bitmap;
    }

    /// <summary>
    /// web exportChatImageEditFile: рендерит рецепт и пишет новый файл
    /// «{base}-edited.{ext}» в каталог temp — исходник не трогается.
    /// Возвращает (path, fileName).
    /// </summary>
    public static (string Path, string FileName) ExportEditedFile(
        string sourcePath, Recipe? recipe, string? targetDirectory = null)
    {
        using var stream = File.OpenRead(sourcePath);
        var decoder = BitmapDecoder.Create(stream, BitmapCreateOptions.PreservePixelFormat, BitmapCacheOption.OnLoad);
        var source = decoder.Frames[0];
        source.Freeze();
        var rendered = Render(source, recipe);

        var extension = System.IO.Path.GetExtension(sourcePath).ToLowerInvariant();
        BitmapEncoder encoder = extension is ".jpg" or ".jpeg"
            ? new JpegBitmapEncoder { QualityLevel = 90 }
            : extension is ".webp"
                ? new PngBitmapEncoder() // webp-энкодера в WPF нет — как web resolveOutputType → png.
                : new PngBitmapEncoder();
        var outExtension = extension is ".jpg" or ".jpeg" ? ".jpg" : ".png";
        var baseName = System.IO.Path.GetFileNameWithoutExtension(sourcePath);
        var fileName = $"{(string.IsNullOrWhiteSpace(baseName) ? "photo" : baseName)}-edited{outExtension}";
        var directory = targetDirectory ?? System.IO.Path.Combine(System.IO.Path.GetTempPath(), "hub-chat-image-edits");
        Directory.CreateDirectory(directory);
        var path = System.IO.Path.Combine(directory, $"{Guid.NewGuid():N}-{fileName}");
        encoder.Frames.Add(BitmapFrame.Create(rendered));
        using (var output = File.Create(path))
        {
            encoder.Save(output);
        }
        return (path, fileName);
    }
}
