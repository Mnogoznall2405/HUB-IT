using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using Hub.Documents.Ocr;
using Hub.Documents.Ocr.Tesseract;
using Hub.Documents.Pdf;
using Hub.Documents.Structure;

namespace Hub.Documents.Worker;

// Isolated OCR/PDF worker process — designed for Hub.AgentIsolation IsolatedProcess
// launch with AgentIsolationLimits (memory/process/time) and no network access.
//
// Protocol: single-invocation batch mode.
//   hub-documents-worker --pdf <path> --models <dir> --out <jsonl> [--dpi 200] [--maxpages N] [--manifest <path>]
//   hub-documents-worker --image <path> --models <dir> --out <jsonl>
//
// Output: one JSON object per line, page order preserved. All document text is
// untrusted data — never interpreted, never executed, only serialized.
// Exit codes: 0 all pages ok, 2 bad args/input, 3 input limits exceeded,
//             4 processing failure, 5 partial results (some pages error/skipped).
internal static class Program
{
    private const long HardMaxInputBytes = 100L * 1024 * 1024;
    // tesseract word confidence is normalized to 0-1 in the backend (TSV conf/100) — the
    // escalation floor must use the same scale. 0.60 measured: strips above it rarely improve
    // under tessdata-best; below it the best model earns its cost (V5.1 P0.1 regression fix)
    private const double EscalationConfidenceFloor = 0.60;

    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        WriteIndented = false,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };

    public static int Main(string[] args)
    {
        try
        {
            if (args.Length == 0)
            {
                Console.Error.WriteLine("usage: --pdf <path> | --image <path>  plus --models <dir> --out <jsonl>");
                return 2;
            }

            var models = Required(args, "--models");
            var outPath = Required(args, "--out");
            var dpi = GetInt(args, "--dpi", 200);
            var maxPages = GetInt(args, "--maxpages", 500);
            HashSet<int>? pageSelection = null;
            try
            {
                pageSelection = ParsePageSelection(GetArg(args, "--pages"));
            }
            catch (ArgumentException ex)
            {
                Console.Error.WriteLine($"invalid --pages: {ex.Message}");
                return 2;
            }
            var wordlists = GetArg(args, "--wordlists");
            var manifest = GetArg(args, "--manifest");

            // force-killed workers cannot run finally handlers — stale temp dirs from
            // previous crashed runs accumulate (observed in termination test). Reap dirs
            // older than 2h at startup; a dir younger than that may belong to a live
            // concurrent worker and must not be touched.
            CleanupStaleTempDirs();

            var pdfPath = GetArg(args, "--pdf");
            var imagePath = GetArg(args, "--image");
            var inputPath = pdfPath.Length > 0 ? pdfPath : imagePath;
            if (inputPath.Length == 0)
            {
                Console.Error.WriteLine("either --pdf or --image required");
                return 2;
            }

            // input size is validated BEFORE reading bytes and BEFORE loading any models
            // (defect V3.0-3: ReadAllBytes and model load both cost memory proportional to
            // input size / fixed cost — a hostile oversized input must be rejected first)
            if (!File.Exists(inputPath))
            {
                Console.Error.WriteLine("input file not found");
                return 2;
            }
            var inputSize = new FileInfo(inputPath).Length;
            if (inputSize > HardMaxInputBytes)
            {
                Console.Error.WriteLine($"LIMITS: input file {inputSize / 1024 / 1024} MB exceeds {HardMaxInputBytes / 1024 / 1024} MB hard limit");
                return 3;
            }

            var structureModels = GetArg(args, "--structure-models");
            var tessdata = GetArg(args, "--tessdata");
            var tessdataBest = GetArg(args, "--tessdata-best");

            // model/dictionary integrity is verified BEFORE loading — a tampered or corrupt
            // model must never reach the inference session (defect V3.0-8)
            if (manifest.Length > 0)
            {
                var integrity = ModelIntegrity.Verify(manifest, models, wordlists, out var integrityError, structureModels, tessdata, tessdataBest);
                if (!integrity)
                {
                    Console.Error.WriteLine($"INTEGRITY: {integrityError}");
                    return 3;
                }
            }

            if (wordlists.Length > 0 && Directory.Exists(wordlists) && LiteOcrEngine.RespacerInstance == null)
                LiteOcrEngine.RespacerInstance = new WordRespacer(wordlists);

            Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(outPath))!);

            var profile = GetArg(args, "--profile");
            if (profile.Length == 0) profile = "standard";
            var maxCellRuns = GetInt(args, "--maxcellruns", 200);
            var timeoutSec = GetInt(args, "--timeout", 0);
            using var cts = timeoutSec > 0
                ? new CancellationTokenSource(TimeSpan.FromSeconds(timeoutSec))
                : new CancellationTokenSource();

            if (pdfPath.Length > 0)
            {
                // PDF profile dispatch (V5 P0/P1): fast/standard/auto keep the electronic-first
                // pipeline; structure/accurate render each page and run the full structure
                // analysis — scanned PDFs get the same table capabilities as PNG.
                // cancellation/timeout are always honored.
                if (profile is "structure" or "accurate")
                {
                    if (structureModels.Length == 0)
                    {
                        Console.Error.WriteLine("profile structure/accurate requires --structure-models");
                        return 2;
                    }
                    if (manifest.Length == 0)
                    {
                        Console.Error.WriteLine("profile structure/accurate requires --manifest (model integrity verification)");
                        return 2;
                    }
                    return RunPdfStructured(pdfPath, structureModels, models, tessdata, tessdataBest, outPath,
                        accurate: profile == "accurate", maxCellRuns, dpi, maxPages, pageSelection, cts.Token);
                }
                return RunPdf(pdfPath, models, outPath, dpi, maxPages, pageSelection, cts.Token);
            }

            // image path profile dispatch. fast/standard: LiteONNX full-page OCR (the V3 pipeline).
            // structure/accurate: PP-StructureV3 layout+SLANet with cell provenance; accurate adds
            // adaptive cell re-recognition. auto: structure for images (fast is an explicit choice;
            // PDF auto-selection already lives in the electronic-validity decision inside RunPdf).
            // auto (review defect: was unconditional structure): probe with the cheap fast pass —
            // upgrade to structure only when the page shows table-like aligned multi-row geometry;
            // text-dominated pages stay on the cheap path
            var effectiveProfile = profile;
            if (profile == "auto")
            {
                effectiveProfile = "standard";
                try
                {
                    using var probe = new LiteOcrEngine(models, threads: 2, maxSide: 480);
                    var probeLines = probe.Recognize(imagePath, out _);
                    var probeTable = TableExtractor.ExtractTable(probeLines);
                    if (probeTable is { Rows: >= 3, Cols: >= 3 })
                        effectiveProfile = "structure";
                }
                catch { /* probe failure must never block the document — stay standard */ }
            }
            if (effectiveProfile is "structure" or "accurate")
            {
                if (structureModels.Length == 0)
                {
                    Console.Error.WriteLine("profile structure/accurate requires --structure-models");
                    return 2;
                }
                if (manifest.Length == 0)
                {
                    // review defect: model verification must be programmatic, not audit-document-only
                    Console.Error.WriteLine("profile structure/accurate requires --manifest (model integrity verification)");
                    return 2;
                }
                return RunStructuredImage(imagePath, structureModels, models, tessdata, tessdataBest, outPath,
                    accurate: effectiveProfile == "accurate", maxCellRuns, cts.Token);
            }

            // fast vs standard (review defect: they must not be the same algorithm):
            // fast caps recognition input harder and skips the dictionary respacer pass;
            // standard uses full resolution + respacer when wordlists are provisioned
            var fastMode = profile == "fast";
            using var engine = new LiteOcrEngine(models, threads: 2, maxSide: fastMode ? 480 : 768);
            return RunImage(imagePath, engine, outPath);
        }
        catch (InvalidDataException ex)
        {
            Console.Error.WriteLine($"LIMITS: {ex.Message}");
            return 3;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"ERROR: {ex.GetType().Name}: {ex.Message}");
            return 4;
        }
    }

    /// <summary>
    /// Structure/accurate PDF path: renders each page with PDFtoImage and runs the same
    /// structure analysis as PNG input — unified per-page result format regardless of source.
    /// Pages with a valid electronic text layer are still analyzed structurally (the profile
    /// explicitly asks for structure), but analysis cost is bounded by maxPages + cell budget.
    /// </summary>
    static int RunPdfStructured(
        string pdfPath, string structureModels, string ocrModels, string tessdata, string tessdataBest,
        string outPath, bool accurate, int maxCellRuns, int dpi, int maxPages,
        HashSet<int>? pageSelection, CancellationToken cancellationToken)
    {
        var pdfBytes = File.ReadAllBytes(pdfPath);
        if (pdfBytes.Length > PdfPipelineOptions.HardMaxPdfBytes)
            throw new InvalidDataException("PDF exceeds size limit");
        // unified limits (P0.4): same hard clamps as the electronic pipeline — no bypass path
        dpi = Math.Clamp(dpi, PdfPipelineOptions.HardMinDpi, PdfPipelineOptions.HardMaxDpi);
        maxPages = Math.Clamp(maxPages, 1, PdfPipelineOptions.HardMaxPages);

        // lazy backends — created only when accurate actually runs, disposed in reverse order
        LiteOcrEngine? lite = null;
        TesseractOcrBackend? tessFast = null;
        TesseractOcrBackend? tessBest = null;
        var engineErrors = new List<string>();
        var rowRunsUsed = 0;
        var rowEscalations = 0;
        try
        {
            DocumentStructureAnalyzer? analyzerAccurate = null;
            if (accurate)
            {
                var rowRunsLeft = Math.Clamp(maxCellRuns, 0, 1000);
                // no LiteONNX here (P0.8): the accurate-PDF cascade is tesseract-only — loading
                // an unused engine cost 200+ MB RSS and seconds of cold start for zero votes
                if (tessdata.Length > 0 && Directory.Exists(tessdata))
                {
                    tessFast = new TesseractOcrBackend(tessdata);
                    var bestDir = tessdataBest;
                    if (Directory.Exists(bestDir))
                        tessBest = new TesseractOcrBackend(bestDir);
                }
                RowStripRecognizer? cascade = null;
                if (tessFast != null)
                {
                    cascade = png =>
                    {
                        if (rowRunsLeft <= 0)
                            return new RowRecognition(Array.Empty<RowWord>(), "budget-exhausted");
                        rowRunsLeft--;
                        rowRunsUsed++;
                        cancellationToken.ThrowIfCancellationRequested();
                        try
                        {
                            var fast = tessFast.RecognizePng(png, TesseractPsm.SingleBlock);
                            var words = fast.Words.Select(w => new RowWord(w.Text, w.X, w.X + w.Width, w.Y, w.Height, w.Confidence)).ToList();
                            var meanConf = words.Count > 0 ? words.Average(w => w.Confidence) : 0;
                            if (words.Count > 0 && meanConf >= EscalationConfidenceFloor)
                                return new RowRecognition(words, "tessfast-psm6");
                            if (tessBest == null || rowRunsLeft <= 0)
                                return new RowRecognition(words, "tessfast-psm6-lowconf");
                            rowRunsLeft--;
                            rowRunsUsed++;
                            rowEscalations++;
                            var best = tessBest.RecognizePng(png, TesseractPsm.SingleBlock);
                            var bestWords = best.Words.Select(w => new RowWord(w.Text, w.X, w.X + w.Width, w.Y, w.Height, w.Confidence)).ToList();
                            return bestWords.Count > 0 && bestWords.Average(w => w.Confidence) >= meanConf
                                ? new RowRecognition(bestWords, "tessbest-psm6-escalated")
                                : new RowRecognition(words, "tessfast-psm6-kept");
                        }
                        catch (OperationCanceledException) { throw; }
                        catch (Exception ex)
                        {
                            engineErrors.Add("rowcascade: " + ex.GetType().Name);
                            return new RowRecognition(Array.Empty<RowWord>(), "error");
                        }
                    };
                }
                analyzerAccurate = new DocumentStructureAnalyzer(structureModels)
                {
                    RowRecognizers = cascade != null ? new RowStripRecognizer[] { cascade } : null
                };
            }
            using var analyzer = analyzerAccurate ?? new DocumentStructureAnalyzer(structureModels);

            {
                using var output = new StreamWriter(outPath, false, new UTF8Encoding(false));
                using var doc = UglyToad.PdfPig.PdfDocument.Open(pdfBytes);
                var pageCount = 0;
                var failed = 0;
                IEnumerable<UglyToad.PdfPig.Content.Page> pagesToProcess;
                if (pageSelection != null)
                {
                    if (pageSelection.Count > maxPages)
                        throw new InvalidDataException($"page selection exceeds the {maxPages} page limit");
                    var available = new HashSet<int>();
                    foreach (var pg in doc.GetPages())
                        available.Add(pg.Number);
                    var missingPages = pageSelection.Where(w => !available.Contains(w)).OrderBy(w => w).ToArray();
                    if (missingPages.Length > 0)
                        throw new InvalidDataException($"requested pages do not exist in the document: {string.Join(",", missingPages)}");
                    pagesToProcess = doc.GetPages().Where(pg => pageSelection.Contains(pg.Number));
                }
                else
                {
                    pagesToProcess = doc.GetPages().Take(maxPages);
                }
                foreach (var page in pagesToProcess)
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    pageCount++;
                    try
                    {
                        // in-memory rendering (P0.6): no temp PNG files — documents must not
                        // leave residue on disk; the analyzer accepts bytes directly
                        byte[] pngBytes;
                        using (var ms = new MemoryStream())
                        {
                            PDFtoImage.Conversion.SavePng(ms, pdfBytes, page.Number - 1, options: new PDFtoImage.RenderOptions { Dpi = dpi });
                            pngBytes = ms.ToArray();
                        }
                        var analyzed = analyzer.AnalyzeAsync(pngBytes, cancellationToken).GetAwaiter().GetResult();
                        output.WriteLine(JsonSerializer.Serialize(new
                        {
                            pdf = Path.GetFileName(pdfPath),
                            page = page.Number,
                            method = "structure-ocr",
                            analysisScale = analyzed.AnalysisScale,
                            blocks = analyzed.Blocks.Select(b => new
                            {
                                b.Type, b.Order, b.X, b.Y, b.Width, b.Height,
                                text = b.CorrectedText,
                                rows = b.CorrectedTableRows,
                                warnings = b.Warnings,
                                cells = b.Cells?.Select(c => new
                                {
                                    c.Row, c.Column, raw = c.RawText, corrected = c.CorrectedText,
                                    alt = c.AltText, altEngine = c.AltEngine, reason = c.CorrectionReason,
                                    assumption = c.CorrectionIsAssumption,
                                    x = c.BoundsX, y = c.BoundsY, w = c.BoundsWidth, h = c.BoundsHeight
                                })
                            }),
                            text = string.Join("\n", analyzed.Blocks.OrderBy(b => b.Order).Select(b => b.CorrectedText))
                        }, JsonOptions));
                    }
                    catch (OperationCanceledException) { throw; }
                    catch (Exception ex)
                    {
                        failed++;
                        output.WriteLine(JsonSerializer.Serialize(new
                        {
                            pdf = Path.GetFileName(pdfPath),
                            page = page.Number,
                            method = "error",
                            partial = true,
                            warnings = new[] { "page analysis failed: " + ex.GetType().Name }
                        }, JsonOptions));
                    }
                }
                // no silent truncation (P0.5): a document cut by maxPages is partial by definition
                var totalPages = doc.GetPages().Count();
                var truncated = totalPages > maxPages;
                Console.WriteLine($"done: pages={pageCount} total={totalPages} truncated={truncated} failed={failed} rowRuns={rowRunsUsed} escalations={rowEscalations} engineErrors={engineErrors.Count}");
                return failed > 0 || truncated ? 5 : 0;
            }
        }
        finally
        {
            lite?.Dispose();
            tessFast?.Dispose();
            tessBest?.Dispose();
        }
    }

    private static int RunPdf(string pdfPath, string modelsDir, string outPath, int dpi, int maxPages, HashSet<int>? pageSelection = null, CancellationToken cancellationToken = default)
    {
        var pdfBytes = File.ReadAllBytes(pdfPath);
        // lazy engine factory: pure electronic-text PDFs never load OCR models —
        // saves ~1-2 s cold start and 200+ MB RSS for the common corporate case
        using var processor = new PdfDocumentProcessor(
            () => new LiteOcrEngine(modelsDir, threads: 2, maxSide: 768),
            new PdfPipelineOptions { Dpi = dpi, MaxPages = maxPages, SelectedPages = pageSelection });
        var results = processor.Process(pdfBytes, cancellationToken);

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
                orientationDegrees = r.OrientationDegrees,
                skewDegrees = r.SkewDegrees,
                pageWidthPt = r.PageWidthPt,
                pageHeightPt = r.PageHeightPt,
                pageRotation = r.PageRotation,
                renderDpi = r.RenderDpi,
                lines = r.Lines,
                table = r.Table,
                warnings = r.Warnings,
                elapsedMs = r.ElapsedMs,
                chars = r.Text.Length,
                rawText = r.RawText,
                text = r.Text
            }, JsonOptions));
        }

        // explicit partial-result semantics: any error/skipped/partial page means the
        // output is NOT the complete document — callers must not treat it as complete
        int failed = results.Count(r => r.Method == "error");
        int partial = results.Count(r => r.IsPartial && r.Method != "error");
        Console.WriteLine($"done: pages={results.Count} failed={failed} partial={partial}");
        return failed > 0 || partial > 0 ? 5 : 0;
    }

    private static int RunImage(string imagePath, LiteOcrEngine engine, string outPath)
    {
        var lines = engine.Recognize(imagePath, out var transform);
        using var output = new StreamWriter(outPath, false, new UTF8Encoding(false));
        output.WriteLine(JsonSerializer.Serialize(new
        {
            image = Path.GetFileName(imagePath),
            orientationDegrees = transform.OrientationDegrees,
            skewDegrees = transform.SkewDegrees,
            lines = lines.Select(l => new { l.Text, l.RawText, l.X, l.Y, l.Width, l.Height }).ToArray(),
            table = TableExtractor.ExtractTable(lines),
            text = string.Join("\n", lines.Select(l => l.Text)),
            rawText = string.Join("\n", lines.Select(l => l.RawText))
        }, JsonOptions));
        Console.WriteLine("done: 1 image");
        return 0;
    }

    private static int RunStructuredImage(
        string imagePath, string structureModels, string ocrModels, string tessdata, string tessdataBest,
        string outPath, bool accurate, int maxCellRuns, CancellationToken cancellationToken)
    {
        // cell re-recognition budget: hard cap regardless of trigger behavior — accurate must
        // never degrade into re-recognizing every cell of a pathological document
        var cellRunsLeft = Math.Clamp(maxCellRuns, 0, 1000);

        LiteOcrEngine? lite = null;
        TesseractOcrBackend? tess = null;
        TesseractOcrBackend? tessBest = null;
        try
        {
            var engineErrors = new List<string>();
            var cellRunsUsed = 0;
            var budgetExhausted = 0;
            Func<byte[], CellRecognitionResult>? recognizer = null;
            if (accurate)
            {
                // measured on the full corpus (V5.1 P1): isolated-cell crop re-recognition
                // produced 0 correct and 34 destroyed cells — empty cells gain border artifacts
                // like "|" and numeric overrides lack row context. the lite engine (200+ MB)
                // is no longer loaded here at all; corrections come from row-level strips only.
                if (tessdata.Length > 0 && Directory.Exists(tessdata))
                    tess = new TesseractOcrBackend(tessdata);
                recognizer = png =>
                {
                    if (cellRunsLeft <= 0)
                    {
                        budgetExhausted++;
                        return new CellRecognitionResult("", 0, "budget-exhausted");
                    }
                    cellRunsLeft--; // single-threaded sequential cell loop — no interlocked needed
                    cellRunsUsed++;
                    cancellationToken.ThrowIfCancellationRequested();
                    string text = "";
                    double conf = 0;
                    var engineName = "liteonnx-hub";
                    if (lite != null)
                    {
                        try
                        {
                            using var ms = new MemoryStream(png);
                            using var bmp = new System.Drawing.Bitmap(ms);
                            var lines = lite.RecognizeBitmap(bmp, out _);
                            text = string.Join(" ", lines.Select(l => l.Text)).Trim();
                            conf = lines.Count > 0 ? lines.Where(l => l.Confidence.HasValue).Select(l => l.Confidence!.Value).DefaultIfEmpty(0).Average() : 0;
                        }
                        catch (OperationCanceledException) { throw; } // review defect: cancellation must never be swallowed
                        catch (Exception ex) { engineErrors.Add("liteonnx: " + ex.GetType().Name); text = ""; }
                    }
                    // tesseract second opinion when liteonnx produced nothing — engines are
                    // complementary by evidence, not interchangeable by confidence
                    if (text.Length == 0 && tess != null)
                    {
                        try
                        {
                            var tr = tess.RecognizePng(png, TesseractPsm.SingleBlock);
                            text = tr.Text.Replace("\n", " ").Trim();
                            conf = tr.MeanConfidence;
                            engineName = "tesseract-fallback";
                        }
                        catch (OperationCanceledException) { throw; }
                        catch (Exception ex) { engineErrors.Add("tesseract: " + ex.GetType().Name); }
                    }
                    return new CellRecognitionResult(text, conf, engineName);
                };
            }

            // row-level recognition (V5 P0/P2): cascade — fast first, best only on poor quality.
            // row budget is a hard cap shared with the cell budget family; cancellation is never
            // swallowed; engine failures land in diagnostics, never abort the document.
            var rowRunsLeft = accurate ? 200 : 0; // rows x escalations worst-case cap per document
            var rowRunsUsed = 0;
            var rowEscalations = 0;
            RowStripRecognizer? rowCascade = null;
            if (accurate && tess != null)
            {
                var tessdataBestDir = tessdataBest;
                if (Directory.Exists(tessdataBestDir))
                    tessBest = new TesseractOcrBackend(tessdataBestDir);
                rowCascade = png =>
                {
                    if (rowRunsLeft <= 0)
                        return new RowRecognition(Array.Empty<RowWord>(), "budget-exhausted");
                    rowRunsLeft--;
                    rowRunsUsed++;
                    cancellationToken.ThrowIfCancellationRequested();
                    try
                    {
                        var fast = tess.RecognizePng(png, TesseractPsm.SingleBlock);
                        var words = fast.Words
                            .Select(w => new RowWord(w.Text, w.X, w.X + w.Width, w.Y, w.Height, w.Confidence))
                            .ToList();
                        var meanConf = words.Count > 0 ? words.Average(w => w.Confidence) : 0;
                        // escalation trigger: empty recognition or low mean confidence — measured
                        // tesseract confidence is within-engine comparable, unlike cross-engine
                        if (words.Count > 0 && meanConf >= EscalationConfidenceFloor)
                            return new RowRecognition(words, "tessfast-psm6");
                        if (tessBest == null || rowRunsLeft <= 0)
                            return new RowRecognition(words, "tessfast-psm6-lowconf");
                        rowRunsLeft--;
                        rowRunsUsed++;
                        rowEscalations++;
                        var best = tessBest.RecognizePng(png, TesseractPsm.SingleBlock);
                        var bestWords = best.Words
                            .Select(w => new RowWord(w.Text, w.X, w.X + w.Width, w.Y, w.Height, w.Confidence))
                            .ToList();
                        // keep the better within-tesseract result — confidence IS comparable here
                        return bestWords.Count > 0 && bestWords.Average(w => w.Confidence) >= meanConf
                            ? new RowRecognition(bestWords, "tessbest-psm6-escalated")
                            : new RowRecognition(words, "tessfast-psm6-kept");
                    }
                    catch (OperationCanceledException) { throw; }
                    catch (Exception ex)
                    {
                        engineErrors.Add("rowcascade: " + ex.GetType().Name);
                        return new RowRecognition(Array.Empty<RowWord>(), "error");
                    }
                };
            }

            using var analyzer = new DocumentStructureAnalyzer(structureModels)
            {
                CellRecognizer = null, // crop pass disabled by measurement — see above
                RowRecognizers = rowCascade != null ? new RowStripRecognizer[] { rowCascade } : null
            };

            var page = analyzer.AnalyzeAsync(imagePath, cancellationToken).GetAwaiter().GetResult();
            using var output = new StreamWriter(outPath, false, new UTF8Encoding(false));
            output.WriteLine(JsonSerializer.Serialize(new
            {
                image = Path.GetFileName(imagePath),
                profile = accurate ? "accurate" : "structure",
                analysisScale = page.AnalysisScale,
                blocks = page.Blocks.Select(b => new
                {
                    b.Type, b.Order, b.X, b.Y, b.Width, b.Height,
                    text = b.CorrectedText,
                    rawText = b.RawText,
                    b.Confidence,
                    rows = b.CorrectedTableRows,
                    warnings = b.Warnings,
                    cells = b.Cells?.Select(c => new
                    {
                        c.Row, c.Column,
                        raw = c.RawText,
                        corrected = c.CorrectedText,
                        reason = c.CorrectionReason,
                        assumption = c.CorrectionIsAssumption,
                        alt = c.AltText,
                        altEngine = c.AltEngine,
                        altConfidence = c.AltConfidence,
                        alternatives = c.Alternatives,
                        x = c.BoundsX, y = c.BoundsY, w = c.BoundsWidth, h = c.BoundsHeight
                    }).ToList()
                }).ToList(),
                text = string.Join("\n", page.Blocks.OrderBy(b => b.Order).Select(b => b.CorrectedText)),
                cellRecognition = accurate ? new { runsUsed = cellRunsUsed, budget = maxCellRuns, budgetExhausted, rowRunsUsed, rowEscalations, engineErrors } : null
            }, JsonOptions));
            Console.WriteLine("done: 1 image (structured)");
            return 0;
        }
        finally
        {
            lite?.Dispose();
            tess?.Dispose();
            tessBest?.Dispose();
        }
    }

    private static void CleanupStaleTempDirs()
    {
        try
            {
                var temp = Path.GetTempPath();
                foreach (var dir in Directory.EnumerateDirectories(temp, "hubdocpdf-*"))
                {
                    try
                    {
                        if (Directory.GetLastWriteTimeUtc(dir) < DateTime.UtcNow.AddHours(-2))
                            Directory.Delete(dir, recursive: true);
                    }
                    catch
                    {
                        // best effort — a locked or shared dir must never fail the run
                    }
                }
            }
            catch
            {
                // best effort
            }
        }

    private static string GetArg(string[] args, string name)
    {
        for (var i = 0; i < args.Length - 1; i++)
            if (string.Equals(args[i], name, StringComparison.OrdinalIgnoreCase)) return args[i + 1];
        return "";
    }

        // parses '1-3,7' style ranges into a 1-based page set; invalid input is a hard usage
    // error — silent partial selection is forbidden by contract
    private static HashSet<int>? ParsePageSelection(string spec)
    {
        if (spec.Length == 0) return null;
        if (spec.Length > 200)
            throw new ArgumentException("page selection spec too long");
        var result = new HashSet<int>();
        foreach (var part in spec.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var dash = part.IndexOf('-');
            if (dash > 0)
            {
                if (!int.TryParse(part[..dash], out var from) || !int.TryParse(part[(dash + 1)..], out var to) || from < 1 || to < from || to - from > 500)
                    throw new ArgumentException($"invalid page range: {part}");
                for (var n = from; n <= to; n++) result.Add(n);
            }
            else
            {
                if (!int.TryParse(part, out var single) || single < 1 || single > 100000)
                    throw new ArgumentException($"invalid page number: {part}");
                result.Add(single);
            }
        }
        return result.Count > 0 ? result : null;
    }

private static int GetInt(string[] args, string name, int def)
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
