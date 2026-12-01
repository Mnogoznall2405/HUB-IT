using System.Diagnostics;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using Hub.Documents.Ocr;
using PDFtoImage;
using UglyToad.PdfPig;

namespace PdfPipelineBench;

internal static class Program
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        WriteIndented = false,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };

    public static async Task<int> Main(string[] args)
    {
        if (args.Length == 0 || args[0] is "-h" or "--help")
        {
            Console.WriteLine("gen-test --out <dir> | run --pdf <file> --models <dir> --out <jsonl> [--dpi 200] [--maxpages N]");
            return 0;
        }
        try
        {
            return args[0] switch
            {
                "gen-test" => GenTest(args),
                "run" => await RunPdfAsync(args),
                _ => throw new ArgumentException($"Unknown command {args[0]}")
            };
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"ERROR: {ex.GetType().Name}: {ex.Message}");
            return 2;
        }
    }

    // Generate: contract-text.pdf (real text layer) + contract-scan.pdf (image-only pages)
    private static int GenTest(string[] args)
    {
        var outDir = Required(args, "--out");
        Directory.CreateDirectory(outDir);

        var contractLines = new[]
        {
            "ДОГОВОР ПОСТАВКИ № 145/2026",
            "г. Москва                                                    15 ноября 2026 г.",
            "",
            "Общество с ограниченной ответственностью «Вектор», именуемое в дальнейшем",
            "«Поставщик», в лице генерального директора Иванова И. И., и Общество",
            "с ограниченной ответственностью «Контур», именуемое «Покупатель», заключили",
            "настоящий договор о нижеследующем:",
            "",
            "1. ПРЕДМЕТ ДОГОВОРА",
            "1.1. Поставщик обязуется передать в собственность Покупателя оборудование",
            "и расходные материалы, а Покупатель обязуется принять и оплатить их.",
            "1.2. Общая сумма договора составляет 245 300,00 руб., включая НДС 20 %.",
            "1.3. Срок поставки — не позднее 20 рабочих дней с даты подписания договора.",
            "",
            "2. ПОРЯДОК РАСЧЕТОВ",
            "2.1. Оплата производится в течение 10 банковских дней с момента подписания",
            "акта приема-передачи. Payment reference: CONTRACT-145-RUB.",
            "2.2. Обязательство считается исполненным с момента зачисления средств.",
            "",
            "3. ОТВЕТСТВЕННОСТЬ СТОРОН",
            "3.1. За нарушение срока поставки Поставщик уплачивает пеню 0,1 % от суммы",
            "договора за каждый день просрочки, но не более 10 % от общей суммы.",
            "",
            "Поставщик: ООО «Вектор»               Покупатель: ООО «Контур»",
            "_______________/Иванов И. И./          _______________/Петров П. П./"
        };

        var textPdf = Path.Combine(outDir, "contract-text.pdf");
        using (var doc = new PdfSharpCore.Pdf.PdfDocument())
        {
            var font = new PdfSharpCore.Drawing.XFont("Arial", 11);
            for (int page = 0; page < 2; page++)
            {
                var pg = doc.AddPage();
                using var g = PdfSharpCore.Drawing.XGraphics.FromPdfPage(pg);
                double y = 60;
                foreach (var line in page == 0 ? contractLines : contractLines.Take(12))
                {
                    g.DrawString(line, font, PdfSharpCore.Drawing.XBrushes.Black, 60, y);
                    y += 20;
                }
            }
            doc.Save(textPdf);
        }

        // scanned: embed corpus page images as image-only PDF
        var scanPdf = Path.Combine(outDir, "contract-scan.pdf");
        var imgDir = GetArg(args, "--images");
        if (imgDir.Length == 0) throw new ArgumentException("gen-test requires --images <dir> with sample PNGs");
        using (var doc = new PdfSharpCore.Pdf.PdfDocument())
        {
            foreach (var img in Directory.GetFiles(imgDir, "*.png").Take(2))
            {
                var pg = doc.AddPage();
                using var g = PdfSharpCore.Drawing.XGraphics.FromPdfPage(pg);
                using var xi = PdfSharpCore.Drawing.XImage.FromFile(img);
                pg.Width = xi.PixelWidth * 72.0 / 200.0;
                pg.Height = xi.PixelHeight * 72.0 / 200.0;
                g.DrawImage(xi, 0, 0, pg.Width.Point, pg.Height.Point);
            }
            doc.Save(scanPdf);
        }
        Console.WriteLine($"generated: {textPdf}, {scanPdf}");
        return 0;
    }

    private static async Task<int> RunPdfAsync(string[] args)
    {
        var pdfPath = Path.GetFullPath(Required(args, "--pdf"));
        var models = Path.GetFullPath(Required(args, "--models"));
        var outPath = Path.GetFullPath(Required(args, "--out"));
        var dpi = GetIntArg(args, "--dpi", 200);
        var maxPages = GetIntArg(args, "--maxpages", 10);
        Directory.CreateDirectory(Path.GetDirectoryName(outPath)!);

        var wl = GetArg(args, "--wordlists");
        if (wl.Length > 0 && Directory.Exists(wl) && LiteOcrEngine.RespacerInstance == null)
            LiteOcrEngine.RespacerInstance = new Hub.Documents.Ocr.WordRespacer(wl);
        using var engine = new LiteOcrEngine(models, 4, 768);
        // no Base64 copy: PDFtoImage accepts byte[] directly — halves transient memory
        // hard input limits — untrusted documents must not exhaust host resources
        const long MaxPdfBytes = 100L * 1024 * 1024;   // 100 MB
        const int MaxPagesHard = 500;
        var fi = new FileInfo(pdfPath);
        if (fi.Length > MaxPdfBytes) throw new InvalidDataException($"PDF exceeds {MaxPdfBytes / 1024 / 1024} MB limit: {fi.Length / 1024 / 1024} MB");
        var pdfBytes = File.ReadAllBytes(pdfPath);
        // unique per-run temp dir: no collisions across documents/users/concurrent runs
        var tmpDir = Path.Combine(Path.GetTempPath(), "pdfpipe-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tmpDir);

        try
        {
        await using var output = new StreamWriter(outPath, false, new UTF8Encoding(false));
        int processed = 0;
        using (var doc = PdfDocument.Open(pdfBytes))
        {
            foreach (var page in doc.GetPages().Take(Math.Min(maxPages, MaxPagesHard)))
            {
                processed++;
                var sw = Stopwatch.StartNew();
                var warnings = new List<string>();
                var nativeText = page.Text ?? "";
                var nativeChars = nativeText.Count(char.IsLetterOrDigit);

                // image coverage: fraction of page area covered by embedded images
                double pageArea = page.Width * page.Height;
                double imgArea = 0;
                foreach (var img in page.GetImages())
                {
                    try { imgArea += img.Bounds.Width * img.Bounds.Height; } catch { }
                }
                double imageCoverage = pageArea > 0 ? Math.Min(1.0, imgArea / pageArea) : 0;

                // validity of the native text layer: damaged/incomplete layers score low
                double nativeValidity = 1.0;
                if (nativeChars > 0 && LiteOcrEngine.RespacerInstance != null)
                {
                    int total = 0, valid = 0;
                    foreach (var tok in nativeText.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries).Take(300))
                    {
                        var alpha = new string(tok.Where(char.IsLetter).ToArray());
                        if (alpha.Length < 4) continue;
                        total++;
                        if (LiteOcrEngine.RespacerInstance.IsKnownWord(alpha.ToLowerInvariant())) valid++;
                    }
                    nativeValidity = total == 0 ? 0.5 : (double)valid / total;
                }

                // per-page decision matrix:
                //  - enough valid text, no big scans        -> text-layer (never OCR)
                //  - no/garbled text layer                  -> ocr
                //  - valid text BUT large embedded scan     -> text-layer+ocr (scanned tables/images)
                bool hasUsableText = nativeChars > 100 && nativeValidity >= 0.30;
                bool hasScanRegions = imageCoverage > 0.25;
                string method, text;
                List<Hub.Documents.Ocr.OcrLineRecord>? ocrLines = null;
                Hub.Documents.Ocr.OcrPageTransform? pageTransform = null;
                if (hasUsableText && !hasScanRegions)
                {
                    method = "text-layer";
                    text = nativeText;
                }
                else
                {
                    var png = Path.Combine(tmpDir, $"p{page.Number}.png");
                    // pixel-bomb guard: rendered bitmap must not exceed 100 MP or 600 MB RGB
                    double scaleCheck = dpi / 72.0;
                    double pxW = page.Width * scaleCheck, pxH = page.Height * scaleCheck;
                    if (pxW * pxH > 100_000_000 || pxW * pxH * 3 > 600_000_000)
                    {
                        warnings.Add($"page render skipped: {pxW:F0}x{pxH:F0}px exceeds pixel/memory limits");
                        var recSkip = new
                        {
                            pdf = Path.GetFileName(pdfPath),
                            page = page.Number,
                            method = "skipped-pixel-limit",
                            nativeChars,
                            warnings = warnings.ToArray(),
                            elapsedMs = sw.Elapsed.TotalMilliseconds,
                            chars = 0,
                            text = ""
                        };
                        await output.WriteLineAsync(JsonSerializer.Serialize(recSkip, JsonOptions));
                        continue;
                    }
                    Conversion.SavePng(png, pdfBytes, page.Number - 1, options: new RenderOptions { Dpi = dpi });
                    ocrLines = engine.Recognize(png, out var ocrTransform);
                    pageTransform = ocrTransform;
                    var ocrText = string.Join("\n", ocrLines.Select(l => l.Text));
                    try { File.Delete(png); } catch { }
                    if (hasUsableText)
                    {
                        method = "text-layer+ocr";
                        text = nativeText + "\n[ocr-scan-regions]\n" + ocrText;
                        warnings.Add("page has electronic text plus scanned regions (possible scanned tables); both extracted");
                    }
                    else
                    {
                        method = "ocr";
                        text = ocrText;
                        if (nativeChars > 100 && nativeValidity < 0.30)
                            warnings.Add($"native text layer present but low dictionary-validity {nativeValidity:F2} — damaged/incomplete layer, fell back to OCR");
                    }
                }
                sw.Stop();
                var rec = new
                {
                    pdf = Path.GetFileName(pdfPath),
                    page = page.Number,
                    method,
                    nativeChars,
                    nativeValidity = Math.Round(nativeValidity, 3),
                    imageCoverage = Math.Round(imageCoverage, 3),
                    ocrLineCount = ocrLines?.Count ?? 0,
                    // coordinates of OCR lines in render-dpi pixels — enough to map back to page space
                    ocrLines = ocrLines?.Take(100).Select(l =>
                    {
                        var (ox, oy) = pageTransform != null ? pageTransform.InverseMap(l.X, l.Y) : ((double)l.X, (double)l.Y);
                        double scale = 72.0 / dpi;
                        double imgH = pageTransform?.HeightPx ?? 0;
                        // undo orientation for height: pre-rotation image height in pixels
                        if (pageTransform != null && (pageTransform.OrientationDegrees == 90 || pageTransform.OrientationDegrees == 270))
                            imgH = pageTransform.WidthPx;
                        return new
                        {
                            l.Text,
                            // PDF points, origin bottom-left (PDF-native), y flipped from image space
                            xPdf = Math.Round(ox * scale, 2),
                            yPdf = Math.Round((imgH - oy) * scale, 2),
                            wPdf = Math.Round(l.Width * scale, 2),
                            hPdf = Math.Round(l.Height * scale, 2),
                            xPx = Math.Round(ox, 1),
                            yPx = Math.Round(oy, 1)
                        };
                    }).ToArray(),
                    renderDpi = ocrLines != null ? dpi : 0,
                    orientationDegrees = pageTransform?.OrientationDegrees ?? 0,
                    skewDegrees = pageTransform != null ? Math.Round(pageTransform.SkewDegrees, 2) : 0,
                    pageWidthPt = page.Width,
                    pageHeightPt = page.Height,
                    pageRotation = page.Rotation.Value,
                    // inverse transform: pdf_x = ocr_x * 72/renderDpi, pdf_y = ocr_y * 72/renderDpi
                    // (before undoing auto-orientation rotation — engine-internal transform
                    // not yet exposed; see SESSION_STATE remaining risks)
                    coordScale = ocrLines != null ? 72.0 / dpi : 0,
                    warnings = warnings.ToArray(),
                    elapsedMs = sw.Elapsed.TotalMilliseconds,
                    chars = text.Length,
                    text
                };
                await output.WriteLineAsync(JsonSerializer.Serialize(rec, JsonOptions));
                Console.WriteLine($"page {page.Number}: method={method} chars={text.Length} ms={sw.ElapsedMilliseconds}");
            }
        }
        Console.WriteLine($"done: pages={processed}, out={outPath}");
        return 0;
        }
        finally
        {
            // guaranteed cleanup on exceptions/cancellation — temp PNGs never linger
            try { if (Directory.Exists(tmpDir)) Directory.Delete(tmpDir, recursive: true); } catch { }
        }
    }

    private static string GetArg(string[] args, string name)
    {
        for (var i = 1; i < args.Length - 1; i++)
            if (string.Equals(args[i], name, StringComparison.OrdinalIgnoreCase)) return args[i + 1];
        return "";
    }

    private static int GetIntArg(string[] args, string name, int def)
    {
        var v = GetArg(args, name);
        return int.TryParse(v, out var p) ? p : def;
    }

    private static string Required(string[] args, string name)
    {
        var v = GetArg(args, name);
        if (string.IsNullOrWhiteSpace(v)) throw new ArgumentException($"Missing {name}");
        return v;
    }
}
