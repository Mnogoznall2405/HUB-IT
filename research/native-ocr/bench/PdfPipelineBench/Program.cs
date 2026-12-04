using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using Hub.Documents.Ocr;
using Hub.Documents.Pdf;

namespace PdfPipelineBench;

// thin benchmark shell over the production Hub.Documents.Pdf library — the pipeline
// implementation lives ONLY in the library (defect V3.0-11: bench duplicated the whole
// pipeline, so bench results did not measure what production would run).
internal static class Program
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        WriteIndented = false,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };

    public static int Main(string[] args)
    {
        if (args.Length == 0 || args[0] is "-h" or "--help")
        {
            Console.WriteLine("gen-test --out <dir> --images <dir> | run --pdf <file> --models <dir> --out <jsonl> [--dpi 200] [--maxpages N] [--wordlists <dir>]");
            return 0;
        }
        try
        {
            return args[0] switch
            {
                "gen-test" => GenTest(args),
                "gen-soak" => GenSoak(args),
                "run" => RunPdf(args),
                _ => throw new ArgumentException($"Unknown command {args[0]}")
            };
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"ERROR: {ex.GetType().Name}: {ex.Message}");
            return 2;
        }
    }

    private static int RunPdf(string[] args)
    {
        var pdfPath = Path.GetFullPath(Required(args, "--pdf"));
        var models = Path.GetFullPath(Required(args, "--models"));
        var outPath = Path.GetFullPath(Required(args, "--out"));
        var dpi = GetIntArg(args, "--dpi", 200);
        var maxPages = GetIntArg(args, "--maxpages", 10);
        Directory.CreateDirectory(Path.GetDirectoryName(outPath)!);

        var wl = GetArg(args, "--wordlists");
        if (wl.Length > 0 && Directory.Exists(wl) && LiteOcrEngine.RespacerInstance == null)
            LiteOcrEngine.RespacerInstance = new WordRespacer(wl);

        using var engine = new LiteOcrEngine(models, 4, 768);
        var pdfBytes = File.ReadAllBytes(pdfPath);
        var processor = new PdfDocumentProcessor(engine, new PdfPipelineOptions { Dpi = dpi, MaxPages = maxPages });
        var results = processor.Process(pdfBytes);

        using var output = new StreamWriter(outPath, false, new UTF8Encoding(false));
        foreach (var r in results)
        {
            output.WriteLine(JsonSerializer.Serialize(new
            {
                pdf = Path.GetFileName(pdfPath),
                page = r.Page,
                method = r.Method,
                partial = r.IsPartial,
                nativeChars = r.NativeChars,
                nativeValidity = r.NativeValidity,
                imageCoverage = r.ImageCoverage,
                ocrLineCount = r.Lines.Length,
                ocrLines = r.Lines.Take(100).Select(l => new
                {
                    l.Text,
                    xPdf = l.XPdf, yPdf = l.YPdf, wPdf = l.WPdf, hPdf = l.HPdf,
                    xPx = l.XPx, yPx = l.YPx
                }).ToArray(),
                renderDpi = r.RenderDpi,
                orientationDegrees = r.OrientationDegrees,
                skewDegrees = r.SkewDegrees,
                pageWidthPt = r.PageWidthPt,
                pageHeightPt = r.PageHeightPt,
                pageRotation = r.PageRotation,
                warnings = r.Warnings,
                elapsedMs = r.ElapsedMs,
                chars = r.Text.Length,
                rawText = r.RawText,
                text = r.Text
            }, JsonOptions));
            Console.WriteLine($"page {r.Page}: method={r.Method} chars={r.Text.Length} ms={r.ElapsedMs:F0}");
        }
        int failed = results.Count(r => r.Method == "error");
        Console.WriteLine($"done: pages={results.Count} failed={failed}, out={outPath}");
        return failed > 0 ? 5 : 0;
    }

    // generate a large scan PDF by cycling corpus images — soak-test fixture
    private static int GenSoak(string[] args)
    {
        var outFile = Required(args, "--out");
        var imgDir = Required(args, "--images");
        var pages = GetIntArg(args, "--pages", 100);
        var images = Directory.GetFiles(imgDir, "*.png");
        if (images.Length == 0) throw new ArgumentException("no images in " + imgDir);
        using var doc = new PdfSharpCore.Pdf.PdfDocument();
        for (int i = 0; i < pages; i++)
        {
            var img = images[i % images.Length];
            var pg = doc.AddPage();
            using var g = PdfSharpCore.Drawing.XGraphics.FromPdfPage(pg);
            using var xi = PdfSharpCore.Drawing.XImage.FromFile(img);
            pg.Width = xi.PixelWidth * 72.0 / 200.0;
            pg.Height = xi.PixelHeight * 72.0 / 200.0;
            g.DrawImage(xi, 0, 0, pg.Width.Point, pg.Height.Point);
        }
        doc.Save(outFile);
        Console.WriteLine($"soak pdf generated: {outFile} pages={pages}");
        return 0;
    }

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

        var imgDir = GetArg(args, "--images");
        if (imgDir.Length == 0) throw new ArgumentException("gen-test requires --images <dir> with sample PNGs");

        // scanned: embed corpus page images as image-only PDF
        var scanPdf = Path.Combine(outDir, "contract-scan.pdf");
        string? firstImg = null;
        using (var doc = new PdfSharpCore.Pdf.PdfDocument())
        {
            foreach (var img in Directory.GetFiles(imgDir, "*.png").Take(2))
            {
                firstImg ??= img;
                var pg = doc.AddPage();
                using var g = PdfSharpCore.Drawing.XGraphics.FromPdfPage(pg);
                using var xi = PdfSharpCore.Drawing.XImage.FromFile(img);
                pg.Width = xi.PixelWidth * 72.0 / 200.0;
                pg.Height = xi.PixelHeight * 72.0 / 200.0;
                g.DrawImage(xi, 0, 0, pg.Width.Point, pg.Height.Point);
            }
            doc.Save(scanPdf);
        }

        // mixed: electronic text layer + one embedded scan region — the duplication-regression
        // fixture for scan-region-restricted OCR
        if (firstImg != null)
        {
            var mixedPdf = Path.Combine(outDir, "contract-mixed.pdf");
            using var doc = new PdfSharpCore.Pdf.PdfDocument();
            var font = new PdfSharpCore.Drawing.XFont("Arial", 11);
            var pg = doc.AddPage();
            pg.Width = 595; pg.Height = 842;
            using (var g = PdfSharpCore.Drawing.XGraphics.FromPdfPage(pg))
            {
                double y = 40;
                foreach (var line in contractLines.Take(10))
                {
                    g.DrawString(line, font, PdfSharpCore.Drawing.XBrushes.Black, 60, y);
                    y += 18;
                }
                using var xi = PdfSharpCore.Drawing.XImage.FromFile(firstImg);
                // scan region occupying bottom half of the page — large enough to
                // exceed the scan-region coverage trigger
                g.DrawImage(xi, 60, 420, 475, 400);
            }
            doc.Save(mixedPdf);
            Console.WriteLine($"generated: {textPdf}, {scanPdf}, {mixedPdf}");
        }
        else
        {
            Console.WriteLine($"generated: {textPdf}, {scanPdf}");
        }
        return 0;
    }

    private static string GetArg(string[] args, string name)
    {
        for (var i = 0; i < args.Length - 1; i++)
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
        if (v.Length == 0) throw new ArgumentException($"missing {name}");
        return v;
    }
}
