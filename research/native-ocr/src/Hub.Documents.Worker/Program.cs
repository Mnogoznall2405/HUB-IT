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
    private static FileStream OpenPdfReadStream(string path)
        => new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);

        // cooperative output cap: the host parser hard-caps result bytes, but a cooperative worker
        // stops emitting before the host ever sees overflow — lines are always completed whole
        // (JSONL validity is preserved), the flag is checked per page and remaining pages are
        // skipped with the document marked partial. Default sits below the host budget.
        private sealed class CooperativeOutputBudget
        {
            private readonly long _limit;
            public long Written;
            public bool OverBudget;

            public CooperativeOutputBudget(long limit) => _limit = limit;

            public void Account(string line)
            {
                Written += System.Text.Encoding.UTF8.GetByteCount(line) + 1;
                if (Written > _limit)
                    OverBudget = true;
            }
        }

        private const long DefaultOutputBudgetBytes = 7L * 1024 * 1024;

        // HUB_OCR_OUTBUDGET (MB): research/ops override of the cooperative output budget.
        // 0 disables the budget entirely (unlimited) — large-document benchmarking only;
        // the production default stays 7MB host protection. Integer parse is culture-safe.
        private static long OutputBudgetBytes()
        {
            if (long.TryParse(Environment.GetEnvironmentVariable("HUB_OCR_OUTBUDGET"),
                    System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out var mb))
                return mb <= 0 ? long.MaxValue : mb * 1024 * 1024;
            return DefaultOutputBudgetBytes;
        }

        private static void WriteAccounted(StreamWriter output, CooperativeOutputBudget budget, string line)
        {
            // complete lines only: the line is written whole, then accounted — never truncate mid-JSON
            output.WriteLine(line);
            budget.Account(line);
            // cancellation durability: flush per record so host-kill cancellation loses at most
            // the in-flight page. per-record flush cost is negligible against multi-second pages
            // while an unflushed buffer could silently drop several completed pages on kill.
            output.Flush();
        }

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

    // Usage-time integrity gate. Verification is deliberately lazy: an electronic PDF that
    // never needs OCR does not require model files, but the instant a backend is about to
    // load its first byte the matching manifest kind must verify completely. There is no
    // bypass through profile selection, optional directories or lazy engine construction.
    private sealed class WorkerIntegrity
    {
        private readonly string _manifest;
        private readonly string _models;
        private readonly string _wordlists;
        private readonly string _structureModels;
        private readonly string _tessdata;
        private readonly string _tessdataBest;
        private readonly HashSet<string> _verified = new(StringComparer.Ordinal);

        public WorkerIntegrity(string manifest, string models, string wordlists, string structureModels, string tessdata, string tessdataBest)
        {
            _manifest = manifest;
            _models = models;
            _wordlists = wordlists;
            _structureModels = structureModels;
            _tessdata = tessdata;
            _tessdataBest = tessdataBest;
        }

        public void Ensure(string kind, string? liteRecognizerFile = null)
        {
            if (_verified.Contains(kind)) return;
            if (_manifest.Length == 0)
                throw new ModelIntegrityException($"backend '{kind}' requires --manifest (fail-closed model verification)");
            if (!ModelIntegrity.Verify(
                    _manifest, _models, _wordlists, out var error,
                    _structureModels, _tessdata, _tessdataBest,
                    requiredKinds: new[] { kind },
                    liteRecognizerFile: liteRecognizerFile))
                throw new ModelIntegrityException(error);
            _verified.Add(kind);
        }
    }

    // Explicit recognizer selection (P2): each entry is a first-class model file under its
    // own name — never a substituted file. PP-OCRv5/v6 cyrillic exports share the exact same
    // 850-entry charset ordering plus CTC layout (0=blank, 851=space), verified empirically on
    // the ru-ocr-hard corpus — hence the shared keys file. The decoder contract is identical;
    // preprocessing (BGR, height 48, aspect-preserving width) is engine-level and shared.
    private static (string modelFile, string keysFile) ResolveRecognizer(string name) => name switch
    {
        "v5" => ("cyrillic_PP-OCRv5_mobile_rec.onnx", "cyrillic_keys.txt"),
        // v6tiny is the validated default (acceptance-v2 macroCER 0.1372, all matrices
        // ran it); empty/absent selection resolves here. v5 stays as explicit rollback.
        "" or "v6tiny" => ("PP-OCRv6_tiny_rec_cyrillic.onnx", "cyrillic_keys.txt"),
        "v6medium" => ("PP-OCRv6_medium_rec_cyrillic.onnx", "cyrillic_keys.txt"),
        _ => throw new ArgumentException($"unknown --recognizer '{name}' (expected v5|v6tiny|v6medium)"),
    };

    private static string _wordlistsPath = "";

    private static LiteOcrEngine CreateVerifiedLiteEngine(WorkerIntegrity integrity, string modelsDir, int threads, int maxSide, string recognizer = "")
    {
        // resolve before verifying: the manifest must cover the recognizer that will
        // actually load — verifying a different recognizer variant leaves the real one unchecked
        var (modelFile, keysFile) = ResolveRecognizer(recognizer);
        integrity.Ensure(ModelIntegrity.KindLiteOnnx, modelFile);
        // worker-owned wordlist loading happens explicitly after dictionary verification;
        // the library's implicit ../../wordlists fallback must not bypass the manifest
if (LiteOcrEngine.RespacerInstance == null && _wordlistsPath.Length > 0 && Directory.Exists(_wordlistsPath))
        {
            integrity.Ensure(ModelIntegrity.KindDictionary);
            LiteOcrEngine.RespacerInstance = new WordRespacer(_wordlistsPath);
        }
        return new LiteOcrEngine(modelsDir, threads, maxSide, loadImplicitWordlists: false, modelFile, keysFile);
    }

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

            // cheap corrupt-input rejection at the very head of the image pipeline — before
            // integrity hashing, wordlist loading and ONNX session creation. Measured: junk
            // input previously cost the entire ~1.6s cold start because the first decode
            // attempt happened deep inside the engine after all initialization paid for
            if (imagePath.Length > 0 && pdfPath.Length == 0)
            {
                try
                {
                    ValidateImageInputEarly(imagePath);
                }
                catch (InvalidDataException ex)
                {
                    Console.Error.WriteLine($"INPUT: {ex.Message}");
                    return 3;
                }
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

            // Preserve the historical worker wordlist layout (models/<backend>/../../wordlists),
            // but make it explicit so the dictionary bytes are verified before WordRespacer reads
            // them. An explicit --wordlists path never falls back to another directory.
            if (wordlists.Length == 0)
            {
                var implicitWordlists = Path.GetFullPath(Path.Combine(models, "..", "..", "wordlists"));
                if (Directory.Exists(implicitWordlists)) wordlists = implicitWordlists;
            }
            var integrity = new WorkerIntegrity(manifest, models, wordlists, structureModels, tessdata, tessdataBest);

            // dictionary construction is lazy (P2): the path is stored, actual loading
            // happens inside CreateVerifiedLiteEngine on first OCR use — pure
            // electronic-text PDFs never pay the load+verify cost. Integrity
            // verification still precedes first use, preserving the security chain.
            _wordlistsPath = wordlists;

            Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(outPath))!);

            var profile = GetArg(args, "--profile");
            if (profile.Length == 0) profile = "standard";
            var maxCellRuns = GetInt(args, "--maxcellruns", 200);
            var recognizer = GetArg(args, "--recognizer");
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
                        accurate: profile == "accurate", maxCellRuns, dpi, maxPages, pageSelection, integrity, cts.Token);
                }
                return RunPdf(pdfPath, models, outPath, dpi, maxPages, pageSelection, integrity, cts.Token, recognizer);
            }

            // image path profile dispatch. fast/standard: LiteONNX full-page OCR (the V3 pipeline).
            // structure/accurate: PP-StructureV3 layout+SLANet with cell provenance; accurate adds
            // row-strip re-recognition. auto: structure for images (fast is an explicit choice;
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
                    using var probe = CreateVerifiedLiteEngine(integrity, models, threads: 2, maxSide: 480, recognizer);
                    var probeLines = probe.Recognize(imagePath, out _);
                    var probeTable = TableExtractor.ExtractTable(probeLines);
                    if (probeTable is { Rows: >= 3, Cols: >= 3 })
                        effectiveProfile = "structure";
                }
                catch (ModelIntegrityException) { throw; } // fail-closed: integrity is never a probe fallback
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
                return RunStructuredImage(imagePath, structureModels, tessdata, tessdataBest, outPath,
                    accurate: effectiveProfile == "accurate", maxCellRuns, integrity, cts.Token);
            }

            // fast vs standard (review defect: they must not be the same algorithm):
            // fast caps recognition input harder and skips the dictionary respacer pass;
            // standard uses full resolution + respacer when wordlists are provisioned
            var fastMode = profile == "fast";
            var maxSideOverride = int.TryParse(Environment.GetEnvironmentVariable("HUB_OCR_MAXSIDE"), out var mso) ? mso : 0;
            var threadsOverride = int.TryParse(Environment.GetEnvironmentVariable("HUB_OCR_THREADS"), out var tnov) && tnov >= 1 ? tnov : 2;
            using var engine = CreateVerifiedLiteEngine(integrity, models, threads: threadsOverride, maxSide: maxSideOverride > 0 ? maxSideOverride : 960, recognizer);
            return RunImage(imagePath, engine, outPath);
        }
        catch (ModelIntegrityException ex)
        {
            Console.Error.WriteLine($"INTEGRITY: {ex.Message}");
            return 3;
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
    /// explicitly asks for structure), but analysis cost is bounded by maxPages + row budget.
    /// </summary>
    static int RunPdfStructured(
        string pdfPath, string structureModels, string ocrModels, string tessdata, string tessdataBest,
        string outPath, bool accurate, int maxCellRuns, int dpi, int maxPages,
        HashSet<int>? pageSelection, WorkerIntegrity integrity, CancellationToken cancellationToken)
    {
        var pdfLength = new FileInfo(pdfPath).Length;
        if (pdfLength > PdfPipelineOptions.HardMaxPdfBytes)
            throw new InvalidDataException("PDF exceeds size limit");
        // unified limits (P0.4): same hard clamps as the electronic pipeline — no bypass path
        dpi = Math.Clamp(dpi, PdfPipelineOptions.HardMinDpi, PdfPipelineOptions.HardMaxDpi);
        maxPages = Math.Clamp(maxPages, 1, PdfPipelineOptions.HardMaxPages);

        // lazy backends — created only when accurate actually runs, disposed in reverse order
        TesseractOcrBackend? tessFast = null;
        TesseractOcrBackend? tessBest = null;
        var engineErrors = new List<string>();
        var rowRunsUsed = 0;
        var rowEscalations = 0;
        try
        {
            integrity.Ensure(ModelIntegrity.KindStructure);
            DocumentStructureAnalyzer? analyzerAccurate = null;
            if (accurate)
            {
                var rowRunsLeft = Math.Clamp(maxCellRuns, 0, 1000);
                // no LiteONNX here (P0.8): the accurate-PDF cascade is tesseract-only — loading
                // an unused engine cost 200+ MB RSS and seconds of cold start for zero votes
                if (tessdata.Length > 0)
                {
                    integrity.Ensure(ModelIntegrity.KindTessdataFast);
                    tessFast = new TesseractOcrBackend(tessdata);
                    if (tessdataBest.Length > 0)
                    {
                        integrity.Ensure(ModelIntegrity.KindTessdataBest);
                        tessBest = new TesseractOcrBackend(tessdataBest);
                    }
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
                var outputBudget = new CooperativeOutputBudget(OutputBudgetBytes());
                using var pigValidateStream = OpenPdfReadStream(pdfPath);
                using var doc = UglyToad.PdfPig.PdfDocument.Open(pigValidateStream);
                var pageCount = 0;
                var failed = 0;
                var partial = 0;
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
                    if (outputBudget.OverBudget)
                    {
                        // cooperative stop: remaining pages are unprocessed — the document is partial
                        partial++;
                        Console.WriteLine("output budget reached: remaining pages skipped");
                        break;
                    }
                    pageCount++;
                    try
                    {
                        // structured rendering uses the same pre-rasterization budget as the
                        // electronic pipeline — no alternate pixel-bomb path through profiles
                        if (PdfRenderLimits.ExceedsBudget(page.Width, page.Height, dpi,
                                PdfPipelineOptions.HardMaxRenderMegapixels, out var pxW, out var pxH))
                        {
                            partial++;
                            WriteAccounted(output, outputBudget, JsonSerializer.Serialize(new
                            {
                                pdf = Path.GetFileName(pdfPath),
                                page = page.Number,
                                method = "skipped-pixel-limit",
                                partial = true,
                                warnings = new[] { $"page render skipped: {pxW:F0}x{pxH:F0}px exceeds pixel/memory limits" }
                            }, JsonOptions));
                            continue;
                        }

                        // in-memory rendering (P0.6): no temp PNG files — documents must not
                        // leave residue on disk; the analyzer accepts bytes directly
                        byte[] pngBytes;
                        using (var ms = new MemoryStream())
                        {
                            using (var pngStream = OpenPdfReadStream(pdfPath))
                            {
                                PDFtoImage.Conversion.SavePng(ms, pngStream, page.Number - 1, leaveOpen: true, options: new PDFtoImage.RenderOptions { Dpi = dpi });
                            }
                            pngBytes = ms.ToArray();
                        }
                        if (Environment.GetEnvironmentVariable("HUB_OCR_INPUTHASH") == "1")
                        {
                            var ihash = System.Security.Cryptography.SHA256.HashData(pngBytes);
                            Console.Error.WriteLine($"[inputhash] page={page.Number} pnglen={pngBytes.Length} sha={Convert.ToHexString(ihash).Substring(0, 16)}");
                        }
                        var analyzed = analyzer.AnalyzeAsync(pngBytes, cancellationToken).GetAwaiter().GetResult();
                        WriteAccounted(output, outputBudget, JsonSerializer.Serialize(new
                        {
                            pdf = Path.GetFileName(pdfPath),
                            page = page.Number,
                            method = "structure-ocr",
                            analysisScale = analyzed.AnalysisScale,
                            blocks = analyzed.Blocks.Select(b => new
                            {
                                b.Type, b.Order, b.X, b.Y, b.Width, b.Height,
                                text = b.CorrectedText,
                                rawText = b.RawText,
                                b.Confidence,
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
                        WriteAccounted(output, outputBudget, JsonSerializer.Serialize(new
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
                Console.WriteLine($"done: pages={pageCount} total={totalPages} truncated={truncated} failed={failed} partial={partial} rowRuns={rowRunsUsed} escalations={rowEscalations} engineErrors={engineErrors.Count}");
                return failed > 0 || partial > 0 || truncated ? 5 : 0;
            }
        }
        finally
        {
            tessFast?.Dispose();
            tessBest?.Dispose();
        }
    }

    private static int RunPdf(string pdfPath, string modelsDir, string outPath, int dpi, int maxPages, HashSet<int>? pageSelection, WorkerIntegrity integrity, CancellationToken cancellationToken, string recognizer = "")
    {
        var pdfLength2 = new FileInfo(pdfPath).Length;
        // lazy engine factory: pure electronic-text PDFs never load OCR models —
        // saves ~1-2 s cold start and 200+ MB RSS for the common corporate case.
        // Verification is lazy for the same reason, but is mandatory before the first load.
        using var processor = new PdfDocumentProcessor(
            () => CreateVerifiedLiteEngine(integrity, modelsDir, threads: 2, maxSide: 960, recognizer),
            new PdfPipelineOptions { Dpi = dpi, MaxPages = maxPages, SelectedPages = pageSelection });
        // streaming consumption (P5): results are written as produced — at most one page
        // result alive at a time instead of the full document accumulation
        var results = processor.ProcessStreaming(() => OpenPdfReadStream(pdfPath), pdfLength2, cancellationToken);

        using var output = new StreamWriter(outPath, false, new UTF8Encoding(false));
        var outputBudget = new CooperativeOutputBudget(OutputBudgetBytes());
        var resultsDropped = 0;
        // streaming counters (P5): the enumeration is the pipeline itself — counting after
        // the fact would re-run every page, so aggregate inline
        int resultCount = 0, errorCount = 0, partialCount = 0;
        // per-page collection (P5 memory, measured): the OCR page pipeline churns several
        // 35MB-class LOH arrays per page; lazy GC lets the committed-heap ceiling drift to
        // ~930MB on a 100-page scan where aggressive collection holds it at ~650MB (-30%)
        // at zero-to-negative wall cost. This is a dedicated batch worker — collecting
        // between pages is appropriate here. HUB_OCR_GCCOLLECT=0 disables (rollback switch).
        bool gcPerPage = Environment.GetEnvironmentVariable("HUB_OCR_GCCOLLECT") != "0";
        // P2 strategy comparison: GCMODE=page(default)|never|n<N>|adaptive
        string gcMode = (Environment.GetEnvironmentVariable("HUB_OCR_GCMODE") ?? "page").Trim().ToLowerInvariant();
        if (gcMode == "never") gcPerPage = false;
        int gcEveryN = gcMode.StartsWith("n") && int.TryParse(gcMode.Substring(1), out int parsedN) ? Math.Max(1, parsedN) : 0;
        bool gcAdaptive = gcMode == "adaptive";
        // absolute ceiling: GCMODE=ceiling400 collects only when private bytes exceed 400MB —
        // memory-budget semantics (P4): hold the budget, skip redundant collections below it
        long gcCeilingBytes = 0;
        if (gcMode.StartsWith("ceiling") && long.TryParse(gcMode.Substring(7), out var ceilMb) && ceilMb > 0)
            gcCeilingBytes = ceilMb * 1024L * 1024;
        long gcLastHeap = 0, gcTotalMs = 0; int gcCollections = 0;
        bool ShouldCollect(int pagesDone)
        {
            if (!gcPerPage) return false;
            if (gcCeilingBytes > 0)
                return System.Diagnostics.Process.GetCurrentProcess().PrivateMemorySize64 > gcCeilingBytes;
            if (gcEveryN > 0) return pagesDone % gcEveryN == 0;
            if (gcAdaptive)
            {
                long heap = GC.GetTotalMemory(false);
                if (heap - gcLastHeap >= 64L * 1024 * 1024) { gcLastHeap = heap; return true; }
                return false;
            }
            return true; // page
        }
        foreach (var r in results)
        {
            resultCount++;
            if (r.Method == "error") errorCount++;
            else if (r.IsPartial) partialCount++;
            if (ShouldCollect(resultCount))
            {
                var gcSw = System.Diagnostics.Stopwatch.StartNew();
                GC.Collect(2, GCCollectionMode.Aggressive, blocking: true, compacting: true);
                GC.WaitForPendingFinalizers();
                gcSw.Stop();
                gcTotalMs += gcSw.ElapsedMilliseconds;
                gcCollections++;
            }
            if (outputBudget.OverBudget)
            {
                resultsDropped++;
                Console.WriteLine("output budget reached: remaining results skipped");
                break;
            }
            WriteAccounted(output, outputBudget, JsonSerializer.Serialize(new
            {
                pdf = Path.GetFileName(pdfPath),
                page = r.Page,
                memPrivMb = Environment.GetEnvironmentVariable("HUB_OCR_MEMSPLIT") == "1"
                    ? System.Diagnostics.Process.GetCurrentProcess().PrivateMemorySize64 / 1048576 : 0,
                memManagedMb = Environment.GetEnvironmentVariable("HUB_OCR_MEMSPLIT") == "1"
                    ? GC.GetTotalMemory(false) / 1048576 : 0,
                memLohMb = Environment.GetEnvironmentVariable("HUB_OCR_MEMSPLIT") == "1"
                    ? GC.GetGCMemoryInfo().GenerationInfo[3].SizeAfterBytes / 1048576 : 0,
                method = r.Method,
                partial = r.IsPartial,
                nativeChars = r.NativeChars,
                nativeValidity = r.NativeValidity,
                imageCoverage = r.ImageCoverage,
                detectionFailed = r.DetectionFailed,
                detectionEscalated = r.DetectionEscalated,
                orientationDegrees = r.OrientationDegrees,
                respacerScore0 = r.RespacerScore0,
                respacerScoreBest = r.RespacerScoreBest,
                geoRatio = r.GeoRatio,
                illum = r.Illum,
                noise = r.Noise,
                sauvolaGate = r.SauvolaGate,
                binWon = r.BinWon,
                escOutcome = r.EscOutcome,
                baseRects = r.BaseRects,
                hiRects = r.HiRects,
                inkCov = r.InkCov,
                detWr0 = r.DetWr0,
                detWr90 = r.DetWr90,
                skewDegrees = r.SkewDegrees,
                pageWidthPt = r.PageWidthPt,
                pageHeightPt = r.PageHeightPt,
                pageRotation = r.PageRotation,
                renderDpi = r.RenderDpi,
                lines = r.Lines,
                table = r.Table,
                tables = r.Tables,
                warnings = r.Warnings,
                elapsedMs = r.ElapsedMs,
                timing = r.TimingEntries == null ? null : r.TimingEntries.Select(e => new { stage = e.Stage, ms = e.Ms, cpuMs = e.CpuMs, allocKb = e.AllocKb, ioReadKb = e.IoReadKb, ioWriteKb = e.IoWriteKb, privateMb = e.PrivateMb, gc0 = e.Gc0, gc1 = e.Gc1, gc2 = e.Gc2 }).ToArray(),
                chars = r.Text.Length,
                rawText = r.RawText,
                text = r.Text
            }, JsonOptions));
        }

        // explicit partial-result semantics: any error/skipped/partial page means the
        // output is NOT the complete document — callers must not treat it as complete
        int failed = errorCount;
        int partial = partialCount;
        Console.WriteLine($"gcstats: collections={gcCollections} gcTotalMs={gcTotalMs} mode={gcMode}");
        Console.WriteLine($"done: pages={resultCount} failed={failed} partial={partial}");
        return failed > 0 || partial > 0 || resultsDropped > 0 ? 5 : 0;
    }

    // cheap input validation BEFORE verified-engine construction: corrupt input previously
    // cost the entire ~1.6s cold start (integrity verification + ONNX sessions + wordlists)
    // because the engine was built before the input file was ever examined. Validates only
    // existence and magic bytes of common decodable formats — deep validation still happens
    // in the engine; this rejects obvious junk in milliseconds, not decode correctness.
    static void ValidateImageInputEarly(string imagePath)
    {
        if (!File.Exists(imagePath))
            throw new InvalidDataException("input file not found: " + Path.GetFileName(imagePath));
        Span<byte> head = stackalloc byte[16];
        int read;
        using (var fs = new FileStream(imagePath, FileMode.Open, FileAccess.Read, FileShare.Read, 16, FileOptions.SequentialScan))
            read = fs.Read(head);
        if (read < 4)
            throw new InvalidDataException("input too small to be an image");
        bool jpeg = head[0] == 0xFF && head[1] == 0xD8;
        bool png = head[0] == 0x89 && head[1] == 0x50 && head[2] == 0x4E && head[3] == 0x47;
        bool bmp = head[0] == 0x42 && head[1] == 0x4D;
        bool tiff = (head[0] == 0x49 && head[1] == 0x49 && head[2] == 0x2A) || (head[0] == 0x4D && head[1] == 0x4D && head[2] == 0x00);
        bool gif = head[0] == 0x47 && head[1] == 0x49 && head[2] == 0x46;
        bool webp = read >= 12 && head[0] == 0x52 && head[1] == 0x49 && head[2] == 0x46 && head[3] == 0x46
                    && head[8] == 0x57 && head[9] == 0x45 && head[10] == 0x42 && head[11] == 0x50;
        if (!jpeg && !png && !bmp && !tiff && !gif && !webp)
            throw new InvalidDataException("input is not a supported image (unrecognized magic bytes)");
    }

    private static int RunImage(string imagePath, LiteOcrEngine engine, string outPath)
    {
        var lines = engine.Recognize(imagePath, out var transform);
        var payload = JsonSerializer.Serialize(new
        {
            image = Path.GetFileName(imagePath),
            detectionFailed = transform.DetectionFailed,
            detectionEscalated = transform.DetectionEscalated,
            diag = transform.TimingEntries == null ? null : new { illum = transform.IlluminationUnevenness, noise = transform.NoiseRatio, baseRects = transform.BaseRectCount, hiRects = transform.EscalationRectCount, baseChars = transform.BaseChars, hiChars = transform.EscalationChars, baseCpl = transform.BaseCharsPerLine, escOutcome = transform.EscalationOutcome, bands = transform.DensityBands, bandH = transform.DensityBandHeight, ink = transform.DensityInkRatio, bandsK = transform.DensityBandsPerKpx },
            timing = transform.TimingEntries == null ? null : transform.TimingEntries.Select(e => new { stage = e.Stage, ms = e.Ms, cpuMs = e.CpuMs, allocKb = e.AllocKb, ioReadKb = e.IoReadKb, ioWriteKb = e.IoWriteKb, privateMb = e.PrivateMb, workingSetMb = e.WorkingSetMb, gc0 = e.Gc0, gc1 = e.Gc1, gc2 = e.Gc2 }).ToArray(),
            orientationDegrees = transform.OrientationDegrees,
            respacerScore0 = transform.RespacerScore0,
            respacerScoreBest = transform.RespacerScoreBest,
            geoRatio = transform.GeoRatio,
            detWr0 = transform.DetWr0,
            detWr90 = transform.DetWr90,
            skewDegrees = transform.SkewDegrees,
            lines = lines.Select(l => new { l.Text, l.RawText, l.Confidence, l.X, l.Y, l.Width, l.Height }).ToArray(),
            table = TableExtractor.ExtractTable(lines),
            text = string.Join("\n", lines.Select(l => l.Text)),
            rawText = string.Join("\n", lines.Select(l => l.RawText))
        }, JsonOptions);
        // cooperative output cap in the image path as well: an oversized payload is refused
        // before it reaches disk — the caller must see a hard failure, not partial truth
        var budget = new CooperativeOutputBudget(OutputBudgetBytes());
        budget.Account(payload);
        if (budget.OverBudget)
        {
            Console.Error.WriteLine("OUTPUT_BUDGET: single-image result exceeds the cooperative output budget; refusing to write");
            return 3;
        }
        using (var output = new StreamWriter(outPath, false, new UTF8Encoding(false)))
        {
            output.WriteLine(payload);
        }
        Console.WriteLine("done: 1 image");
        return 0;
    }

    private static int RunStructuredImage(
        string imagePath, string structureModels, string tessdata, string tessdataBest,
        string outPath, bool accurate, int maxCellRuns, WorkerIntegrity integrity, CancellationToken cancellationToken)
    {
        TesseractOcrBackend? tess = null;
        TesseractOcrBackend? tessBest = null;
        try
        {
            integrity.Ensure(ModelIntegrity.KindStructure);
            var engineErrors = new List<string>();
            // Crop-level re-recognition is removed by measurement (V5.1: 0 correct / 34 harmed).
            // The legacy diagnostic key is kept below for output compatibility, but no recognizer,
            // budget counter or LiteONNX engine remains in this path.
            const int cellRunsUsed = 0;
            const int budgetExhausted = 0;
            if (accurate && tessdata.Length > 0)
            {
                integrity.Ensure(ModelIntegrity.KindTessdataFast);
                tess = new TesseractOcrBackend(tessdata);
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
                if (tessdataBest.Length > 0)
                {
                    integrity.Ensure(ModelIntegrity.KindTessdataBest);
                    tessBest = new TesseractOcrBackend(tessdataBest);
                }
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
                RowRecognizers = rowCascade != null ? new RowStripRecognizer[] { rowCascade } : null
            };

            var page = analyzer.AnalyzeAsync(imagePath, cancellationToken).GetAwaiter().GetResult();
            using var output = new StreamWriter(outPath, false, new UTF8Encoding(false));
            var structuredPayload = JsonSerializer.Serialize(new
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
            }, JsonOptions);
            var structuredBudget = new CooperativeOutputBudget(OutputBudgetBytes());
            structuredBudget.Account(structuredPayload);
            if (structuredBudget.OverBudget)
            {
                Console.Error.WriteLine("OUTPUT_BUDGET: structured-image result exceeds the cooperative output budget; refusing to write");
                return 3;
            }
            output.WriteLine(structuredPayload);
            Console.WriteLine("done: 1 image (structured)");
            return 0;
        }
        finally
        {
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
