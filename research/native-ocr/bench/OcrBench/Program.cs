using System.Diagnostics;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using SkiaSharp;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Windows.Storage;

namespace HubOcrBench;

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
            PrintHelp();
            return 0;
        }

        try
        {
            return args[0] switch
            {
                "generate-corpus" => GenerateCorpus(args),
                "run-tesseract" => await RunTesseractAsync(args),
                "run-winocr" => await RunWindowsOcrAsync(args),
                "score" => Score(args),
                _ => UnknownCommand(args[0])
            };
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"ERROR: {ex.GetType().Name}: {ex.Message}");
            return 2;
        }
    }

    private static int UnknownCommand(string command)
    {
        Console.Error.WriteLine($"Unknown command: {command}");
        PrintHelp();
        return 2;
    }

    private static void PrintHelp()
    {
        Console.WriteLine("""
OcrBench commands:
  generate-corpus --out <dir> [--count 100] [--seed 12345]
  run-tesseract --corpus <dir> --out <results.jsonl> [--tesseract <exe>] [--langs rus+eng] [--psm 6] [--limit N] [--split dev|holdout|all]
  run-winocr --corpus <dir> --out <results.jsonl> [--language ru-RU] [--limit N] [--split dev|holdout|all]
  score --corpus <dir> --results <results.jsonl> --out <summary.json>
""");
    }

    private static string GetArg(string[] args, string name, string defaultValue = "")
    {
        for (var i = 1; i < args.Length - 1; i++)
        {
            if (string.Equals(args[i], name, StringComparison.OrdinalIgnoreCase))
                return args[i + 1];
        }
        return defaultValue;
    }

    private static int GetIntArg(string[] args, string name, int defaultValue)
    {
        var value = GetArg(args, name);
        return int.TryParse(value, out var parsed) ? parsed : defaultValue;
    }

    private static int GenerateCorpus(string[] args)
    {
        var outDir = Path.GetFullPath(GetArg(args, "--out", "ocr-corpus"));
        var count = GetIntArg(args, "--count", 100);
        var seed = GetIntArg(args, "--seed", 12345);
        Directory.CreateDirectory(outDir);
        Directory.CreateDirectory(Path.Combine(outDir, "images"));

        var random = new Random(seed);
        var manifestPath = Path.Combine(outDir, "manifest.jsonl");
        using var manifest = new StreamWriter(manifestPath, false, new UTF8Encoding(false));
        var items = new List<CorpusItem>();

        for (var index = 0; index < count; index++)
        {
            var dpi = ChooseDpi(index);
            var category = ChooseCategory(index);
            var split = index % 5 == 4 ? "holdout" : "dev";
            var id = $"{split}-{index:000}-{category}-{dpi}dpi";
            var width = (int)Math.Round(8.27 * dpi);
            var height = (int)Math.Round(11.69 * dpi);
            var skew = ChooseSkew(index, category, random);
            var orientation = ChooseOrientation(index);
            var noise = category == "lowquality" || (index + 3) % 7 == 0;
            var lowContrast = category == "lowquality" || (index + 5) % 11 == 0;
            var lines = new List<string>();
            var expected = new ExpectedFields();

            using var image = RenderPage(width, height, dpi, category, index, skew, orientation, noise, lowContrast, random, lines, expected);
            var imageName = Path.Combine("images", id + ".png");
            var imagePath = Path.Combine(outDir, imageName);
            using (var data = image.Encode(SKEncodedImageFormat.Png, 90))
            using (var output = File.Create(imagePath))
            {
                data.SaveTo(output);
            }

            var item = new CorpusItem
            {
                Id = id,
                Split = split,
                Category = category,
                Dpi = dpi,
                Image = imageName.Replace('\\', '/'),
                Width = orientation is 90 or 270 ? height : width,
                Height = orientation is 90 or 270 ? width : height,
                SkewDegrees = skew,
                OrientationDegrees = orientation,
                Noise = noise,
                LowContrast = lowContrast,
                Lines = lines,
                GroundTruthText = string.Join('\n', lines),
                Expected = expected
            };
            items.Add(item);
            manifest.WriteLine(JsonSerializer.Serialize(item, JsonOptions));
            if ((index + 1) % 10 == 0)
                Console.WriteLine($"generated {index + 1}/{count}");
        }

        var summary = new
        {
            generatedAtUtc = DateTimeOffset.UtcNow,
            seed,
            count,
            devCount = items.Count(x => x.Split == "dev"),
            holdoutCount = items.Count(x => x.Split == "holdout"),
            categories = items.GroupBy(x => x.Category).OrderBy(x => x.Key).Select(x => new { category = x.Key, count = x.Count() }),
            dpis = items.GroupBy(x => x.Dpi).OrderBy(x => x.Key).Select(x => new { dpi = x.Key, count = x.Count() })
        };
        File.WriteAllText(Path.Combine(outDir, "manifest-summary.json"), JsonSerializer.Serialize(summary, JsonOptions), new UTF8Encoding(false));
        Console.WriteLine($"corpus written: {outDir}; pages={count}; dev={summary.devCount}; holdout={summary.holdoutCount}");
        return 0;
    }

    private static int ChooseDpi(int index)
    {
        return (index % 10) switch
        {
            0 or 1 or 2 or 3 or 4 => 200,
            5 or 6 => 150,
            7 or 8 => 300,
            _ => 600
        };
    }

    private static string ChooseCategory(int index)
    {
        return (index % 8) switch
        {
            0 => "memo",
            1 => "order",
            2 => "act-table",
            3 => "invoice-table",
            4 => "mixed-tech",
            5 => "smallprint",
            6 => "two-column",
            _ => "rotated"
        };
    }

    private static double ChooseSkew(int index, string category, Random random)
    {
        if (category == "rotated")
            return index % 2 == 0 ? 2.2 + random.NextDouble() : -2.2 - random.NextDouble();
        if ((index + 4) % 13 == 0)
            return (random.NextDouble() - 0.5) * 2.0;
        return 0;
    }

    private static int ChooseOrientation(int index)
    {
        if (index % 23 == 17) return 90;
        if (index % 19 == 11) return 180;
        return 0;
    }

    private static SKImage RenderPage(
        int width,
        int height,
        int dpi,
        string category,
        int index,
        double skew,
        int orientation,
        bool noise,
        bool lowContrast,
        Random random,
        List<string> truthLines,
        ExpectedFields expected)
    {
        var info = new SKImageInfo(width, height, SKColorType.Rgb888x, SKAlphaType.Opaque);
        using var surface = SKSurface.Create(info);
        var canvas = surface.Canvas;
        canvas.Clear(SKColors.White);
        if (skew != 0)
            canvas.RotateDegrees((float)skew, width / 2f, height / 2f);

        var ink = lowContrast ? new SKColor(70, 70, 70) : SKColors.Black;
        DrawDocument(canvas, width, height, dpi, category, index, ink, truthLines, expected);

        using var original = surface.Snapshot();
        SKImage finalImage;
        SKCanvas finalCanvas;
        SKSurface finalSurface;
        if (orientation != 0)
        {
            var rotatedWidth = orientation is 90 or 270 ? height : width;
            var rotatedHeight = orientation is 90 or 270 ? width : height;
            finalSurface = SKSurface.Create(new SKImageInfo(rotatedWidth, rotatedHeight, SKColorType.Rgb888x, SKAlphaType.Opaque));
            finalCanvas = finalSurface.Canvas;
            finalCanvas.Clear(SKColors.White);
            if (orientation == 90)
            {
                finalCanvas.Translate(rotatedWidth, 0);
                finalCanvas.RotateDegrees(90);
            }
            else if (orientation == 180)
            {
                finalCanvas.Translate(rotatedWidth, rotatedHeight);
                finalCanvas.RotateDegrees(180);
            }
            else if (orientation == 270)
            {
                finalCanvas.Translate(0, rotatedHeight);
                finalCanvas.RotateDegrees(270);
            }
            finalCanvas.DrawImage(original, 0, 0);
        }
        else
        {
            finalSurface = SKSurface.Create(info);
            finalCanvas = finalSurface.Canvas;
            finalCanvas.Clear(SKColors.White);
            finalCanvas.DrawImage(original, 0, 0);
        }

        if (noise)
            AddScannerNoise(finalCanvas, finalSurface.Canvas.DeviceClipBounds.Width, finalSurface.Canvas.DeviceClipBounds.Height, random);

        finalImage = finalSurface.Snapshot();
        finalSurface.Dispose();
        return finalImage;
    }

    private static void AddScannerNoise(SKCanvas canvas, int width, int height, Random random)
    {
        using var paint = new SKPaint { Color = new SKColor(80, 80, 80, 45), StrokeWidth = 1, IsAntialias = false };
        var points = Math.Max(150, width * height / 25000);
        for (var i = 0; i < points; i++)
        {
            canvas.DrawPoint(random.Next(width), random.Next(height), paint);
        }
        for (var i = 0; i < 8; i++)
        {
            var x = random.Next(width);
            var y = random.Next(height); canvas.DrawLine(x, y, x + random.Next(-12, 13), y + random.Next(-25, 26), paint);
        }
    }

    private static void DrawDocument(SKCanvas canvas, int width, int height, int dpi, string category, int index, SKColor ink, List<string> truth, ExpectedFields expected)
    {
        var margin = (int)(0.65 * dpi);
        var cursor = new Cursor(margin, margin, width - margin);
        var bodySize = (category == "smallprint" ? 8.2f : 11.5f) * dpi / 72f;
        var headerSize = 16f * dpi / 72f;
        var smallSize = 8.5f * dpi / 72f;
        using var body = TextPaint(ink, bodySize, "Arial");
        using var bold = TextPaint(ink, bodySize * 1.05f, "Arial", bold: true);
        using var header = TextPaint(ink, headerSize, "Arial", bold: true);
        using var small = TextPaint(ink, smallSize, "Arial");
        using var mono = TextPaint(ink, bodySize, "Courier New");

        var number = $"{index + 124}";
        var date = $"0{index % 9 + 1}.11.2026";
        var amount = $"{18450 + index * 137},00";
        var serial = $"SN-HB-{260000 + index * 37}/{(index % 89) + 10}";
        expected.Numbers.Add(number);
        expected.Dates.Add(date);
        if (category != "order")
            expected.Amounts.Add(amount);
        expected.Serials.Add(serial);

        if (category is "memo" or "rotated")
        {
            Center(canvas, header, "СЛУЖЕБНАЯ ЗАПИСКА", width, cursor.Y);
            truth.Add("СЛУЖЕБНАЯ ЗАПИСКА");
            cursor.Advance(headerSize * 2.0f);
            DrawLineText(canvas, body, truth, cursor, $"Номер {number} от {date}");
            DrawLineText(canvas, body, truth, cursor, "Отдел информационных технологий");
            DrawLineText(canvas, body, truth, cursor, $"Серийный номер оборудования: {serial}");
            cursor.Advance(bodySize);
            DrawWrapped(canvas, body, truth, cursor, "Прошу согласовать закупку расходных материалов для отдела сопровождения. В список включены картриджи, кабели, адаптеры и материалы для планового обслуживания рабочих мест.");
            DrawWrapped(canvas, body, truth, cursor, $"Общая плановая сумма закупки составляет {amount} руб. Оплату необходимо выполнить до {date}. Контактный телефон: +7 (495) 555-01-{index % 80 + 10:D2}.");
            DrawWrapped(canvas, body, truth, cursor, "English note: approve the purchase request and keep the original invoice attached to the corporate document flow.");
            cursor.Advance(bodySize * 2);
            DrawLineText(canvas, body, truth, cursor, "Исполнитель: Иванов И. И.                         Подпись: ____________");
        }
        else if (category == "order")
        {
            Center(canvas, header, "ПРИКАЗ", width, cursor.Y);
            truth.Add("ПРИКАЗ");
            cursor.Advance(headerSize * 1.8f);
            DrawLineText(canvas, bold, truth, cursor, $"№ {number}-ОД от {date}");
            DrawLineText(canvas, body, truth, cursor, "О проведении инвентаризации оборудования");
            cursor.Advance(bodySize);
            DrawWrapped(canvas, body, truth, cursor, "На основании плана контрольных мероприятий приказываю провести сверку инвентарных номеров, серийных номеров и фактического места установки оборудования.");
            DrawWrapped(canvas, body, truth, cursor, $"Комиссии представить итоговый акт в срок до {date}. Ответственным назначить Петрову А. С. Контрольный код: {serial}.");
            DrawWrapped(canvas, body, truth, cursor, "Responsible engineer: verify asset labels, serial numbers, docking stations and monitor inventory discrepancies.");
            cursor.Advance(bodySize * 2);
            DrawLineText(canvas, body, truth, cursor, "Руководитель подразделения __________________ /Сидоров В. П./");
        }
        else if (category is "act-table" or "invoice-table")
        {
            var title = category == "act-table" ? "АКТ ВЫПОЛНЕННЫХ РАБОТ" : "СЧЁТ НА ОПЛАТУ";
            Center(canvas, header, title, width, cursor.Y);
            truth.Add(title);
            cursor.Advance(headerSize * 1.8f);
            DrawLineText(canvas, body, truth, cursor, $"Документ № {number} от {date}");
            DrawLineText(canvas, body, truth, cursor, $"Контрагент: ООО «Пример». Реквизит оборудования: {serial}");
            cursor.Advance(bodySize * 0.8f);
            DrawSimpleTable(canvas, mono, truth, cursor, width - 2 * margin, index, amount, expected);
            cursor.Advance(bodySize);
            DrawWrapped(canvas, body, truth, cursor, $"Итого к оплате: {amount} руб., НДС не облагается. Payment reference: INV-{number}-RUB.");
            DrawLineText(canvas, body, truth, cursor, "Подпись сторон: ____________________       М.П.");
        }
        else if (category == "mixed-tech")
        {
            Center(canvas, header, "ТЕХНИЧЕСКАЯ СПЕЦИФИКАЦИЯ", width, cursor.Y);
            truth.Add("ТЕХНИЧЕСКАЯ СПЕЦИФИКАЦИЯ");
            cursor.Advance(headerSize * 1.7f);
            DrawLineText(canvas, bold, truth, cursor, $"Revision {number} / Date {date}");
            DrawLineText(canvas, body, truth, cursor, $"Device serial number: {serial}");
            DrawLineText(canvas, body, truth, cursor, "Model: ProDesk 400 G9, BIOS 02.14, IP 10.20.30.40");
            DrawWrapped(canvas, body, truth, cursor, "Устройство должно быть зарегистрировано в системе учёта до передачи сотруднику. Проверить контрольные суммы, заводские номера и состояние упаковки.");
            DrawWrapped(canvas, body, truth, cursor, "English instructions: attach the asset tag, verify the serial number, update the inventory record and archive the delivery note.");
            DrawWrapped(canvas, body, truth, cursor, $"Сумма поставки {amount} руб.; срок поставки не позднее {date}; код заказа PO-2026-{number}.");
        }
        else if (category == "smallprint")
        {
            Center(canvas, header, "ДОГОВОР — ПРИЛОЖЕНИЕ", width, cursor.Y);
            truth.Add("ДОГОВОР — ПРИЛОЖЕНИЕ");
            cursor.Advance(headerSize * 1.6f);
            DrawWrapped(canvas, small, truth, cursor, $"Приложение № {number} от {date}. Настоящее приложение является неотъемлемой частью договора поставки оборудования и определяет порядок приёмки, сверки серийных номеров и оформления претензий.");
            DrawWrapped(canvas, small, truth, cursor, $"Поставщик обязан передать сопроводительные документы с указанием серийного номера {serial}, количества, стоимости {amount} руб. и даты отгрузки {date}.");
            DrawWrapped(canvas, small, truth, cursor, "Small print English clause: the buyer shall inspect the delivered equipment within five business days and report hidden defects without undue delay.");
            DrawWrapped(canvas, small, truth, cursor, "Десятичные значения записываются через запятую: 0,75; 1,25; 1234,56. Не допускается замена буквы О на цифру 0 в реквизитах.");
        }
        else
        {
            Center(canvas, header, "МНОГОКОЛОНОЧНЫЙ ДОКУМЕНТ", width, cursor.Y);
            truth.Add("МНОГОКОЛОНОЧНЫЙ ДОКУМЕНТ");
            cursor.Advance(headerSize * 1.7f);
            var gap = (int)(0.22 * dpi);
            var columnWidth = (width - 2 * margin - gap) / 2;
            var left = new Cursor(margin, cursor.Y, margin + columnWidth);
            var right = new Cursor(margin + columnWidth + gap, cursor.Y, width - margin);
            DrawLineText(canvas, bold, truth, left, "Колонка 1");
            DrawWrapped(canvas, small, truth, left, $"Акт № {number} от {date}. Сверить серийный номер {serial} и сохранить порядок чтения слева направо.");
            DrawWrapped(canvas, small, truth, left, "Первая колонка содержит русский текст, номера строк и короткие замечания по приёмке оборудования.");
            DrawLineText(canvas, bold, truth, right, "Column 2");
            DrawWrapped(canvas, small, truth, right, $"English column. Amount {amount} RUB, control date {date}, inventory batch SN-{number}.");
            DrawWrapped(canvas, small, truth, right, "The second column must not be interleaved with the first column when reconstructing reading order.");
            truth.Add($"Контрольная сумма документа: {amount}");
            DrawLineText(canvas, body, truth, new Cursor(margin, height - margin * 2, width - margin), $"Контрольная сумма документа: {amount}");
        }
    }

    private static SKPaint TextPaint(SKColor color, float size, string family, bool bold = false)
    {
        return new SKPaint
        {
            Color = color,
            IsAntialias = true,
            TextSize = size,
            Typeface = SKTypeface.FromFamilyName(family, bold ? SKFontStyle.Bold : SKFontStyle.Normal)
        };
    }

    private sealed class Cursor
    {
        public Cursor(float x, float y, float right)
        {
            X = x;
            Y = y;
            Right = right;
        }

        public float X { get; }
        public float Y { get; private set; }
        public float Right { get; }

        public void Advance(float distance) => Y += distance;
    }

    private static void Center(SKCanvas canvas, SKPaint paint, string text, int width, float y)
    {
        var textWidth = paint.MeasureText(text);
        canvas.DrawText(text, (width - textWidth) / 2f, y + paint.TextSize, paint);
    }

    private static void DrawLineText(SKCanvas canvas, SKPaint paint, List<string> truth, Cursor cursor, string text)
    {
        var y = cursor.Y + paint.TextSize;
        canvas.DrawText(text, cursor.X, y, paint);
        truth.Add(text);
        cursor.Advance(paint.TextSize * 1.55f);
    }

    private static void DrawWrapped(SKCanvas canvas, SKPaint paint, List<string> truth, Cursor cursor, string text)
    {
        var maxWidth = cursor.Right - cursor.X;
        foreach (var paragraph in text.Split('\n'))
        {
            var words = paragraph.Split(' ', StringSplitOptions.RemoveEmptyEntries);
            var line = new StringBuilder();
            foreach (var word in words)
            {
                var candidate = line.Length == 0 ? word : line + " " + word;
                if (line.Length > 0 && paint.MeasureText(candidate) > maxWidth)
                {
                    DrawLineText(canvas, paint, truth, cursor, line.ToString());
                    line.Clear().Append(word);
                }
                else
                {
                    if (line.Length > 0) line.Append(' ');
                    line.Append(word);
                }
            }
            if (line.Length > 0)
                DrawLineText(canvas, paint, truth, cursor, line.ToString());
            cursor.Advance(paint.TextSize * 0.35f);
        }
    }

    private static void DrawSimpleTable(SKCanvas canvas, SKPaint paint, List<string> truth, Cursor cursor, int width, int index, string total, ExpectedFields expected)
    {
        var rowHeight = paint.TextSize * 2.0f;
        var columns = new[] { 0.06f, 0.48f, 0.14f, 0.15f, 0.17f };
        var left = cursor.X;
        var top = cursor.Y;
        var rows = new List<string[]>
        {
            new[] { "№", "Наименование", "Кол-во", "Цена", "Сумма" }
        };
        decimal totalValue = 0;
        for (var row = 1; row <= 6; row++)
        {
            var qty = row + index % 3 + 1;
            var price = 950 + row * 315 + index * 7;
            var sum = qty * price;
            totalValue += sum;
            rows.Add(new[] { row.ToString(), $"Картридж CF{250 + row}A / cable-{row}", qty.ToString(), $"{price},00", $"{sum},00" });
            expected.Numbers.Add(qty.ToString());
            expected.Amounts.Add($"{sum},00");
        }
        rows.Add(new[] { "", "ИТОГО", "", "", total });
        expected.TableRows = rows.Select(r => r.ToList()).ToList();
        expected.TableColumnFractions = columns.Select(c => (double)c).ToList();

        using var linePaint = new SKPaint { Color = SKColors.Black, StrokeWidth = Math.Max(1, paint.TextSize / 14f), IsAntialias = false };
        for (var r = 0; r < rows.Count; r++)
        {
            var yText = top + r * rowHeight + paint.TextSize * 1.25f;
            var x = left;
            for (var c = 0; c < rows[r].Length; c++)
            {
                var cellWidth = width * columns[c];
                canvas.DrawText(rows[r][c], x + 4, yText, paint);
                x += cellWidth;
            }
            truth.Add(string.Join(' ', rows[r].Where(v => v.Length > 0)));
        }

        for (var r = 0; r <= rows.Count; r++)
        {
            var y = top + r * rowHeight;
            canvas.DrawLine(left, y, left + width, y, linePaint);
        }
        var xx = left;
        for (var c = 0; c <= columns.Length; c++)
        {
            canvas.DrawLine(xx, top, xx, top + rows.Count * rowHeight, linePaint);
            if (c < columns.Length) xx += width * columns[c];
        }
        cursor.Advance(rows.Count * rowHeight + paint.TextSize);
    }

    private static async Task<int> RunTesseractAsync(string[] args)
    {
        var corpus = Path.GetFullPath(Required(args, "--corpus"));
        var outPath = Path.GetFullPath(Required(args, "--out"));
        var exe = GetArg(args, "--tesseract", @"C:\Program Files\Tesseract-OCR\tesseract.exe");
        var langs = GetArg(args, "--langs", "rus+eng");
        var psm = GetIntArg(args, "--psm", 6);
        var limit = GetIntArg(args, "--limit", 0);
        var split = GetArg(args, "--split", "all");
        var items = LoadCorpus(corpus, split, limit);
        Directory.CreateDirectory(Path.GetDirectoryName(outPath)!);
        await using var output = new StreamWriter(outPath, false, new UTF8Encoding(false));
        var swTotal = Stopwatch.StartNew();
        var index = 0;
        foreach (var item in items)
        {
            index++;
            var imagePath = Path.Combine(corpus, item.Image.Replace('/', Path.DirectorySeparatorChar));
            var result = new OcrResult
            {
                Engine = $"tesseract-5.4.0-cli-psm{psm}-{langs}",
                ImageId = item.Id,
                Image = item.Image,
                StartedAtUtc = DateTimeOffset.UtcNow
            };
            var sw = Stopwatch.StartNew();
            var cpuBefore = Process.GetCurrentProcess().TotalProcessorTime.TotalMilliseconds;
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = exe,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false,
                    CreateNoWindow = true
                };
                psi.ArgumentList.Add(imagePath);
                psi.ArgumentList.Add("stdout");
                psi.ArgumentList.Add("-l");
                psi.ArgumentList.Add(langs);
                psi.ArgumentList.Add("--psm");
                psi.ArgumentList.Add(psm.ToString());
                using var process = Process.Start(psi)!;
                var stdoutTask = process.StandardOutput.ReadToEndAsync();
                var stderrTask = process.StandardError.ReadToEndAsync();
                long peakRss = 0;
                while (!process.HasExited)
                {
                    try
                    {
                        process.Refresh();
                        peakRss = Math.Max(peakRss, process.WorkingSet64);
                    }
                    catch { }
                    await Task.Delay(10);
                }
                await process.WaitForExitAsync();
                result.Text = await stdoutTask;
                var stderr = await stderrTask;
                result.ExitCode = process.ExitCode;
                result.Error = process.ExitCode == 0 ? "" : stderr.Trim();
                result.PeakRssBytes = peakRss;
                result.CpuMs = process.TotalProcessorTime.TotalMilliseconds;
            }
            catch (Exception ex)
            {
                result.Error = ex.Message;
                result.ExitCode = -1;
            }
            sw.Stop();
            result.ElapsedMs = sw.Elapsed.TotalMilliseconds;
            result.CompletedAtUtc = DateTimeOffset.UtcNow;
            await output.WriteLineAsync(JsonSerializer.Serialize(result, JsonOptions));
            if (index % 10 == 0)
                Console.WriteLine($"tesseract {index}/{items.Count}");
        }
        Console.WriteLine($"tesseract done: pages={items.Count}, elapsed={swTotal.Elapsed}, out={outPath}");
        return 0;
    }

    private static async Task<int> RunWindowsOcrAsync(string[] args)
    {
        var corpus = Path.GetFullPath(Required(args, "--corpus"));
        var outPath = Path.GetFullPath(Required(args, "--out"));
        var language = GetArg(args, "--language", "ru-RU");
        var limit = GetIntArg(args, "--limit", 0);
        var split = GetArg(args, "--split", "all");
        var items = LoadCorpus(corpus, split, limit);
        Directory.CreateDirectory(Path.GetDirectoryName(outPath)!);
        await using var output = new StreamWriter(outPath, false, new UTF8Encoding(false));

        var initSw = Stopwatch.StartNew();
        var lang = new Windows.Globalization.Language(language);
        var engine = OcrEngine.TryCreateFromLanguage(lang);
        initSw.Stop();
        Console.WriteLine($"winocr init: available={(engine != null)}, ms={initSw.ElapsedMilliseconds}, maxDimension={OcrEngine.MaxImageDimension}");
        if (engine == null)
            return 3;

        var index = 0;
        foreach (var item in items)
        {
            index++;
            var imagePath = Path.Combine(corpus, item.Image.Replace('/', Path.DirectorySeparatorChar));
            var result = new OcrResult
            {
                Engine = $"windows-media-ocr-{language}",
                ImageId = item.Id,
                Image = item.Image,
                StartedAtUtc = DateTimeOffset.UtcNow
            };
            var sw = Stopwatch.StartNew();
            var cpuBefore = Process.GetCurrentProcess().TotalProcessorTime.TotalMilliseconds;
            try
            {
                var file = await StorageFile.GetFileFromPathAsync(imagePath);
                using var stream = await file.OpenAsync(FileAccessMode.Read);
                var decoder = await BitmapDecoder.CreateAsync(stream);
                using var bitmap = await decoder.GetSoftwareBitmapAsync();
                var ocr = await engine.RecognizeAsync(bitmap);
                var lines = new List<OcrLineResult>();
                var text = new StringBuilder();
                foreach (var line in ocr.Lines)
                {
                    text.AppendLine(line.Text);
                    float minX = float.MaxValue, minY = float.MaxValue, maxX = 0, maxY = 0;
                    foreach (var word in line.Words)
                    {
                        minX = Math.Min(minX, (float)word.BoundingRect.X);
                        minY = Math.Min(minY, (float)word.BoundingRect.Y);
                        maxX = Math.Max(maxX, (float)(word.BoundingRect.X + word.BoundingRect.Width));
                        maxY = Math.Max(maxY, (float)(word.BoundingRect.Y + word.BoundingRect.Height));
                    }
                    lines.Add(new OcrLineResult
                    {
                        Text = line.Text,
                        X = minX,
                        Y = minY,
                        Width = Math.Max(0, maxX - minX),
                        Height = Math.Max(0, maxY - minY),
                        Confidence = null
                    });
                }
                result.Text = text.ToString();
                result.Lines = lines;
                result.ExitCode = 0;
                result.PeakRssBytes = Environment.WorkingSet;
                result.CpuMs = Process.GetCurrentProcess().TotalProcessorTime.TotalMilliseconds - cpuBefore;
            }
            catch (Exception ex)
            {
                result.Error = ex.Message;
                result.ExitCode = -1;
            }
            sw.Stop();
            result.ElapsedMs = sw.Elapsed.TotalMilliseconds;
            result.CompletedAtUtc = DateTimeOffset.UtcNow;
            await output.WriteLineAsync(JsonSerializer.Serialize(result, JsonOptions));
            if (index % 10 == 0)
                Console.WriteLine($"winocr {index}/{items.Count}");
        }
        Console.WriteLine($"winocr done: pages={items.Count}, out={outPath}");
        return 0;
    }

    private static string Required(string[] args, string name)
    {
        var value = GetArg(args, name);
        if (string.IsNullOrWhiteSpace(value))
            throw new ArgumentException($"Missing required argument {name}");
        return value;
    }

    private static List<CorpusItem> LoadCorpus(string corpusDir, string split, int limit)
    {
        var manifest = Path.Combine(corpusDir, "manifest.jsonl");
        if (!File.Exists(manifest))
            throw new FileNotFoundException("manifest.jsonl not found", manifest);
        var items = new List<CorpusItem>();
        foreach (var line in File.ReadLines(manifest))
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            var item = JsonSerializer.Deserialize<CorpusItem>(line, JsonOptions);
            if (item == null) continue;
            if (!string.Equals(split, "all", StringComparison.OrdinalIgnoreCase) &&
                !string.Equals(item.Split, split, StringComparison.OrdinalIgnoreCase)) continue;
            items.Add(item);
            if (limit > 0 && items.Count >= limit) break;
        }
        return items;
    }

    private static int Score(string[] args)
    {
        var corpus = Path.GetFullPath(Required(args, "--corpus"));
        var resultsPath = Path.GetFullPath(Required(args, "--results"));
        var outPath = Path.GetFullPath(Required(args, "--out"));
        var corpusItems = LoadCorpus(corpus, "all", 0).ToDictionary(x => x.Id, x => x);
        var results = new List<OcrResult>();
        foreach (var line in File.ReadLines(resultsPath))
        {
            if (!string.IsNullOrWhiteSpace(line))
            {
                var result = JsonSerializer.Deserialize<OcrResult>(line, JsonOptions);
                if (result != null) results.Add(result);
            }
        }

        // empty results = failed benchmark run, never a valid summary (V3 methodology)
        if (results.Count == 0)
        {
            Console.Error.WriteLine($"BENCHMARK FAILED: results file {resultsPath} contains no records — the run itself failed, scoring an empty result set as a valid benchmark is forbidden");
            return 2;
        }

        var rows = new List<object>();
        foreach (var group in results.GroupBy(x => x.Engine))
        {
            // duplicates: first wins, counted as anomalies
            var byImage = new Dictionary<string, OcrResult>();
            int duplicates = 0;
            foreach (var r in group)
            {
                if (!byImage.TryAdd(r.ImageId, r)) duplicates++;
            }

            // subset-aware scoring: the scored population is restricted to the splits
            // actually present in the results — an intentional `--split dev` run must not
            // count holdout pages as failures (V3 methodology). Within the population,
            // EVERY page is still scored: missing results count as total failure.
            var resultSplits = byImage.Keys.Select(SplitOf).ToHashSet();
            bool hasHoldoutResults = resultSplits.Contains("holdout");
            var population = corpusItems.Values.Where(item =>
            {
                var s = SplitOf(item.Id);
                // holdout items are only in population when the results include holdout pages
                if (s == "holdout") return hasHoldoutResults;
                // dev/validation items are in population when results include non-holdout pages
                return resultSplits.Contains("dev") || resultSplits.Contains("validation");
            }).ToList();
            // results whose ids match no corpus item are anomalies — counted, never silently dropped
            var scored = new List<PageScore>();
            foreach (var item in population)
            {
                if (byImage.TryGetValue(item.Id, out var result))
                    scored.Add(ScorePage(item, result));
                else
                    scored.Add(PageScore.ForMissing(item));
            }

            rows.Add(BuildEngineRow(group.Key, scored, duplicates));
        }
        Directory.CreateDirectory(Path.GetDirectoryName(outPath)!);
        File.WriteAllText(outPath, JsonSerializer.Serialize(rows, JsonOptions), new UTF8Encoding(false));
        Console.WriteLine(JsonSerializer.Serialize(rows, JsonOptions));
        Console.WriteLine($"summary written: {outPath}");
        return 0;
    }

    // split: holdout-* is the truly independent holdout; dev-* splits deterministically
    // into dev/validation by stable hash — validation is for tuning decisions, holdout
    // is touched only for final verification
    private static string SplitOf(string imageId)
    {
        if (imageId.StartsWith("holdout", StringComparison.OrdinalIgnoreCase)) return "holdout";
        unchecked
        {
            int h = 0;
            foreach (var ch in imageId) h = h * 31 + ch;
            return (h & 0xF) < 3 ? "validation" : "dev"; // ~19% validation
        }
    }

    private static object BuildEngineRow(string engine, List<PageScore> scored, int duplicates)
    {
        object SplitMetrics(IEnumerable<PageScore> pages)
        {
            var list = pages.ToList();
            return new
            {
                pages = list.Count,
                coverage = list.Count == 0 ? 0 : (double)list.Count(x => !x.Missing && x.ExitCode == 0 && !string.IsNullOrWhiteSpace(x.Text)) / list.Count,
                cer = Average(list.Select(x => x.Cer)),
                wer = Average(list.Select(x => x.Wer)),
                numbers = FieldMetrics(list, x => x.NumberExpected, x => x.NumberTp, x => x.NumberExtracted),
                dates = FieldMetrics(list, x => x.DateExpected, x => x.DateTp, x => x.DateExtracted),
                amounts = FieldMetrics(list, x => x.AmountExpected, x => x.AmountTp, x => x.AmountExtracted),
                serials = FieldMetrics(list, x => x.SerialExpected, x => x.SerialTp, x => x.SerialExtracted)
            };
        }
        var ok = scored.Where(x => x.ExitCode == 0 && !x.Missing).ToList();
        return new
        {
            engine,
            // corpus caveat: DEV/validation/holdout all come from ONE synthetic generator —
            // holdout is independent only by split, not by source. No real anonymized corpus
            // exists yet; treat split gaps as generator-level evidence only.
            corpusCaveat = "synthetic-single-generator",
            scoredPopulation = scored.Count,
            pages = scored.Count,
            missing = scored.Count(x => x.Missing),
            errors = scored.Count(x => x.ExitCode != 0 || !string.IsNullOrWhiteSpace(x.Error)),
            duplicates,
            coverage = scored.Count == 0 ? 0 : (double)scored.Count(x => !x.Missing && x.ExitCode == 0 && !string.IsNullOrWhiteSpace(x.Text)) / scored.Count,
            cer = Average(scored.Select(x => x.Cer)),
            wer = Average(scored.Select(x => x.Wer)),
            numbers = FieldMetrics(scored, x => x.NumberExpected, x => x.NumberTp, x => x.NumberExtracted),
            dates = FieldMetrics(scored, x => x.DateExpected, x => x.DateTp, x => x.DateExtracted),
            amounts = FieldMetrics(scored, x => x.AmountExpected, x => x.AmountTp, x => x.AmountExtracted),
            serials = FieldMetrics(scored, x => x.SerialExpected, x => x.SerialTp, x => x.SerialExtracted),
            p50Ms = Percentile(ok.Select(x => x.ElapsedMs).ToArray(), 0.50),
            p95Ms = Percentile(ok.Select(x => x.ElapsedMs).ToArray(), 0.95),
            meanMs = Average(ok.Select(x => x.ElapsedMs)),
            maxRssBytes = ok.Select(x => x.PeakRssBytes).DefaultIfEmpty(0).Max(),
            pagesPerMinute = ok.Count == 0 ? 0 : ok.Count / Math.Max(0.001, ok.Sum(x => x.ElapsedMs) / 60000.0),
            splits = new[]
            {
                new { split = "dev", metrics = SplitMetrics(scored.Where(x => SplitOf(x.ImageId) == "dev")) },
                new { split = "validation", metrics = SplitMetrics(scored.Where(x => SplitOf(x.ImageId) == "validation")) },
                new { split = "holdout", metrics = SplitMetrics(scored.Where(x => SplitOf(x.ImageId) == "holdout")) }
            },
            perPage = scored.OrderBy(x => x.ImageId).Select(x => new
            {
                imageId = x.ImageId,
                split = SplitOf(x.ImageId),
                cer = x.Cer,
                wer = x.Wer,
                missing = x.Missing,
                elapsedMs = x.ElapsedMs,
                peakRssBytes = x.PeakRssBytes,
                error = x.Error
            })
        };
    }

    // field metrics: pages WITHOUT the expected field are excluded from the denominator
    // (never counted as vacuous 100%); recall/precision/F1 over exact token matches
    private static object FieldMetrics(List<PageScore> pages, Func<PageScore, int> expectedCount, Func<PageScore, int> tpCount, Func<PageScore, int> extractedCount)
    {
        var withField = pages.Where(x => expectedCount(x) > 0).ToList();
        if (withField.Count == 0)
            return new { pagesWithField = 0, recall = (double?)null, precision = (double?)null, f1 = (double?)null };
        int tp = withField.Sum(tpCount);
        int expected = withField.Sum(expectedCount);
        int extracted = withField.Sum(extractedCount);
        double recall = expected == 0 ? 0 : (double)tp / expected;
        double precision = extracted == 0 ? 0 : (double)tp / extracted;
        double f1 = precision + recall == 0 ? 0 : 2 * precision * recall / (precision + recall);
        return new
        {
            pagesWithField = withField.Count,
            recall,
            precision,
            f1,
            expectedTotal = expected,
            extractedTotal = extracted
        };
    }

private static PageScore ScorePage(CorpusItem item, OcrResult result)
    {
        var reference = NormalizeText(item.GroundTruthText);
        var hypothesis = NormalizeText(result.Text ?? "");
        var failed = result.ExitCode != 0 || !string.IsNullOrWhiteSpace(result.Error) || string.IsNullOrWhiteSpace(result.Text);
        var score = new PageScore
        {
            ImageId = item.Id,
            ElapsedMs = result.ElapsedMs,
            PeakRssBytes = result.PeakRssBytes,
            ExitCode = result.ExitCode,
            Error = result.Error,
            Text = result.Text,
            // failed/empty pages count as total failure — never excluded from quality metrics
            Cer = failed ? 1 : CharErrorRate(reference, hypothesis),
            Wer = failed ? 1 : WordErrorRate(reference, hypothesis)
        };
        score.FillFields(item, hypothesis);
        return score;
    }

    // exact structured-field comparison: a field matches only when a hypothesis token
    // is EXACTLY equal after normalization — substring hits (19272 inside 3192721) do not count
    private static double ExpectedAccuracy(IReadOnlyList<string> expected, string normalizedHypothesis)
    {
        if (expected.Count == 0) return 1;
        var hits = expected.Count(x => FieldHits(normalizedHypothesis, x) > 0);
        return (double)hits / expected.Count;
    }

    // exact structured-field comparison: the field's exact character sequence must appear
    // (whitespace-insensitive) and must NOT be digit-extended on either side — so 19272
    // inside 3192721 is a miss, while glue with letters (a separate WER-level defect) does
    // not hide a correctly recognized digit sequence
    private static readonly System.Collections.Generic.Dictionary<string, System.Text.RegularExpressions.Regex> FieldRegexCache = new();
    private static readonly object FieldRegexLock = new();

    private static int FieldHits(string normalizedHypothesis, string expectedField)
    {
        var norm = NormalizeField(expectedField);
        if (norm.Length == 0) return 0;
        System.Text.RegularExpressions.Regex rx;
        lock (FieldRegexLock)
        {
            if (!FieldRegexCache.TryGetValue(norm, out rx))
            {
                // whitespace-flexible exact sequence: every character must appear in order,
                // optional whitespace allowed between characters (fragmentation tolerance),
                // digit boundaries guard against digit-extension — spaces are NOT stripped,
                // so separate tokens can never glue into false candidates
                var chars = norm.Select(c => System.Text.RegularExpressions.Regex.Escape(c.ToString()));
                var flex = string.Join("\\s*", chars);
                var left = char.IsDigit(norm[0]) ? "(?<!\\d)" : "";
                var right = char.IsDigit(norm[^1]) ? "(?!\\d)" : "";
                rx = new System.Text.RegularExpressions.Regex(left + flex + right, System.Text.RegularExpressions.RegexOptions.Compiled);
                FieldRegexCache[norm] = rx;
            }
        }
        return rx.Matches(normalizedHypothesis).Count;
    }

    private static string NormalizeField(string value)
    {
        var v = (value ?? "").Replace('\u00A0', ' ').Trim();
        v = v.Replace(" ", ""); // spaces inside numbers/amounts are formatting, not content
        return v.TrimEnd('.', ',', ';', ':');
    }

    private static HashSet<string> TokenizeFields(string normalizedText)
    {
        var set = new HashSet<string>(StringComparer.Ordinal);
        foreach (var raw in normalizedText.Split(' ', StringSplitOptions.RemoveEmptyEntries))
        {
            var t = raw.Trim('(', ')', '[', ']', '\"');
            var norm = t.Replace(" ", "").TrimEnd('.', ',', ';', ':');
            if (norm.Length > 0) set.Add(norm);
            // trailing punctuation is ambiguous in OCR text — index both forms
            var hard = t.TrimEnd('.', ',', ';', ':');
            if (hard.Length > 0) set.Add(hard.Replace(" ", ""));
        }
        return set;
    }

private static string NormalizeText(string text)
    {
        return string.Join(' ', (text ?? "").Replace('\u00A0', ' ').Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
    }

    private static double CharErrorRate(string reference, string hypothesis)
    {
        if (reference.Length == 0) return hypothesis.Length == 0 ? 0 : 1;
        return (double)Levenshtein(reference, hypothesis) / reference.Length;
    }

    private static double WordErrorRate(string reference, string hypothesis)
    {
        var r = reference.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        var h = hypothesis.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        if (r.Length == 0) return h.Length == 0 ? 0 : 1;
        return (double)Levenshtein(r, h) / r.Length;
    }

    private static int Levenshtein(string a, string b)
    {
        var previous = new int[b.Length + 1];
        var current = new int[b.Length + 1];
        for (var j = 0; j <= b.Length; j++) previous[j] = j;
        for (var i = 1; i <= a.Length; i++)
        {
            current[0] = i;
            for (var j = 1; j <= b.Length; j++)
            {
                var cost = a[i - 1] == b[j - 1] ? 0 : 1;
                current[j] = Math.Min(Math.Min(current[j - 1] + 1, previous[j] + 1), previous[j - 1] + cost);
            }
            (previous, current) = (current, previous);
        }
        return previous[b.Length];
    }

    private static int Levenshtein(string[] a, string[] b)
    {
        var previous = new int[b.Length + 1];
        var current = new int[b.Length + 1];
        for (var j = 0; j <= b.Length; j++) previous[j] = j;
        for (var i = 1; i <= a.Length; i++)
        {
            current[0] = i;
            for (var j = 1; j <= b.Length; j++)
            {
                var cost = a[i - 1] == b[j - 1] ? 0 : 1;
                current[j] = Math.Min(Math.Min(current[j - 1] + 1, previous[j] + 1), previous[j - 1] + cost);
            }
            (previous, current) = (current, previous);
        }
        return previous[b.Length];
    }

    private static double Average(IEnumerable<double> values)
    {
        var array = values.Where(x => !double.IsNaN(x) && !double.IsInfinity(x)).ToArray();
        return array.Length == 0 ? 0 : array.Average();
    }

    private static double Percentile(double[] values, double percentile)
    {
        if (values.Length == 0) return 0;
        Array.Sort(values);
        var index = (int)Math.Ceiling(percentile * values.Length) - 1;
        return values[Math.Clamp(index, 0, values.Length - 1)];
    }

    private sealed class CorpusItem
    {
        public string Id { get; set; } = "";
        public string Split { get; set; } = "";
        public string Category { get; set; } = "";
        public int Dpi { get; set; }
        public string Image { get; set; } = "";
        public int Width { get; set; }
        public int Height { get; set; }
        public double SkewDegrees { get; set; }
        public int OrientationDegrees { get; set; }
        public bool Noise { get; set; }
        public bool LowContrast { get; set; }
        public List<string> Lines { get; set; } = new();
        public string GroundTruthText { get; set; } = "";
        public ExpectedFields Expected { get; set; } = new();
    }

    private sealed class ExpectedFields
    {
        public List<string> Numbers { get; set; } = new();
        public List<string> Dates { get; set; } = new();
        public List<string> Amounts { get; set; } = new();
        public List<string> Serials { get; set; } = new();
        // structured table ground truth: rows x cols matrix of cell texts exactly as
        // generated — enables cell-level metrics without manual labeling
        public List<List<string>>? TableRows { get; set; }
        // column boundaries as width fractions [c0left, c1left, ...] — the same array the
        // generator draws with, so evaluators can map extracted x positions to columns
        public List<double>? TableColumnFractions { get; set; }
    }

    private sealed class OcrResult
    {
        public string Engine { get; set; } = "";
        public string ImageId { get; set; } = "";
        public string Image { get; set; } = "";
        public DateTimeOffset StartedAtUtc { get; set; }
        public DateTimeOffset CompletedAtUtc { get; set; }
        public double ElapsedMs { get; set; }
        public double CpuMs { get; set; }
        public long PeakRssBytes { get; set; }
        public int ExitCode { get; set; }
        public string Error { get; set; } = "";
        public string Text { get; set; } = "";
        public List<OcrLineResult> Lines { get; set; } = new();
    }

    private sealed class OcrLineResult
    {
        public string Text { get; set; } = "";
        public float X { get; set; }
        public float Y { get; set; }
        public float Width { get; set; }
        public float Height { get; set; }
        public double? Confidence { get; set; }
    }

    private sealed class PageScore
    {
        public bool Missing { get; set; }
        public string? Text { get; set; }
        public int NumberExpected { get; set; }
        public int DateExpected { get; set; }
        public int AmountExpected { get; set; }
        public int SerialExpected { get; set; }
        public int NumberTp { get; set; }
        public int DateTp { get; set; }
        public int AmountTp { get; set; }
        public int SerialTp { get; set; }
        public int NumberExtracted { get; set; }
        public int DateExtracted { get; set; }
        public int AmountExtracted { get; set; }
        public int SerialExtracted { get; set; }

        public static PageScore ForMissing(CorpusItem item)
        {
            var s = new PageScore
            {
                ImageId = item.Id,
                Missing = true,
                ExitCode = -1,
                Error = "missing result for corpus page",
                Cer = 1,
                Wer = 1,
                ElapsedMs = 0
            };
            s.FillFields(item, "");
            return s;
        }

        public void FillFields(CorpusItem item, string normalizedHypothesis)
        {
            NumberExpected = item.Expected.Numbers.Count;
            DateExpected = item.Expected.Dates.Count;
            AmountExpected = item.Expected.Amounts.Count;
            SerialExpected = item.Expected.Serials.Count;
            NumberAccuracy = ExpectedAccuracy(item.Expected.Numbers, normalizedHypothesis);
            DateAccuracy = ExpectedAccuracy(item.Expected.Dates, normalizedHypothesis);
            AmountAccuracy = ExpectedAccuracy(item.Expected.Amounts, normalizedHypothesis);
            SerialAccuracy = ExpectedAccuracy(item.Expected.Serials, normalizedHypothesis);
            var tokens = TokenizeFields(normalizedHypothesis);
            NumberTp = item.Expected.Numbers.Count(x => FieldHits(normalizedHypothesis, x) > 0);
            DateTp = item.Expected.Dates.Count(x => FieldHits(normalizedHypothesis, x) > 0);
            AmountTp = item.Expected.Amounts.Count(x => FieldHits(normalizedHypothesis, x) > 0);
            SerialTp = item.Expected.Serials.Count(x => FieldHits(normalizedHypothesis, x) > 0);
            // extracted candidates per type: dates dd.mm.yyyy-ish, amounts decimal-comma,
            // serials letter+digit mixes, numbers pure digit runs
            // candidates counted with the same digit-boundary semantics as hits,
            // over the compact (whitespace-free) hypothesis — consistent precision denominators
            DateExtracted = System.Text.RegularExpressions.Regex.Matches(normalizedHypothesis, @"(?<!\d)\d{1,2}[./-]\d{1,2}[./-]\d{2,4}(?!\d)").Count;
            AmountExtracted = System.Text.RegularExpressions.Regex.Matches(normalizedHypothesis, @"(?<!\d)\d{1,3}([ \u00A0]?\d{3})*,\d{2}(?!\d)|(?<!\d)\d+,\d{2}(?!\d)").Count;
            SerialExtracted = System.Text.RegularExpressions.Regex.Matches(normalizedHypothesis, @"(?<![\p{L}\d])[\p{L}]*\d[\p{L}\d\-/]{3,}(?![\p{L}\d])").Count;
            NumberExtracted = System.Text.RegularExpressions.Regex.Matches(normalizedHypothesis, @"(?<!\d)\d{3,}(?!\d)").Count;
        }

        public string ImageId { get; set; } = "";
        public double Cer { get; set; }
        public double Wer { get; set; }
        public double NumberAccuracy { get; set; }
        public double DateAccuracy { get; set; }
        public double AmountAccuracy { get; set; }
        public double SerialAccuracy { get; set; }
        public double ElapsedMs { get; set; }
        public long PeakRssBytes { get; set; }
        public int ExitCode { get; set; }
        public string Error { get; set; } = "";
    }
}



