using System.Drawing;
using System.Drawing.Imaging;
using System.Text;
using Microsoft.ML.OnnxRuntime;
using Microsoft.ML.OnnxRuntime.Tensors;

namespace Hub.Documents.Ocr;

// Offline native OCR engine extracted from research bench — see research/native-ocr/SESSION_STATE.md
// for measured evidence of all design decisions (memory, accuracy, adaptive resolution).

public sealed class OcrLineRecord
{
    public string Text { get; set; } = "";
    public string RawText { get; set; } = "";
    public float X { get; set; }
    public float Y { get; set; }
    public float Width { get; set; }
    public float Height { get; set; }
    public double? Confidence { get; set; }
}

// page-level geometric transform applied during recognition — everything needed
// to inverse-map output coordinates back to the original image space
public sealed class OcrPageTransform
{
    public bool DetectionFailed { get; set; }
    public bool DetectionEscalated { get; set; }
    // additive diagnostics for offline trigger analysis — no behavioral effect
    public double IlluminationUnevenness { get; set; }
    public bool SauvolaGate { get; set; }
    public bool BinWon { get; set; }
    public double InkCoverage { get; set; }
    public double NoiseRatio { get; set; }
    public int BaseRectCount { get; set; }
    public int EscalationRectCount { get; set; }
    public int BaseChars { get; set; }
    public int EscalationChars { get; set; }
    public double BaseCharsPerLine { get; set; }
    public int DensityBands { get; set; }
    public double DensityBandHeight { get; set; }
    public double DensityInkRatio { get; set; }
    public double DensityBandsPerKpx { get; set; }
    public string? EscalationOutcome { get; set; }  // not-triggered / count-gated / rejected-chars / accepted / disabled
    public List<StageTiming.Entry>? TimingEntries { get; set; }  // fragmentation-escalation cascade rescued this page at 1920 — output is a recovery, quality may differ  // zero rects after retry on an ink-bearing page — explicit failure, not silent success
    public double OrientationDegrees { get; set; }  // RotateFlip winner: 0/90/180/270
    public double RespacerScore0 { get; set; }       // first-pass (rotation-none) respacer score
    public double RespacerScoreBest { get; set; }    // winning pass score
    // orientation-policy observability (additive, no behavior): geometric ink-projection
    // ratio and detection weighted-rect axis measurements — null when never measured
    public double? GeoRatio { get; set; }
    public double? DetWr0 { get; set; }
    public double? DetWr90 { get; set; }
    public double SkewDegrees { get; set; }          // deskew angle applied (0 if below threshold)
    public int WidthPx { get; set; }                 // processed image width (post-orientation)
    public int HeightPx { get; set; }

    // inverse-map a point from output space back to original image pixels
    public (double x, double y) InverseMap(double x, double y)
    {
        // 1. undo deskew: rotate by -skew around processed-image center
        if (SkewDegrees != 0)
        {
            double cx = WidthPx / 2.0, cy = HeightPx / 2.0;
            double rad = SkewDegrees * Math.PI / 180.0;
            double cos = Math.Cos(rad), sin = Math.Sin(rad);
            double dx = x - cx, dy = y - cy;
            x = cx + dx * cos + dy * sin;
            y = cy - dx * sin + dy * cos;
        }
        // 2. undo orientation rotation (GDI+ RotateFlip rotates clockwise)
        int deg = ((int)OrientationDegrees % 360 + 360) % 360;
        return deg switch
        {
            // 90 CW: rotated(x,y) = orig(H-1-y, x)  =>  orig.x = y_rot, orig.y = (W_rot-1) - x_rot
            90 => (y, WidthPx - 1 - x),
            // 180: orig.x = (W-1)-x, orig.y = (H-1)-y
            180 => (WidthPx - 1 - x, HeightPx - 1 - y),
            // 270 CW: orig.x = (H_rot-1) - y_rot, orig.y = x_rot
            270 => (HeightPx - 1 - y, x),
            _ => (x, y)
        };
    }
}

public sealed class LiteOcrEngine : IDisposable
{
    public static WordRespacer? RespacerInstance;
    // single source of truth for the recognition width cap: targetW and bucketW must
    // never diverge — the pixel copy loop indexes recData by y*bucketW+x with x<targetW,
    // so targetW > bucketW writes out of bounds (the cap-6400 IndexOutOfRange root cause).
    private static readonly int MaxRecWidth = int.TryParse(Environment.GetEnvironmentVariable("HUB_OCR_RECWIDTH"), out var rw) && rw >= 640 ? rw : 2560;

    private readonly InferenceSession _det;
    private readonly InferenceSession _rec;
    private readonly string[] _keys;
    private readonly int _maxSide;
    internal StageTiming? Timing;
    private long _loopPrep, _loopInfer, _loopDecode;
    private readonly string _detInput;
    private readonly string _recInput;

    private static readonly float[] DetMean = { 0.485f, 0.456f, 0.406f };
    private static readonly float[] DetStd = { 0.229f, 0.224f, 0.225f };
    // decode-level space-class bias: greedy argmax emits a space only when the space
    // class wins outright; measurement (2026-12-04) shows net space loss at true
    // boundaries. bias magnitude calibration is empirical via the exact-truth harness —
    // 0 default preserves legacy decode. HUB_OCR_SPACEBIAS overrides (float, logits).
    private static readonly float SpaceBias =
        float.TryParse(Environment.GetEnvironmentVariable("HUB_OCR_SPACEBIAS"), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out float sb) ? sb : 0f;

    public LiteOcrEngine(string modelsDir, int threads, int maxSide, bool loadImplicitWordlists = true,
        string recModelFile = "PP-OCRv6_tiny_rec_cyrillic.onnx", string recKeysFile = "cyrillic_keys.txt")
    {
        _maxSide = maxSide;
        if (Environment.GetEnvironmentVariable("HUB_OCR_TIMING") == "1") Timing = new StageTiming();
        var opts = new SessionOptions();
        // detection defaults to single-threaded intra-op execution: onnxruntime
        // parallel reductions reorder floating-point accumulation nondeterministically,
        // so multi-threaded inference can produce run-to-run output variation on
        // identical input. measured cost of threads=1 on detection-heavy rotated
        // tables: ratio 1.00 (72068 vs 71789 ms over 12 dense pages) — row-level
        // recognition parallelism already saturates cores, detection threading is
        // free determinism. HUB_OCR_DETTHREADS overrides for measurement only.
        opts.IntraOpNumThreads = int.TryParse(Environment.GetEnvironmentVariable("HUB_OCR_DETTHREADS"), out var dtn) && dtn >= 1 ? dtn : 1;
        opts.GraphOptimizationLevel = GraphOptimizationLevel.ORT_ENABLE_ALL;
        // arena retains every warmed shape natively forever (measured ~400-450MB floor);
        // OCR_DISABLE_ARENA=1 trades inference speed for memory return — measure both
        // memory-safe default: arena OFF (measured floor 650-700→350-370 MB for +6% time);
        // OCR_ENABLE_ARENA=1 opts into speed at 2x memory cost
        bool noArena = Environment.GetEnvironmentVariable("OCR_ENABLE_ARENA") != "1";
        if (noArena) opts.EnableCpuMemArena = false;
        // memory-pattern caching retains per-shape activation blocks forever (measured:
        // ~2-7MB per unique detector canvas shape, ~150MB per 24 shapes — the dominant
        // shape-diverse memory growth). Default OFF; HUB_OCR_MEMPATTERN=1 re-enables
        // for speed comparison. Recognizer shapes are already width-bucketed (cheap).
        bool memPattern = Environment.GetEnvironmentVariable("HUB_OCR_MEMPATTERN") == "1";
        if (!memPattern) opts.EnableMemoryPattern = false;
        _det = new InferenceSession(Path.Combine(modelsDir, "PP-OCRv5_mobile_det.onnx"), opts);
        // recognition runs in parallel across crops; intra-op threads would oversubscribe
        var optsRec = new SessionOptions();
        optsRec.IntraOpNumThreads = 1;
        optsRec.GraphOptimizationLevel = GraphOptimizationLevel.ORT_ENABLE_ALL;
        if (noArena) optsRec.EnableCpuMemArena = false;
        if (!memPattern) optsRec.EnableMemoryPattern = false;
        _rec = new InferenceSession(Path.Combine(modelsDir, recModelFile), optsRec);
        _detInput = _det.InputMetadata.Keys.First();
        _recInput = _rec.InputMetadata.Keys.First();
        _keys = File.ReadAllLines(Path.Combine(modelsDir, recKeysFile));
        // Legacy library callers may opt into the ../../wordlists convenience path. The
        // production worker disables it and loads dictionaries explicitly after manifest
        // verification — an implicit filesystem side effect must not bypass integrity.
        if (loadImplicitWordlists && RespacerInstance == null)
        {
            var wl = Path.GetFullPath(Path.Combine(modelsDir, "..", "..", "wordlists"));
            if (Directory.Exists(wl)) RespacerInstance = new WordRespacer(wl);
        }
    }

    public List<OcrLineRecord> Recognize(string imagePath) => Recognize(imagePath, out _);

    public List<OcrLineRecord> Recognize(string imagePath, out OcrPageTransform pageTransform)
    {
        using var bmp = new Bitmap(imagePath);
        return RecognizeBitmap(bmp, out pageTransform);
    }

    // bitmap overload: in-memory rendering pipelines (PDF) hand the bitmap directly —
    // no temp PNG file, no encode/decode roundtrip. Ownership stays with the caller.
    // direct pixel entry (P1 low-copy): caller owns tightly-packed BGR-triplet pixels
    // (byte order B,G,R per pixel, rows top-to-bottom contiguous — identical layout to
    // ReadPixels output). The pipeline never materializes a GDI bitmap: probing rotates
    // byte[] permutations in pooled memory instead of cloning bitmaps — eliminates the
    // 4-channel native bitmap and every probe clone from the peak entirely.
    // input-plane adoption state: when non-null, the next RotateNone pass uses the
    // caller's array directly (zero-copy) and the outer entry returns it to the pool
    // after all orientation probes are done reading it.
    private byte[]? AdoptedInputPlane;
    private bool AdoptInputActive => AdoptedInputPlane != null;

    // rent a pool plane suitable for adoption: caller compacts pixels into it and
    // passes it to RecognizePixels with adoptInput — steady-state allocation of the
    // page plane drops to zero and the ingestion BlockCopy is eliminated.
    public static byte[] RentInputPlane(int byteCount) => BytePool.Rent(byteCount);

    // return a rented plane when extraction fails before adoption could take ownership
    public static void ReturnInputPlane(byte[] plane) => BytePool.Return(plane);

    public List<OcrLineRecord> RecognizePixels(byte[] bgr, int width, int height, out OcrPageTransform pageTransform, bool adoptInput)
    {
        if (!adoptInput)
            return RecognizePixels(bgr, width, height, out pageTransform);
        AdoptedInputPlane = bgr;
        try
        {
            return RecognizePixels(bgr, width, height, out pageTransform);
        }
        finally
        {
            BytePool.Return(bgr);
            AdoptedInputPlane = null;
        }
    }

    // cheap geometric orientation-axis estimate: ink-projection peakedness ratio.
    // horizontal text lines produce a strongly-peaked row projection in correct
    // orientation. measured separation: straight corpus 1.89-5.64, rotated scans
    // 0.41-0.75; the 0.8-1.3 band is unreliable and falls back to full probing.
    // strided sampling at 1/4 resolution — negligible cost. axis-only signal:
    // cannot distinguish upside-down within an axis pair (probes still decide).
    internal static double GeometricAxisRatio(byte[] bgr, int width, int height)
    {
        const int step = 4;
        int sw = Math.Max(1, width / step), sh = Math.Max(1, height / step);
        var rows = new double[sh];
        var cols = new double[sw];
        for (int y = 0; y < sh; y++)
        {
            int yy = Math.Min(height - 1, y * step);
            for (int x = 0; x < sw; x++)
            {
                int xx = Math.Min(width - 1, x * step);
                int i = (yy * width + xx) * 3;
                int lum = (bgr[i] + bgr[i + 1] + bgr[i + 2]) / 3;
                if (lum < 128) { rows[y]++; cols[x]++; }
            }
        }
        static double Peakedness(double[] p)
        {
            double mean = 0;
            foreach (var v in p) mean += v;
            mean /= p.Length;
            if (mean <= 0) return 0;
            double var0 = 0;
            foreach (var v in p) { double d = v - mean; var0 += d * d; }
            return Math.Sqrt(var0 / p.Length) / mean;
        }
        double hp = Peakedness(rows), vp = Peakedness(cols);
        return vp <= 1e-9 ? double.MaxValue : hp / vp;
    }

    // half-size box downsample for low-res probe decisions (HUB_OCR_LORESPROBE):
    // decision passes at quarter pixels cost ~quarter recognition time. decision
    // only — output always renders full-res.
    internal static void Downsample2xBgr(byte[] src, int w, int h, byte[] dst)
    {
        int dw = w / 2, dh = h / 2;
        for (int y = 0; y < dh; y++)
        {
            int sy = y * 2;
            for (int x = 0; x < dw; x++)
            {
                int sx = x * 2;
                int i0 = (sy * w + sx) * 3, i1 = i0 + 3, i2 = i0 + w * 3, i3 = i2 + 3;
                int di = (y * dw + x) * 3;
                for (int c = 0; c < 3; c++)
                    dst[di + c] = (byte)((src[i0 + c] + src[i1 + c] + src[i2 + c] + src[i3 + c] + 2) >> 2);
            }
        }
    }

    public List<OcrLineRecord> RecognizePixels(byte[] bgr, int width, int height, out OcrPageTransform pageTransform)
    {
        _sauvolaGateFired = false; _binWonEver = false;
        var transform = new OcrPageTransform();
        // page-level ink coverage: rotation-invariant, computed once on the input plane —
        // measurement feed for the sparse-page escalation-waste hypothesis (lowYield
        // triggers a 1920 rescue cascade even when the page is genuinely near-blank)
        transform.InkCoverage = InkCoverage(bgr, width, height);
        // geometric pre-pass (HUB_OCR_GEOPROBE=1): confident vertical-axis pages
        // start recognition at 270 — uniformly rotated scans reach correct-orientation
        // recognition immediately instead of wasting the first pass on garbage.
        // score gating below bounds any geometric error to probe time, not output.
        // default-on since the extended regression (145/145 byte-identical vs the
        // probe-heavy legacy baseline, axis-veto fixing the geoV landscape-table
        // misclassification): the validated policy bundle is geometric pre-pass +
        // detection-axis probing + trigger 0.8 + product metric. HUB_OCR_GEOPROBE=0
        // is the kill-switch restoring the legacy unrotated initial pass.
        bool geoProbe = Environment.GetEnvironmentVariable("HUB_OCR_GEOPROBE") != "0";
        double geoRatio = geoProbe ? GeometricAxisRatio(bgr, width, height) : double.NaN;
        if (!double.IsNaN(geoRatio)) transform.GeoRatio = geoRatio;
        bool geoV = geoProbe && geoRatio < 0.7;
        bool geoH = geoProbe && geoRatio > 1.5;
        // axis veto (HUB_OCR_DETPROBE=1): landscape-upright tables masquerade as
        // vertical geometrically — the pre-rotated initial pass then recognizes
        // garbage and vertical-pair probing cannot recover horizontal text
        // (extended-regression evidence: 0055/0092/0093/0129 regressions — pages
        // correct at 0 deg in baseline with s0 0.44-0.82 collapsed to orient 90/270
        // with 16-661 chars while their measured axis was massively horizontal:
        // 0055 wr0=102 vs wr90=5). detection-axis evidence is content-based, not
        // aspect-based: when it contradicts the geometric classification with a
        // horizontal-dominant signal, veto the pre-rotation and start unrotated.
        // genuinely rotated scans keep dominant vertical axes and pass through.
        if (geoV && Environment.GetEnvironmentVariable("HUB_OCR_DETPROBE") != "0")
        {
            double wr0v = DetAxisMetric(RotateFlipType.RotateNoneFlipNone, out _);
            double wr90v = DetAxisMetric(RotateFlipType.Rotate90FlipNone, out _);
            if (wr90v / Math.Max(1.0, wr0v) < 0.5)
                geoV = false;
        }
        var initialRotation = geoV ? RotateFlipType.Rotate270FlipNone : RotateFlipType.RotateNoneFlipNone;
        int initialDegrees = geoV ? 270 : 0;
        var bestLines = RecognizeCorePixels(bgr, width, height, initialRotation, out double bestScore, out double skew0, out bool detFail0, out bool detEsc0);
        transform.RespacerScore0 = bestScore;
        bool bestDetFail = detFail0;
        bool bestDetEsc = detEsc0;
        transform.SkewDegrees = skew0;
        transform.OrientationDegrees = initialDegrees;
        transform.WidthPx = geoV ? height : width;
        transform.HeightPx = geoV ? width : height;
        int bestDegrees = initialDegrees;
        // trigger default 0.8: validated bundle economics — detprobe axis confirmation
        // clears horizontal mid-score pages without any recognition probe, so the
        // raised trigger costs little on upright content but catches masquerading
        // grid-dense rotated pages legacy missed. HUB_OCR_PROBETRIGGER overrides.
        double probeTrigger = 0.8;
        if (double.TryParse(Environment.GetEnvironmentVariable("HUB_OCR_PROBETRIGGER"), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out double trig))
            probeTrigger = trig;
        bool probeProduct = Environment.GetEnvironmentVariable("HUB_OCR_PROBEPRODUCT") != "0";
        double geoFloor = 0.4;
        if (double.TryParse(Environment.GetEnvironmentVariable("HUB_OCR_GEOFLOOR"), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out double gf))
            geoFloor = gf;
        static int LineChars(List<OcrLineRecord> ls) { int c = 0; foreach (var l in ls) c += l.Text?.Length ?? 0; return c; }
        static int DegreesOf(RotateFlipType r) => r switch
        {
            RotateFlipType.RotateNoneFlipNone => 0,
            RotateFlipType.Rotate90FlipNone => 90,
            RotateFlipType.Rotate180FlipNone => 180,
            _ => 270,
        };
        // rotation probe machinery: product metric (score*chars) when enabled —
        // measured evidence: raw score anti-correlates with orientation on dense
        // tables while correct orientation yields 3-7x more characters
        double Metric(double score, List<OcrLineRecord> lines) => probeProduct ? score * Math.Max(1, LineChars(lines)) : score;
        var probed = new List<(List<OcrLineRecord> lines, double score, int degrees, double skew, bool detFail, bool detEsc)>();
        // low-res decision probing (HUB_OCR_LORESPROBE=1): probes run on a half-size
        // downsample at ~quarter recognition cost. a low-res pass of the initial
        // orientation provides the in-space comparison baseline so products compare
        // like-for-like; probe lines at low-res are decision-only — a low-res winner
        // retriggers one full-res pass at the winning rotation for output
        bool loresp = Environment.GetEnvironmentVariable("HUB_OCR_LORESPROBE") == "1";
        byte[]? smallBgr = null; int smallW = 0, smallH = 0;
        double baseMetricLowres = double.NaN;
        void EnsureSmall()
        {
            if (smallBgr != null) return;
            smallW = Math.Max(1, width / 2); smallH = Math.Max(1, height / 2);
            smallBgr = Hub.Documents.Ocr.LiteOcrEngine.RentInputPlane(smallW * smallH * 3);
            Downsample2xBgr(bgr, width, height, smallBgr);
        }
        RotateFlipType RotationOf(int deg) => deg switch
        {
            90 => RotateFlipType.Rotate90FlipNone,
            180 => RotateFlipType.Rotate180FlipNone,
            270 => RotateFlipType.Rotate270FlipNone,
            _ => RotateFlipType.RotateNoneFlipNone,
        };
        // detection-only orientation measurement (HUB_OCR_DETPROBE=1): rotate a pooled
        // copy, run detection WITHOUT recognition, report wide-box statistics — the
        // candidate cheap probe signal. wide aspect boxes dominate correct horizontal
        // text; vertical rotations invert the aspect distribution. known blind spot:
        // upside-down (180) text is geometrically identical to correct — separable
        // only by recognition. measurement-only diagnostic, no policy use yet.
        bool decisionProbes = Environment.GetEnvironmentVariable("HUB_OCR_DECISIONPROBE") != "0";
        void RunProbe(RotateFlipType rot)
        {
            // initial-rotation dedupe: probing the rotation the initial pass already
            // used cannot add orientation evidence — the probe is strictly lower
            // fidelity (decision-only, no escalation). worse, a noise win would
            // discard the escalated initial output for the SAME rotation.
            if (DegreesOf(rot) == initialDegrees)
                return;
            if (!loresp)
            {
                var lines = RecognizeCorePixels(bgr, width, height, rot, out double score, out double probeSkew, out bool probeDetFail, out bool probeDetEsc, decisionProbes);
                probed.Add((lines, score, DegreesOf(rot), probeSkew, probeDetFail, probeDetEsc));
                return;
            }
            EnsureSmall();
            if (double.IsNaN(baseMetricLowres))
            {
                var baseLow = RecognizeCorePixels(smallBgr, smallW, smallH, RotationOf(initialDegrees), out double bs, out _, out _, out _);
                baseMetricLowres = Metric(bs, baseLow);
            }
            var lowLines = RecognizeCorePixels(smallBgr, smallW, smallH, rot, out double lscore, out double lskew, out bool lfail, out bool lesc);
            probed.Add((lowLines, lscore, DegreesOf(rot), lskew, lfail, lesc));
        }
        void AcceptBest()
        {
            // pick global winner across the initial pass and every probe run so far.
            // lowres mode: probes compare against the low-res initial baseline —
            // same-resolution comparisons only; cross-resolution metric mixing was
            // rejected by design analysis (degradation is orientation-dependent)
            double baseMetric = loresp && !double.IsNaN(baseMetricLowres) ? baseMetricLowres : Metric(bestScore, bestLines);
            var bestProbe = probed.OrderByDescending(pr => Metric(pr.score, pr.lines)).ThenBy(pr => pr.degrees).FirstOrDefault();
            if (bestProbe.lines != null && Metric(bestProbe.score, bestProbe.lines) > baseMetric * (probeProduct ? 1.5 : 1.0) + (probeProduct ? 0 : 0.15))
            {
                bestScore = bestProbe.score; bestLines = bestProbe.lines; bestDetFail = bestProbe.detFail; bestDetEsc = bestProbe.detEsc;
                bestDegrees = bestProbe.degrees;
                transform.OrientationDegrees = bestProbe.degrees;
                transform.SkewDegrees = bestProbe.skew;
                bool swapped = bestProbe.degrees == 90 || bestProbe.degrees == 270;
                transform.WidthPx = swapped ? height : width;
                transform.HeightPx = swapped ? width : height;
            }
        }
        // detection-axis measurement: weighted rects (count x wide-area fraction) at one
        // rotation. measured separability (detmeasure evidence): upright corpus wrong-axis
        // wr collapses to 0-8 vs correct 45-56; rotated tables correct-axis stronger 1.4-2.7x.
        double DetAxisMetric(RotateFlipType rot, out int rectCount)
        {
            int outW = rot == RotateFlipType.Rotate180FlipNone || rot == RotateFlipType.RotateNoneFlipNone ? width : height;
            int outH = rot == RotateFlipType.Rotate180FlipNone || rot == RotateFlipType.RotateNoneFlipNone ? height : width;
            var plane = Hub.Documents.Ocr.LiteOcrEngine.RentInputPlane(outW * outH * 3);
            try
            {
                if (rot == RotateFlipType.Rotate90FlipNone) ImagePreprocessing.RotateBgr90(bgr, width, height, plane);
                else if (rot == RotateFlipType.Rotate180FlipNone) ImagePreprocessing.RotateBgr180(bgr, width, height, plane);
                else if (rot == RotateFlipType.Rotate270FlipNone) ImagePreprocessing.RotateBgr270(bgr, width, height, plane);
                else Buffer.BlockCopy(bgr, 0, plane, 0, width * height * 3);
                var dr = DetectAndExtractRects(plane, outW, outH, DetMaxSide());
                int wide = 0; double wideArea = 0, totArea = 0;
                foreach (var r in dr)
                {
                    double a = (double)r.w * r.h; totArea += a;
                    if (r.w / Math.Max(1f, r.h) > 2.0) { wide++; wideArea += a; }
                }
                rectCount = dr.Count;
                double afrac = totArea > 0 ? wideArea / totArea : 0;
                return dr.Count * afrac;
            }
            finally { Hub.Documents.Ocr.LiteOcrEngine.ReturnInputPlane(plane); }
        }
        void DetProbeMeasure()
        {
            foreach (var rot in new[] { RotateFlipType.RotateNoneFlipNone, RotateFlipType.Rotate90FlipNone, RotateFlipType.Rotate180FlipNone, RotateFlipType.Rotate270FlipNone })
            {
                double wr = DetAxisMetric(rot, out int rc);
                Console.Error.WriteLine($"[detprobe] deg={DegreesOf(rot)} wr={wr:F1} rects={rc}");
            }
        }
        bool detDiag = Environment.GetEnvironmentVariable("HUB_OCR_DETDIAG") == "1";
        if (detDiag) DetProbeMeasure();
        bool detPolicy = Environment.GetEnvironmentVariable("HUB_OCR_DETPROBE") != "0";
        // detection-axis policy state: measured once per page on demand — wr at 0 and 90
        double detWr0 = double.NaN, detWr90 = double.NaN;
        void EnsureAxisMeasured()
        {
            if (!double.IsNaN(detWr0)) return;
            // zero-cost reuse: the initial pass already ran detection at its own
            // rotation and captured weighted-rect stats. horizontal starts (geoH and
            // uncertain band) cover wr0 directly; geoV starts at 270 whose detection
            // is same-axis with 90 (rotation pair) — reuse across the pair
            bool initialHorizontal = initialDegrees == 0 || initialDegrees == 180;
            if (initialHorizontal && !double.IsNaN(_lastPassDetWr))
            {
                detWr0 = _lastPassDetWr;
                detWr90 = DetAxisMetric(RotateFlipType.Rotate90FlipNone, out _);
            }
            else if (!initialHorizontal && !double.IsNaN(_lastPassDetWr))
            {
                detWr90 = _lastPassDetWr;
                detWr0 = DetAxisMetric(RotateFlipType.RotateNoneFlipNone, out _);
            }
            else
            {
                detWr0 = DetAxisMetric(RotateFlipType.RotateNoneFlipNone, out _);
                detWr90 = DetAxisMetric(RotateFlipType.Rotate90FlipNone, out _);
            }
            transform.DetWr0 = detWr0;
            transform.DetWr90 = detWr90;
        }
        if (RespacerInstance != null && Environment.GetEnvironmentVariable("HUB_OCR_NOPROBE") != "1")
        {
            if (geoV)
            {
                // vertical pair: the 270 initial pass cannot be trusted alone —
                // upside-down tables score moderately (measured anti-correlation),
                // so the sibling 90 always runs unless the initial pass is
                // conclusively strong real text (upside-down real text garbles)
                if (bestScore < 0.85)
                {
                    RunProbe(RotateFlipType.Rotate90FlipNone);
                    AcceptBest();
                }
                // no horizontal escalation for geoV decisions: measured evidence —
                // the confusion direction is asymmetric: grid-dense rotated pages
                // can masquerade as horizontal (p12/p17/p21 ratios up to 1.85) but
                // genuinely-upright pages never reach the vertical band (corpus min
                // ratio 0.89). sparse rotated pages legitimately score near zero in
                // every orientation — escalation there flip-flops on product noise
                // and destroys correct geoV decisions (p13 evidence: 811 -> 67 chars).
                // the sibling comparison still guards upside-down within the pair.
            }
            else if (geoH)
            {
                // horizontal axis — correctness-first staging after the geo52 evidence:
                // grid-dense rotated pages can masquerade as horizontal (measured
                // ratios up to 1.85 on physically-rotated tables). high scores accept
                // directly (upside-down real text cannot score 0.8+); mid scores probe
                // 180 and escalate to the vertical pair whenever the pair winner is
                // absolutely weak — the escalation catches geometric misclassification;
                // low scores go straight to full legacy probing
                // exact legacy economics: measured evidence — misclassified vertical
                // pages score ~0.000 at 0 deg (p12/p17/p21 measurements) and are caught
                // by the legacy trigger with full probing; upright mid-score pages are
                // accepted exactly as legacy did. the mid-band 180 probe experiment
                // taxed every upright mid-score corpus page 2x+ (regr evidence) for
                // the upside-down-horizontal case legacy never handled either —
                // reverted as negative-cost-benefit
                // upside-down insurance band [0.28, 0.5): measured evidence (2026-12-04)
                // — upside-down horizontal text scores 0.26-0.41, overlapping the mid
                // band; the earlier rejection of mid-band 180 probing covered ALL mid
                // pages at 2x corpus cost, while the narrow slice holds ~4-5% of corpus
                // pages. axis-gated: only horizontal-confirmed pages probe, vertical
                // evidence still routes to the pair logic below
                if (bestScore < 0.5)
                {
                    if (detPolicy && bestScore >= 0.28)
                    {
                        EnsureAxisMeasured();
                        if (!(detWr0 < 5 && detWr90 < 5) && detWr90 / Math.Max(1.0, detWr0) < 0.5)
                        {
                            RunProbe(RotateFlipType.Rotate180FlipNone);
                            AcceptBest();
                        }
                        goto geoHdone;
                    }
                    if (detPolicy)
                    {
                        EnsureAxisMeasured();
                        double axisRatio = detWr90 / Math.Max(1.0, detWr0);
                        if (detWr0 < 5 && detWr90 < 5) { /* sparse: legacy */ }
                        else if (axisRatio > 2.0)
                        {
                            // vertical-confirmed inside the geoH band is contradictory evidence
                            // by construction: geometry says horizontal, the axis metric says
                            // vertical. measured root cause of the 0100 routing hole (2026-12-04):
                            // the axis metric is NOT 180-invariant — the detector is trained on
                            // upright text, so upside-down horizontal input collapses rect widths
                            // and masquerades as a massive vertical axis (detWr90/detWr0 = 206x
                            // on 0100-u180 while geoRatio stays 1.73 horizontal). geoRatio IS
                            // 180-invariant (1.774 upright vs 1.734 upside-down). probe 180
                            // alongside the pair: correct orientation wins decisively when probed
                            // (0.614 vs <= 0.286 measured) and genuine verticals keep winning
                            // their pair. cost: one extra probe only for band pages with
                            // contradictory evidence — near-zero on upright corpora.
                            RunProbe(RotateFlipType.Rotate90FlipNone);
                            RunProbe(RotateFlipType.Rotate180FlipNone);
                            RunProbe(RotateFlipType.Rotate270FlipNone);
                            AcceptBest();
                            goto geoHdone;
                        }
                        else if (axisRatio < 0.5)
                        {
                            // horizontal-confirmed low score: upside-down is the only
                            // in-axis alternative — probe 180 only, skip both verticals
                            RunProbe(RotateFlipType.Rotate180FlipNone);
                            AcceptBest();
                            goto geoHdone;
                        }
                    }
                    RunProbe(RotateFlipType.Rotate90FlipNone);
                    RunProbe(RotateFlipType.Rotate180FlipNone);
                    RunProbe(RotateFlipType.Rotate270FlipNone);
                    AcceptBest();
                    geoHdone:;
                }
            }
            else
            {
                // uncertain geometric band — ratio-split trigger (measured clustering):
                // high-ratio half (1.0-1.5) holds the grid-dense rotated masqueraders
                // whose wrong-orientation grid letters score mid (p33 evidence 0.667)
                // — the raised trigger is required to catch them; low-ratio half
                // (0.7-1.0) is text-dominated where wrong orientation garbles to
                // near-zero — legacy trigger suffices and upright corpus pages keep
                // legacy cost (corpus uncertain ratios measured 0.89-0.97)
                // fragment-garbage trigger (measured, tabel p47): cpl<5 with 8+ lines is
                // structurally an orientation failure — horizontal text keeps multi-char
                // line structure however poor the recognition; only vertical-read text
                // shatters into one-letter strips. the score trigger is blind to it:
                // sub-4-letter tokens never reach the validity dictionary floor, so
                // fragment garbage vacuously scores 1.0 and probing never fires (p47:
                // score0=1.0, orient stuck 0, 580 garbage chars; rotated 270 input reads
                // 3490 coherent chars). fragment evidence must bypass the axis-veto
                // branches below — wide-box axis statistics are themselves unreliable
                // when detection shatters into fragments.
                int initCharsTrig = LineChars(bestLines);
                double initCplTrig = bestLines.Count > 0 ? (double)initCharsTrig / bestLines.Count : 0;
                bool fragmentGarbage = bestLines.Count >= 8 && initCplTrig > 0 && initCplTrig < 5;
                bool triggerHit = bestScore < probeTrigger || fragmentGarbage;
                if (triggerHit && detPolicy && !fragmentGarbage)
                {
                    EnsureAxisMeasured();
                    double axisRatio = detWr90 / Math.Max(1.0, detWr0);
                    bool sparse = detWr0 < 5 && detWr90 < 5;
                    if (!sparse && axisRatio < 0.5)
                    {
                        // horizontal-confirmed: masquerade hypothesis refuted by axis evidence —
                        // mid scores reflect genuinely readable horizontal text. measured correction
                        // (2026-12-04): upside-down text does NOT garble below 0.28 — scores 0.26-0.41
                        // across the calibration sample — so the no-probe acceptance ceiling is 0.5;
                        // the [0.28, 0.5) slice pays one 180 probe as upside-down insurance
                        if (bestScore >= 0.5)
                        {
                            triggerHit = false;
                        }
                        else
                        {
                            RunProbe(RotateFlipType.Rotate180FlipNone);
                            AcceptBest();
                            triggerHit = false;
                        }
                    }
                    else if (!sparse && axisRatio > 2.0)
                    {
                        // vertical-confirmed masquerader caught in the uncertain band:
                        // probe the vertical pair only — 180 impossible by axis
                        RunProbe(RotateFlipType.Rotate90FlipNone);
                        RunProbe(RotateFlipType.Rotate270FlipNone);
                        AcceptBest();
                        triggerHit = false;
                    }
                    // sparse/ambiguous: full legacy probing below
                }
                if (triggerHit)
                {
                    RunProbe(RotateFlipType.Rotate90FlipNone);
                    // fragment-triggered probing skips 180: the fragment signature means
                    // text runs VERTICAL relative to the reader — 180 keeps it vertical
                    // (merely flipped), so its output is fragment-garbage too and the
                    // product metric can never adopt it. pure waste on this class.
                    if (!fragmentGarbage)
                        RunProbe(RotateFlipType.Rotate180FlipNone);
                    RunProbe(RotateFlipType.Rotate270FlipNone);
                    AcceptBest();
                }
            }
        }
        // decision-probe fidelity restoration: probe passes skip the escalation
        // cascade (wrong-orientation fragmentation always triggers it — measured 37-42%
        // of probing cost is rescue work on garbage). when a probe wins and its output
        // carries the escalation-trigger evidence, exactly one full-fidelity pass at
        // the winning rotation restores output quality — identical to what the
        // escalated probe would have produced. winners without trigger evidence keep
        // the probe output directly: non-escalated passes are already full fidelity.
        if (decisionProbes && !loresp && bestDegrees != initialDegrees)
        {
            int winChars = LineChars(bestLines);
            double winCpl = bestLines.Count > 0 ? (double)winChars / bestLines.Count : 0;
            bool needFull = bestLines.Count == 0 || winCpl < 12 || winChars < 700;
            if (needFull)
            {
                var fullLines = RecognizeCorePixels(bgr, width, height, RotationOf(bestDegrees), out double fs2, out double fskew2, out bool ff2, out bool fe2);
                bestLines = fullLines; bestScore = fs2; bestDetFail = ff2; bestDetEsc = fe2;
                transform.SkewDegrees = fskew2;
            }
        }
        if (loresp)
        {
            if (bestDegrees != initialDegrees)
            {
                // lowres winner — decision made at quarter cost, but output must be
                // full fidelity: exactly one full-res pass at the winning rotation
                var finalLines = RecognizeCorePixels(bgr, width, height, RotationOf(bestDegrees), out double fs, out double fskew, out bool ffail, out bool fesc);
                bestLines = finalLines; bestScore = fs; bestDetFail = ffail; bestDetEsc = fesc;
                transform.SkewDegrees = fskew;
            }
            if (smallBgr != null) Hub.Documents.Ocr.LiteOcrEngine.ReturnInputPlane(smallBgr);
        }
        transform.RespacerScoreBest = bestScore;
        transform.DetectionFailed = bestDetFail;
        transform.DetectionEscalated = bestDetEsc;
        transform.SauvolaGate = _sauvolaGateFired;
        transform.BinWon = _binWonEver;
        transform.IlluminationUnevenness = _diagIllum;
        transform.NoiseRatio = _diagNoise;
        transform.BaseRectCount = _diagBaseRects;
        transform.EscalationRectCount = _diagHiRects;
        transform.BaseChars = _diagBaseChars;
        transform.EscalationChars = _diagHiChars;
        transform.BaseCharsPerLine = _diagBaseCpl;
        transform.EscalationOutcome = _diagEscOutcome;
        transform.DensityBands = _diagBands;
        transform.DensityBandHeight = _diagBandH;
        transform.DensityInkRatio = _diagInk;
        transform.DensityBandsPerKpx = _diagBandsK;
        transform.TimingEntries = Timing?.Entries;
        pageTransform = transform;
        return bestLines;
    }

    public List<OcrLineRecord> RecognizeBitmap(Bitmap bitmap, out OcrPageTransform pageTransform)
    {
        var bmp = bitmap;
        var transform = new OcrPageTransform();
        var bestLines = RecognizeCore(bmp, RotateFlipType.RotateNoneFlipNone, out double bestScore, out double skew0, out bool detFail0, out bool detEsc0);
        transform.RespacerScore0 = bestScore;
        bool bestDetFail = detFail0;
        bool bestDetEsc = detEsc0;
        transform.SkewDegrees = skew0;
        transform.WidthPx = bmp.Width;
        transform.HeightPx = bmp.Height;
        // lazy orientation probing: only when few dictionary-valid words (rotated pages
        // yield near-zero). Straight pages never pay the probing cost.
        if (RespacerInstance != null && bestScore < 0.28 && Environment.GetEnvironmentVariable("HUB_OCR_NOPROBE") != "1")
        {
            // probes are independent; run rotations in parallel (session.Run is thread-safe)
            // NOTE: Bitmap clones must be created SEQUENTIALLY — GDI+ objects throw
            // "Object is currently in use elsewhere" under concurrent access
            var rotations = new[] { RotateFlipType.Rotate90FlipNone, RotateFlipType.Rotate180FlipNone, RotateFlipType.Rotate270FlipNone };
            // sequential probing with immediate disposal: at most one probe clone exists at
            // a time. Parallel probing multiplied concurrent bitmaps+buffers ~3x and was the
            // dominant peak-memory cause (measured 713 MB spikes vs ~290 MB floor). Probing
            // is rare (only low-validity pages), so the latency cost is bounded and rare.
            // GDI+ clone creation must stay sequential regardless — concurrent creation
            // throws "Object is currently in use elsewhere".
            var probeResults = new List<(List<OcrLineRecord> lines, double score, int rot, double skew, bool detFail, bool detEsc)>();
            for (int pi = 0; pi < rotations.Length; pi++)
            {
                using var clone = new Bitmap(bmp);
                var lines = RecognizeCore(clone, rotations[pi], out double score, out double probeSkew, out bool probeDetFail, out bool probeDetEsc);
                probeResults.Add((lines, score, pi, probeSkew, probeDetFail, probeDetEsc));
            }
            // accept rotation only if clearly better — noise-level score differences
            // must not flip straight pages. Deterministic winner: max score probe, since
            // ConcurrentBag order is timing-dependent (measured nondeterminism across runs)
            // deterministic winner: max score; exact ties resolve to the smallest rotation
            // (ConcurrentBag enumeration order is timing-dependent, so a stable sort over
            // it alone would still be nondeterministic — the explicit index breaks ties)
            var bestProbe = probeResults.OrderByDescending(p => p.score).ThenBy(p => p.rot).FirstOrDefault();
            if (bestProbe.lines != null && bestProbe.score > bestScore + 0.15)
            {
                bestScore = bestProbe.score; bestLines = bestProbe.lines; bestDetFail = bestProbe.detFail;
                transform.OrientationDegrees = bestProbe.rot switch { 0 => 90, 1 => 180, _ => 270 };
                transform.SkewDegrees = bestProbe.skew;
                // rotated clones swap dimensions for 90/270 — computed, not read:
                // clones are already disposed here (GDI+ throws on disposed access)
                transform.WidthPx = bestProbe.rot == 1 ? bmp.Width : bmp.Height;
                transform.HeightPx = bestProbe.rot == 1 ? bmp.Height : bmp.Width;
            }
        }
        transform.RespacerScoreBest = bestScore;
        transform.DetectionFailed = bestDetFail;
        transform.DetectionEscalated = bestDetEsc;
        transform.SauvolaGate = _sauvolaGateFired;
        transform.BinWon = _binWonEver;
        transform.IlluminationUnevenness = _diagIllum;
        transform.NoiseRatio = _diagNoise;
        transform.BaseRectCount = _diagBaseRects;
        transform.EscalationRectCount = _diagHiRects;
        transform.BaseChars = _diagBaseChars;
        transform.EscalationChars = _diagHiChars;
        transform.BaseCharsPerLine = _diagBaseCpl;
        transform.EscalationOutcome = _diagEscOutcome;
        transform.DensityBands = _diagBands;
        transform.DensityBandHeight = _diagBandH;
        transform.DensityInkRatio = _diagInk;
        transform.DensityBandsPerKpx = _diagBandsK;
        transform.TimingEntries = Timing?.Entries;
        pageTransform = transform;
        return bestLines;
    }

    // ink coverage: fraction of dark pixels, sampled every 4th px in both dims.
    // Distinguishes genuinely blank pages (<0.5% typical) from detection failures
    // on content-bearing pages (noisy print_defects measured ~3.9%).
    private static double InkCoverage(byte[] src, int w, int h)
    {
        long dark = 0, total = 0;
        for (int y = 0; y < h; y += 4)
        {
            int row = y * w;
            for (int x = 0; x < w; x += 4)
            {
                int si = (row + x) * 3;
                // BGR byte order; integer luminance approximation
                int lum = (src[si] * 29 + src[si + 1] * 150 + src[si + 2] * 77) >> 8;
                if (lum < 100) dark++;
                total++;
            }
        }
        return total == 0 ? 0 : (double)dark / total;
    }

    // exposed for the processor adaptive-DPI re-render comparison — the same dictionary
    // machinery the escalation cascade's zero-harm selection uses (validated pattern:
    // hiChars > baseChars * 1.5 || hiScore > baseScore * 1.05 with score = chars x validity)
    public static double LinesValidityScore(List<OcrLineRecord> lines) => ValidityScore(lines);

    // area-weighted coverage: fraction of hi-rect area intersecting any base rect.
    // O(n x m) with early exit — rect counts are small (100-500).
    private static double HiRectCoverage(
        List<(float x, float y, float w, float h, float score)> baseRects,
        List<(float x, float y, float w, float h, float score)> hiRects)
    {
        double cov = 0, tot = 0;
        foreach (var hr in hiRects)
        {
            double ha = (double)hr.w * hr.h;
            if (ha <= 0) continue;
            tot += ha;
            double best = 0;
            foreach (var br in baseRects)
            {
                float ix = Math.Max(0, Math.Min(hr.x + hr.w, br.x + br.w) - Math.Max(hr.x, br.x));
                float iy = Math.Max(0, Math.Min(hr.y + hr.h, br.y + br.h) - Math.Max(hr.y, br.y));
                double inter = (double)ix * iy;
                if (inter > best) best = inter;
                if (best >= ha * 0.95) break;
            }
            cov += Math.Min(best, ha);
        }
        return tot > 0 ? cov / tot : 1.0;
    }

    private static double ValidityScore(List<OcrLineRecord> lines)
    {
        if (RespacerInstance == null) return 1.0;
        int total = 0, valid = 0;
        foreach (var l in lines)
        {
            foreach (var tok in l.RawText.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries))
            {
                var alpha = new string(tok.Where(char.IsLetter).ToArray());
                if (alpha.Length < 4) continue;
                total++;
                if (RespacerInstance.IsKnownWord(alpha.ToLowerInvariant())) valid++;
            }
        }
        return total == 0 ? 0.0 : (double)valid / total;
    }


    // detection extracted for adaptive resolution: dense table-like pages re-detect at
    // higher resolution (measured: invoice-table +0.20 at ms1280, but memo/order regress
    // when applied indiscriminately). Pooling is self-contained, returned in finally.
    private List<(float x, float y, float w, float h, float score)> DetectAndExtractRects(
        byte[] src, int srcW, int srcH, int maxSide, int ch = 3)
    {
        byte[]? resizedPooled = null;
        float[]? detPooled = null;
        try
        {
            // --- detection preprocess: resize long side to maxSide, round to 32 ---
            double scale = (double)maxSide / Math.Max(srcW, srcH);
            if (scale > 1.0) scale = 1.0;
            var rsW = Math.Max(32, (int)(Math.Round(srcW * scale / 32.0) * 32));
            var rsH = Math.Max(32, (int)(Math.Round(srcH * scale / 32.0) * 32));
            resizedPooled = BytePool.Rent(rsW * rsH * ch);
            var resized = ResizeBilinear(src, srcW, srcH, rsW, rsH, resizedPooled, ch);

            detPooled = FloatPool.Rent(3 * rsH * rsW);
            var detData = detPooled;
            int plane = rsH * rsW;
            for (int y = 0; y < rsH; y++)
            for (int x = 0; x < rsW; x++)
            {
                int si = (y * rsW + x) * ch;
                // model trained on BGR order per inference.yml
                byte pb = resized[si], pg = resized[si + (ch == 1 ? 0 : 1)], pr = resized[si + (ch == 1 ? 0 : 2)];
                detData[0 * plane + y * rsW + x] = ((pr / 255f) - DetMean[0]) / DetStd[0];      // R? note: normalized per-channel imagenet expects RGB; yml says BGR decode but NormalizeImage order hwc then ToCHW. Use BGR channel order as decoded.
                detData[1 * plane + y * rsW + x] = ((pg / 255f) - DetMean[1]) / DetStd[1];
                detData[2 * plane + y * rsW + x] = ((pb / 255f) - DetMean[2]) / DetStd[2];
            }

            // resized is dead once normalized into detData — return immediately instead
            // of holding it through the inference native-memory peak
            BytePool.Return(resizedPooled); resizedPooled = null;
            var detTensor = new DenseTensor<float>(new Memory<float>(detData, 0, 3 * rsH * rsW), new[] { 1, 3, rsH, rsW });
            MemProbe($"det-enter {rsW}x{rsH}");
            using var detResults = GuardedInference(() => _det.Run(new[] { NamedOnnxValue.CreateFromTensor(_detInput, detTensor) }));
            MemProbe("det-inference-done");
            var probTensor = detResults[0].AsTensor<float>();
            var dims = probTensor.Dimensions.ToArray();
            int oh = dims[^2], ow = dims[^1];
            // zero-copy access — ToArray() duplicates ~3 MB/page into LOH churn
            var probs = ((DenseTensor<float>)probTensor).Buffer.Span;

            // --- binarize + connected components (DB-lite) ---
            var binary = new bool[oh * ow];
            for (int i = 0; i < probs.Length; i++) binary[i] = probs[i] > 0.3f;
            var boxes = ConnectedComponents(binary, ow, oh);

            // scale boxes back to source image coords, expand slightly, merge into lines
            double sx = (double)srcW / ow;
            double sy = (double)srcH / oh;
            var rects = new List<(float x, float y, float w, float h, float score)>();
            foreach (var b in boxes)
            {
                float bx = (float)(b.x0 * sx), by = (float)(b.y0 * sy);
                float bw = (float)((b.x1 - b.x0 + 1) * sx), bh = (float)((b.y1 - b.y0 + 1) * sy);
                if (bw < 6 || bh < 6) continue;
                // drop extreme vertical slivers (table rules/noise), but KEEP narrow text —
                // single digits (qty columns, row numbers) have aspect ~0.5
                if (bw / Math.Max(1f, bh) < 0.28f) continue;
                // expansion approximating unclip for line boxes
                float padX = bh * 0.5f, padY = bh * 0.20f;
                bx -= padX; by -= padY; bw += 2 * padX; bh += 2 * padY;
                bx = Math.Max(0, bx); by = Math.Max(0, by);
                bw = Math.Min(srcW - bx, bw); bh = Math.Min(srcH - by, bh);
                rects.Add((bx, by, bw, bh, b.mean));
            }

            // merge boxes on same line that are close horizontally
            rects = MergeLineBoxes(rects);

            // split merged-column boxes: a large continuous zero-ink vertical band inside
            // a wide box means the detector glued separate columns/cells across a gutter
            rects = SplitAtGutters(rects, src, srcW, srcH, ch);
            return rects;
        }
        finally
        {
            // detection arrays MUST return to the pool — the empty finally here rented
            // 16+ MB per page (x2 with adaptive) straight into LOH garbage, inflating the
            // managed heap to ~250 MB before gen2 collection (measured via memdiag).
            // pooled arrays are zeroed on return — no document content lingers.
            if (resizedPooled != null) BytePool.Return(resizedPooled);
            if (detPooled != null) FloatPool.Return(detPooled);
        }
    }

    // diagnostic capture of the last RecognizeCore escalation decision — additive only
    internal double _lastPassDetWr = double.NaN;
    string _diagEscOutcome = "not-triggered";
    int _diagBaseRects, _diagHiRects, _diagBaseChars, _diagHiChars;
    double _diagBaseCpl, _diagIllum, _diagNoise;
    bool _sauvolaGateFired, _binWonEver;
    int _detMaxSideExp = -1;
    int DetMaxSide()
    {
        if (_detMaxSideExp < 0)
        {
            int v;
            _detMaxSideExp = int.TryParse(Environment.GetEnvironmentVariable("HUB_OCR_DETMAXSIDE"), out v) && v >= 256
                ? Math.Min(v, _maxSide) : _maxSide;
        }
        return _detMaxSideExp;
    }
    int _diagBands;
    double _diagBandH, _diagInk, _diagBandsK;

    private List<OcrLineRecord> RecognizeCore(Bitmap bmp0, RotateFlipType rotation, out double validity, out double appliedSkew, out bool detectionFailed, out bool detectionEscalated)
    {
        detectionFailed = false;
        detectionEscalated = false;
        // no defensive copy: callers pass either the read-only original (rotation=None —
        // nothing mutates it) or a single-use probe clone (rotation mutates it in place,
        // which is fine because each clone is used exactly once). The previous inner copy
        // duplicated ~17 MB per concurrent probe for no benefit — measured peak memory.
        var bmp = bmp0;
        if (rotation != RotateFlipType.RotateNoneFlipNone) bmp.RotateFlip(rotation);
        var srcW = bmp.Width;
        var srcH = bmp.Height;
        // integer-overflow-safe sizing: reject images whose buffers would overflow int
        long srcLenLong = (long)srcW * srcH * 3;
        if (srcLenLong > int.MaxValue || srcLenLong > 2_000_000_000)
            throw new InvalidDataException($"image {srcW}x{srcH} exceeds buffer limits");
        int srcLen = (int)srcLenLong;
        var srcPooled = BytePool.Rent(srcLen);
        var srcPix = ReadPixels(bmp, srcPooled);
        return RecognizeCoreExtracted(srcPix, srcW, srcH, srcPooled, out validity, out appliedSkew, out detectionFailed, out detectionEscalated);
    }

    // byte[]-domain core entry (P1): the caller's pixels are placed into the pooled
    // working buffer exactly once — for rotated probes the placement IS the rotation,
    // so no GDI clone and no extra copy ever exists. ownership contract matches the
    // bitmap path: srcPooled backs src and is returned in finally downstream.
    private List<OcrLineRecord> RecognizeCorePixels(byte[] bgr0, int w0, int h0, RotateFlipType rotation,
        out double validity, out double appliedSkew, out bool detectionFailed, out bool detectionEscalated, bool decisionOnly = false)
    {
        int outW = rotation == RotateFlipType.Rotate180FlipNone || rotation == RotateFlipType.RotateNoneFlipNone ? w0 : h0;
        int outH = rotation == RotateFlipType.Rotate180FlipNone || rotation == RotateFlipType.RotateNoneFlipNone ? h0 : w0;
        long srcLenLong = (long)outW * outH * 3;
        if (srcLenLong > int.MaxValue || srcLenLong > 2_000_000_000)
            throw new InvalidDataException($"image {outW}x{outH} exceeds buffer limits");
        if (rotation == RotateFlipType.RotateNoneFlipNone && AdoptInputActive)
        {
            // adoption path: the caller transferred ownership of bgr0 — use it directly
            // as the source plane with zero copies. Safe because the input is read-only
            // after ingestion (universal invariant, incl. FULLBIN fresh-rent rotation)
            // and the array is returned to the pool by the outer entry only after all
            // orientation probes finish reading it.
            if (bgr0.Length < (int)srcLenLong)
                throw new InvalidDataException("adopted input plane smaller than width*height*3");
            return RecognizeCoreExtracted(bgr0, outW, outH, bgr0, out validity, out appliedSkew, out detectionFailed, out detectionEscalated, decisionOnly);
        }
        var srcPooled = BytePool.Rent((int)srcLenLong);
        if (rotation == RotateFlipType.Rotate90FlipNone) ImagePreprocessing.RotateBgr90(bgr0, w0, h0, srcPooled);
        else if (rotation == RotateFlipType.Rotate180FlipNone) ImagePreprocessing.RotateBgr180(bgr0, w0, h0, srcPooled);
        else if (rotation == RotateFlipType.Rotate270FlipNone) ImagePreprocessing.RotateBgr270(bgr0, w0, h0, srcPooled);
        else Buffer.BlockCopy(bgr0, 0, srcPooled, 0, w0 * h0 * 3);
        return RecognizeCoreExtracted(srcPooled, outW, outH, srcPooled, out validity, out appliedSkew, out detectionFailed, out detectionEscalated, decisionOnly);
    }

    // extracted pixel-domain core shared by the GDI-bitmap entry and the direct
    // byte[] pipeline: everything downstream of pixel extraction, verbatim.
    private List<OcrLineRecord> RecognizeCoreExtracted(byte[] srcPix0, int srcW, int srcH, byte[] srcPooled,
        out double validity, out double appliedSkew, out bool detectionFailed, out bool detectionEscalated, bool decisionOnly = false)
    {
        detectionFailed = false;
        detectionEscalated = false;
        int srcLen = srcW * srcH * 3; // dims validated by the calling entry
        byte[]? rotPooled = null;
        byte[]? binRotPooled = null;
        List<OcrLineRecord> resultLines;
        try
        {
        var src = srcPix0;
        Timing?.Mark("readpixels");

        // adaptive preprocessing — dual-detection cascade (zero-harm by construction).
        // Full-corpus validation of the naive gate (commit beb242c1c) proved feature-based
        // selection insufficient: sauvola rescued detection on noisy pages (0093: 10->248
        // lines) but collapsed it on others (0140: 117->1 line) with no image feature
        // separating the two groups (laplacian variance, ink-per-line both overlap).
        // Mechanistically correct trigger: compare detection yield directly — binarized
        // wins only when it finds strictly more text regions; otherwise the grayscale
        // path is kept, making harm impossible by construction. The feature gate remains
        // as a cheap pre-filter so clean pages never pay for the second detection.
        // Binarization BEFORE skew estimation — the order validated by the oracle.
        Timing?.Mark("pre-detect-skew");
        var qf = ImagePreprocessing.MeasureFeatures(src, srcW, srcH);
        _diagIllum = qf.IlluminationUnevenness; _diagNoise = qf.NoiseRatio;
        var df = ImagePreprocessing.EstimateDensity(src, srcW, srcH);
        _diagBands = df.BandCount; _diagBandH = df.MedianBandHeight; _diagInk = df.InkRatio; _diagBandsK = df.BandsPerKpx;
        // P2: hybrid mode (default) uses the binarized image only for detection — single
        // channel suffices and saves 2n simultaneous bytes (triplication carried zero
        // information). FULLBIN comparison mode still needs 3ch since recognition crops
        // read it directly.
        var fullbin = Environment.GetEnvironmentVariable("HUB_OCR_FULLBIN") == "1";
        byte[] binSrc = null;
        int binCh = 3;
        if (qf.IlluminationUnevenness > 0.09 && qf.NoiseRatio > 0.08)
        {
            _sauvolaGateFired = true;
            binCh = fullbin ? 3 : 1;
            binSrc = fullbin
                ? ImagePreprocessing.BinarizeSauvola(src, srcW, srcH)
                : ImagePreprocessing.BinarizeSauvola1ch(src, srcW, srcH);
        }
        Timing?.Mark("features-sauvola");

        // skew correction: estimator validated on synthetic rotations (reads inverted
        // sign — correction applies the estimate itself). Bilinear rotation preserves strokes.
        double skew = EstimateSkewAngle(binSrc ?? src, srcW, srcH, binSrc != null ? binCh : 3);
        appliedSkew = Math.Abs(skew) >= 0.8 ? skew : 0;
        if (Math.Abs(skew) >= 0.8)
        {
            rotPooled = BytePool.Rent(srcLen);
            src = RotateBgr(src, srcW, srcH, skew, rotPooled);
            if (binSrc != null)
            {
                // rotate binarized into the now-dead original src backing: the grayscale
                // rotation above consumed it, so srcPooled pixels are no longer needed —
                // eliminates a third full-page rent (32 MiB) and the maxArraysPerBucket=1
                // churn where that third buffer became GC garbage on every rotated page
                if (binCh == 1)
                {
                    // single-channel rotation uses a fresh rent: reusing srcPooled (3n)
                    // leaves original-src bytes beyond the first n — anything reading the
                    // backing by length rather than by channels would see stale pixels.
                    binRotPooled = BytePool.Rent(srcW * srcH);
                    binSrc = RotateBgr(binSrc, srcW, srcH, skew, binRotPooled, binCh);
                }
                else
                {
                    // fresh rent here too (FULLBIN diagnostic path): the read-only-input
                    // invariant lets RecognizePixels adopt the caller's plane without copy
                    binRotPooled = BytePool.Rent(srcW * srcH * binCh);
                    binSrc = RotateBgr(binSrc, srcW, srcH, skew, binRotPooled, binCh);
                }
            }
        }

        Timing?.Mark("skew-rotate");
        var rects = DetectAndExtractRects(src, srcW, srcH, DetMaxSide());
        Timing?.Mark("detect-base");
        if (binSrc != null)
        {
            var binRects = DetectAndExtractRects(binSrc, srcW, srcH, DetMaxSide(), binCh);
            if (binRects.Count > rects.Count)
            {
                _binWonEver = true;
                // hybrid recognition is the default (validated strictly better end-to-end:
                // winners gain MORE — 0093 CER 0.437 full-bin vs 0.265 hybrid — and victim
                // 0082 fully restored): binarized rects rescue detection, but recognition
                // reads grayscale pixels since the recognizer is trained on natural images
                // and binarized crops are out-of-distribution. HUB_OCR_FULLBIN=1 restores
                // the naive path for comparison only.
                if (Environment.GetEnvironmentVariable("HUB_OCR_FULLBIN") == "1")
                {
                    src = binSrc;
                    rects = binRects;
                }
                else
                    rects = binRects;
            }
            Timing?.Mark("detect-bin");
        }

        // adaptive resolution: dense pages (tables ~43-45 lines vs 9-13 plain, measured)
        // re-detect at higher resolution — tables need it, plain docs never pay
        {
            var probe = new List<(float x, float y, float w, float h, float score)>(rects);
            probe.Sort((a, b) => a.y.CompareTo(b.y));
            int lineCount = ReadingOrder(probe).Count;
            // adaptive-1280 is OPT-IN, not default: the full-matrix strategy comparison measured
                // net harm as a universal default (macroCER 0.1494 vs single-960 0.1397 at
                // 2.6x detection cost — it helps dense tables but damages as many other
                // pages and interferes with escalation). single-960 + evidence escalation
                // is the validated default; HUB_OCR_ADAPT=1 re-enables for investigation.
                if (lineCount >= 25 && _maxSide < 1280 && Environment.GetEnvironmentVariable("HUB_OCR_ADAPT") == "1")
                rects = DetectAndExtractRects(src, srcW, srcH, 1280);
            Timing?.Mark("detect-adaptive");
        }

        // capture detection geometry of this pass for zero-cost axis reuse (detprobe):
        // the metric is count x wide-area-fraction of the final rect set — identical
        // to what DetAxisMetric computes on a standalone detection
        {
            double wa = 0, ta = 0;
            foreach (var r in rects)
            {
                double ra = (double)r.w * r.h; ta += ra;
                if (r.w / Math.Max(1f, r.h) > 2.0) wa += ra;
            }
            double af = ta > 0 ? wa / ta : 0;
            _lastPassDetWr = rects.Count * af;
        }

        // empty-detection fallback (real-world defect, ru-ocr-benchmark-hard print_defects):
        // zero rects on an ink-bearing page is a detection failure, not a blank page —
        // fast profile at maxSide 480 silently lost entire pages while 768 detected fine.
        // Re-detect once at higher resolution; a genuinely blank page fails cheaply.
        if (rects.Count == 0 && _maxSide < 960 && InkCoverage(src, srcW, srcH) > 0.005)
            rects = DetectAndExtractRects(src, srcW, srcH, 960);
        Timing?.Mark("detect-fallback");
        // no silent success: if detection still yields nothing on an ink-bearing page,
        // the empty output must carry an explicit failure signal downstream
        if (rects.Count == 0 && InkCoverage(src, srcW, srcH) > 0.005)
            detectionFailed = true;

        // recognition extracted into a local function: the fragmentation-escalation
        // cascade re-runs it when base-resolution output is corrupt (see below)
        List<OcrLineRecord> RecognizeRects(List<(float x, float y, float w, float h, float score)> inputRects)
        {
        var lines = new List<OcrLineRecord>();

        // reading order: cluster by vertical center then x
        inputRects.Sort((a, b) => a.y.CompareTo(b.y));
        var ordered = ReadingOrder(inputRects);

        // --- recognition per crop (parallel: crops are independent, session.Run is thread-safe) ---
        // thread-local grow-only buffers: per-row allocations otherwise churn the LOH
        // (~10-30 MB/page) and the runtime never decommits (measured 2.6 GB over 100 pages)
        var linesArr = new OcrLineRecord?[ordered.Count];
        Parallel.For(0, ordered.Count, rowParallelism,
            () => new RowBuffers(),
            (oi, loopState, buf) =>
        {
            var r = ordered[oi];
            // pad crops: tight DB boxes clip edge glyphs (leading digits in amounts)
            int ch0 = (int)Math.Ceiling(r.h);
            int padX = 3, padY = 1;
            int cx = (int)r.x - padX, cy = (int)r.y - padY;
            int cw = (int)Math.Ceiling(r.w) + padX * 2, ch = ch0 + padY * 2;
            if (cx < 0) { cw += cx; cx = 0; }
            if (cy < 0) { ch += cy; cy = 0; }
            cw = Math.Min(cw, srcW - cx); ch = Math.Min(ch, srcH - cy);
            long tPrep0 = Timing != null ? System.Diagnostics.Stopwatch.GetTimestamp() : 0;
            var crop = CropBgr(src, srcW, srcH, cx, cy, cw, ch, buf.EnsureCrop(cw * ch * 3));
            int targetH = 48;
            int targetW = Math.Clamp((int)Math.Ceiling(cw * (targetH / (double)ch)), 16, MaxRecWidth);
            // Width cap 2560 not 1280: dense full-width lines have aspect 30-45, and clamping
            // to 1280 squashed them 1.3-1.7x horizontally, measurably corrupting recognition
            // (PP-OCRv6-tiny degrades already at mild squash; v5 survives moderate but not hard).
            // Bucket widths to multiples of 64 (white-padded): unbounded width diversity
            // makes the onnxruntime native arena retain memory for every distinct shape
            // (~+20 MB/page, 2.6 GB over 100 pages). With ~20 shapes arena blocks get reused.
            int bucketW = RecBucketWidth(targetW);
            var resizedCrop = ResizeBilinear(crop, cw, ch, targetW, targetH, buf.EnsureResized(targetW * targetH * 3));

            int recLen = 3 * targetH * bucketW;
            var recData = buf.EnsureRecData(recLen);
            int rp = targetH * bucketW;
            Array.Fill(recData, 1.0f, 0, recLen); // normalized white padding (+1.0)
            for (int y = 0; y < targetH; y++)
            for (int x = 0; x < targetW; x++)
            {
                int si = (y * targetW + x) * 3;
                int di = y * bucketW + x;
                // fused-normalization export: feed raw 0..255 in BGR order
                recData[0 * rp + di] = (resizedCrop[si + 0] / 255f - 0.5f) / 0.5f;
                recData[1 * rp + di] = (resizedCrop[si + 1] / 255f - 0.5f) / 0.5f;
                recData[2 * rp + di] = (resizedCrop[si + 2] / 255f - 0.5f) / 0.5f;
            }

            var recTensor = new DenseTensor<float>(new Memory<float>(recData, 0, recLen), new[] { 1, 3, targetH, bucketW });
            long tInfer0 = Timing != null ? System.Diagnostics.Stopwatch.GetTimestamp() : 0;
            if (Timing != null) buf.PrepTicks += tInfer0 - tPrep0;
            using var recResults = GuardedInference(() => _rec.Run(new[] { NamedOnnxValue.CreateFromTensor(_recInput, recTensor) }));
            long tDec0 = 0;
            if (Timing != null) { tDec0 = System.Diagnostics.Stopwatch.GetTimestamp(); buf.InferTicks += tDec0 - tInfer0; }
            MemProbe($"rec-done w{bucketW}");
            var outTensor = recResults[0].AsTensor<float>();
            var od = outTensor.Dimensions.ToArray();
            // zero-copy decode — ToArray() duplicates up to 0.5 MB per row into LOH churn
            var logits = ((DenseTensor<float>)outTensor).Buffer.Span;
            int T = od[1], C = od[2];
            var dec = CtcDecoder.Decode(logits, T, C, _keys, SpaceBias);
            var text = dec.Text;
            var decText = text;
            var emitSteps = dec.EmitSteps;
            double scoreSum = dec.MeanCharScore * dec.CharCount; int scoreCnt = dec.CharCount;
            // timestep spacing: gaps between consecutive CTC emission steps scale with
            // character pitch; a word space appears as a gap well above the median pitch.
            // DISABLED BY DEFAULT (2026-12-04, measured evidence): the core premise is false —
            // gapdiag measurement showed true space gaps (2-4 steps) overlap slow intra-word
            // transitions at wide cyrillic letters (5+: Н→Д, о→м), so insertions landed inside
            // words ("Н ДС", "в то м числе") while true spaces went missing. Validated on the
            // full 145-page corpus: orientation decisions unchanged 145/145, cost ratio 0.970,
            // nonfunction short fragments -28%, artifacts eliminated; synthetic exact-truth WER
            // 0.189 vs 0.235 with the heuristic on. HUB_OCR_GAPSPACE=1 re-enables the legacy
            // insertion heuristic as a kill-switch.
            if (emitSteps.Count > 4 && Environment.GetEnvironmentVariable("HUB_OCR_GAPSPACE") == "1")
            {
                var diffs = new List<int>();
                for (int i = 1; i < emitSteps.Count; i++) diffs.Add(emitSteps[i] - emitSteps[i - 1]);
                var sortedDiffs = diffs.OrderBy(v => v).ToList();
                int med = sortedDiffs[sortedDiffs.Count / 2];
                if (med > 0)
                {
                    int spaceThresh = Math.Max(med + 2, (int)Math.Round(med * 1.7));
                    var spaced = new StringBuilder();
                    spaced.Append(text[0]);
                    for (int i = 1; i < text.Length; i++)
                    {
                        // skip heuristic insertion where the model already emitted a space —
                        // otherwise every model space gets duplicated by the gap heuristic
                        if (emitSteps[i] - emitSteps[i - 1] >= spaceThresh
                            && text[i] != ' ' && text[i - 1] != ' ')
                            spaced.Append(' ');
                        spaced.Append(text[i]);
                    }
                    text = spaced.ToString();
                }
            }
            if (Environment.GetEnvironmentVariable("HUB_OCR_GAPDIAG") == "1" && emitSteps.Count > 4)
            {
                // diagnostic: per-row emission-gap profile aligned to characters.
                // diffs[k] is the emission-step gap before text[k+1]. space positions in
                // the decoded text identify model-emitted spaces; analysis compares gap
                // magnitudes at true spaces vs intra-word positions (false-insert study)
                var dg = new StringBuilder(decText.Length * 3 + 64);
                dg.Append("GAPDIAG\t");
                foreach (var tc in decText) dg.Append(tc == '\t' || tc == '\n' ? ' ' : tc);
                dg.Append('\t');
                for (int i = 1; i < emitSteps.Count; i++)
                {
                    if (i > 1) dg.Append(',');
                    dg.Append(emitSteps[i] - emitSteps[i - 1]);
                }
                Console.Error.WriteLine(dg.ToString());
            }
            var rawText = text;
            // homoglyph fix: cyrillic model maps visually-identical Latin letters to
            // Cyrillic (H->Н, B->В...). In alphanumeric serial-like tokens (digit present
            // plus ASCII letter present) normalize homoglyphs back to Latin.
            if (text.Length > 2) text = FixSerialHomoglyphs(text);
            // punctuation spacing: letter-comma-letter glue ("RUB,control") gets a space;
            // digit-comma-digit ("22560,00" amounts) never touched — typography rule
            text = System.Text.RegularExpressions.Regex.Replace(text, @"(?<=[\p{L}][,;:])(?=\p{L})", " ");
            // dictionary respacing: only inserts spaces, never alters characters
            if (RespacerInstance != null && text.Length > 6) text = RespacerInstance.RespaceLine(text);
            if (text.Length > 2)
            {
                // collapse any residual double spaces introduced by layered spacing passes
                while (text.Contains("  ")) text = text.Replace("  ", " ");
                // inverse correction: merge spuriously split cyrillic words produced by
                // stretched justified text (validated: 63 improved / 0 regressed on 145 pages)
                if (RespacerInstance != null && text.Length > 6) text = RespacerInstance.MergeSpuriousSplits(text);
            }
            if (text.Length > 0)
            {
                linesArr[oi] = new OcrLineRecord
                {
                    Text = text,
                    RawText = rawText,
                    X = r.x, Y = r.y, Width = r.w, Height = r.h,
                    Confidence = scoreCnt > 0 ? Math.Min(1.0, scoreSum / scoreCnt / 15.0 + 0.5) : null
                };
            }
            if (Timing != null) buf.DecodeTicks += System.Diagnostics.Stopwatch.GetTimestamp() - tDec0;
            return buf;
        },
        buf =>
        {
            if (Timing == null) return;
            lock (Timing) { _loopPrep += buf.PrepTicks; _loopInfer += buf.InferTicks; _loopDecode += buf.DecodeTicks; }
        });
        lines.AddRange(linesArr.Where(x => x != null)!);
        return lines;
        }

        // P1 lifetime: the binarized detection plane is dead after base detection —
        // escalation passes use src exclusively (verified by audit of all binSrc uses).
        binSrc = null;
        if (Environment.GetEnvironmentVariable("HUB_OCR_MIDGC") == "1")
        {
            // measured experiment: reclaim the dead detection plane + detection
            // temporaries before the recognition allocation burst, so they do not
            // co-live inside the intra-page peak.
            GC.Collect(2, GCCollectionMode.Optimized, blocking: true, compacting: false);
        }
        var lines = RecognizeRects(rects);

        // fragmentation-escalation cascade (P1 detection, validated on resolution sweep):
        // detection-limited pages produce fragmented garbage at base resolution — few
        // characters per line (0107: 8, 0111: 5.2, 0100: 5.2 vs corpus p10 = 13.4) — while
        // detection at 1920 rescues them end-to-end (0107 CER 1.0->0.24, 0096 0.99->0.14,
        // 0111 0.94->0.26, 0100 0.89->0.21). Trigger: mean chars-per-line < 12, or total
        // detection failure on an ink-bearing page. Selection is zero-harm by construction:
        // the escalated output wins only with strictly more recognized characters, and the
        // base output on triggered pages is corrupt by definition. Cost (2-3x time, peak
        // RSS up to ~800MB at 1920) is paid only on triggered pages — 5/145 in the corpus,
        // never on clean documents.
        if (Timing != null)
        {
            double freq = System.Diagnostics.Stopwatch.Frequency;
            Timing.MarkAggregates(_loopPrep * 1000 / (long)freq, _loopInfer * 1000 / (long)freq, _loopDecode * 1000 / (long)freq);
            _loopPrep = _loopInfer = _loopDecode = 0;
        }
        Timing?.Mark("recognition-total");
        int baseChars = lines.Sum(l => (l.Text ?? string.Empty).Length);
        double charsPerLine = lines.Count > 0 ? (double)baseChars / lines.Count : 0;
        bool fragmented = lines.Count > 0 && charsPerLine < 12;
        // evidence-based escalation trigger (P3 matrix exp-s960fix diagnostics, 145 pages):
        // clean low-density pages fragment legitimately — rejected escalations all had
        // noise <= 0.027, illum <= 0.013 with hiChars ~= baseChars (pure wasted cost).
        // Rescue-needing pages are degraded: 0096 noise 0.119, 0106 0.38, 0111 0.388,
        // 0107 0.502, 0100 0.252 — wide non-overlapping margins. Degradation alone is
        // insufficient: 0097/0098/0099 have noise 0.13-0.19 yet read fine at high yield.
        // Failure evidence is required too: fragmentation, detection failure, or low
        // absolute yield. 0100 (364 chars, cpl 18 looks normal yet most content missing)
        // shows chars-per-line cannot see absent text — yield can.
        // trigger v2: failure evidence alone — the degradation requirement was an artifact
        // of the broken chars-only acceptance (0009/0067 were mislabeled 'false triggers';
        // direct-1920 probing proved they genuinely benefit: 0.195->0.060, 0.174->0.095).
        // Over-triggering is bounded-cost zero-harm by the acceptance test below.
        bool lowYield = lines.Count > 0 && baseChars < 700;
        bool trigger = detectionFailed || fragmented || lowYield;
        _diagEscOutcome = "not-triggered";
        double rawTrigVal = -1;
        if (trigger) rawTrigVal = ValidityScore(lines);
        _diagBaseRects = rects.Count;
        _diagBaseChars = baseChars;
        _diagBaseCpl = charsPerLine;
        int escRes = int.TryParse(Environment.GetEnvironmentVariable("HUB_OCR_ESCRES"), out var er) && er >= 960 ? er : 1920;
        double escGate = double.TryParse(Environment.GetEnvironmentVariable("HUB_OCR_ESCGATE"), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var eg) ? eg : 0.9;
        if (escGate >= 0 && trigger)
        {
            double baseVal = ValidityScore(lines);
            if (baseVal >= escGate)
            {
                trigger = false;
                _diagEscOutcome = "gated-validity";
            }
        }
        if (trigger && !decisionOnly && _maxSide < escRes
            && Environment.GetEnvironmentVariable("HUB_OCR_NOESCALATE") != "1")
        {
            var hiRects = DetectAndExtractRects(src, srcW, srcH, escRes);
            Timing?.Mark("detect-escalation");
            _diagHiRects = hiRects.Count;
            // count-gate removed (P3): base fragmentation can yield MORE small rects than
            // correct high-res detection (0107: 261 fragments at 960 vs 113 lines at 1920) —
            // the gate blocked exactly the rescues the trigger exists for. Zero-harm is
            // preserved by the 1.5x decisive-recovery test below, not by rect counting.
            // overlap instrumentation: fraction of hi-rect area already covered by base
            // detection. Hypothesis: rejected cascades re-detect the SAME content (high
            // overlap — nothing new to rescue); accepted rescues find genuinely new area
            // (low overlap). If separable, the recognition phase can be skipped when
            // overlap is high — saving 60-70% of the cascade cost on wasted triggers
            // without any prediction risk: geometry measured before committing recognition.
            double ovFrac = HiRectCoverage(rects, hiRects);
            // structure-aware base-geometry diagnostics (P6, waste prediction):
            // sov — self-overlap: fraction of base-rect area overlapped by OTHER base
            //   rects. fragmented detection stacks pieces of the same logical line
            //   (high); correct detection tiles cleanly (low).
            // xcl — x-cluster strength: fraction of rects whose x-start shares a
            //   cluster (within one glyph width) with 3+ other rects. tables align in
            //   columns (high); chaotic fragmentation scatters x positions (low).
            // wcv — width coefficient of variation (exploratory, sign unclear).
            double sovFrac = 0, xclFrac = 0, wcvVal = 0;
            {
                double ovA = 0, totA = 0;
                var widths = new List<double>();
                var xs = new List<float>();
                for (int i = 0; i < rects.Count; i++)
                {
                    var a = rects[i];
                    double aa = (double)a.w * a.h;
                    if (aa <= 0) continue;
                    totA += aa;
                    widths.Add(a.w);
                    xs.Add(a.x);
                    double bestOv = 0;
                    for (int j = 0; j < rects.Count; j++)
                    {
                        if (j == i) continue;
                        var bq = rects[j];
                        float ix = Math.Max(0, Math.Min(a.x + a.w, bq.x + bq.w) - Math.Max(a.x, bq.x));
                        float iy = Math.Max(0, Math.Min(a.y + a.h, bq.y + bq.h) - Math.Max(a.y, bq.y));
                        double inter = (double)ix * iy;
                        if (inter > bestOv) bestOv = inter;
                    }
                    ovA += Math.Min(bestOv, aa);
                }
                sovFrac = totA > 0 ? ovA / totA : 0;
                if (widths.Count > 1)
                {
                    double mw = widths.Average();
                    double varw = widths.Select(w => (w - mw) * (w - mw)).Average();
                    wcvVal = mw > 0 ? Math.Sqrt(varw) / mw : 0;
                }
                if (xs.Count > 4)
                {
                    xs.Sort();
                    float medW = widths.OrderBy(w => w).ElementAt(widths.Count / 2) > 0 ? (float)widths.OrderBy(w => w).ElementAt(widths.Count / 2) : 10f;
                    float tolX = Math.Max(8f, medW * 0.15f);
                    var clustered = new bool[xs.Count];
                    for (int i = 0; i < xs.Count; i++)
                    {
                        int near = 0;
                        for (int j = 0; j < xs.Count; j++)
                            if (i != j && Math.Abs(xs[j] - xs[i]) <= tolX) near++;
                        clustered[i] = near >= 3;
                    }
                    int inCluster = 0;
                    foreach (var c in clustered) if (c) inCluster++;
                    xclFrac = (double)inCluster / xs.Count;
                }
            }
            int ex0 = 0, ex1 = 0, ex2 = 0;
            foreach (var hr in hiRects)
            {
                float bestDx = float.MaxValue;
                foreach (var br in rects)
                {
                    float dx = Math.Max(Math.Abs(hr.x - br.x), Math.Abs(hr.y - br.y));
                    dx = Math.Max(dx, Math.Abs(hr.w - br.w));
                    dx = Math.Max(dx, Math.Abs(hr.h - br.h));
                    if (dx < bestDx) bestDx = dx;
                }
                if (bestDx <= 0.5f) ex0++;
                else if (bestDx <= 1.5f) ex1++;
                else if (bestDx <= 2.5f) ex2++;
            }
            string exDiag = hiRects.Count + "/" + ex0 + "/" + ex1 + "/" + ex2;
            if (hiRects.Count > 0)
            {
                var hiLines = RecognizeRects(hiRects);
                int hiChars = hiLines.Sum(l => (l.Text ?? string.Empty).Length);
                _diagHiChars = hiChars;
                // decisive-recovery threshold: true fragmentation rescue multiplies
                // content 6-271x (0107: 16->4336 chars); marginal differences (~1.0x) are
                // redistribution coin flips — they caused the only scan-variant regressions
                // in corpus validation while yielding noise-level gains. 1.5x adopts
                // escalation only when it recovers substantial missing text.
                // acceptance v2: chars multiplication alone cannot see quality-improving
                // redistribution (0009: 686 vs 751 chars yet CER 0.195 vs 0.060). Composite
                // chars x validity captures both content volume and correctness; the 1.5x
                // fragmentation rule is kept for the decisive-rescue case it was tuned on.
                // Validity computed with the same dictionary machinery as the final output.
                double baseValidity = ValidityScore(lines);
                double hiValidity = ValidityScore(hiLines);
                double baseScore = baseChars * baseValidity;
                double hiScore = hiChars * hiValidity;
                if (hiChars > baseChars * 1.5 || hiScore > baseScore * 1.05)
                {
                    lines = hiLines;
                    detectionEscalated = true;
                    _diagEscOutcome = "accepted-v" + rawTrigVal.ToString("F2", System.Globalization.CultureInfo.InvariantCulture) + "-ov" + ovFrac.ToString("F2", System.Globalization.CultureInfo.InvariantCulture) + "-ex" + exDiag + "-sov" + sovFrac.ToString("F2", System.Globalization.CultureInfo.InvariantCulture) + "-xcl" + xclFrac.ToString("F2", System.Globalization.CultureInfo.InvariantCulture) + "-wcv" + wcvVal.ToString("F2", System.Globalization.CultureInfo.InvariantCulture);
                }
                else _diagEscOutcome = "rejected-v" + rawTrigVal.ToString("F2", System.Globalization.CultureInfo.InvariantCulture) + "-ov" + ovFrac.ToString("F2", System.Globalization.CultureInfo.InvariantCulture) + "-ex" + exDiag + "-sov" + sovFrac.ToString("F2", System.Globalization.CultureInfo.InvariantCulture) + "-xcl" + xclFrac.ToString("F2", System.Globalization.CultureInfo.InvariantCulture) + "-wcv" + wcvVal.ToString("F2", System.Globalization.CultureInfo.InvariantCulture);
            }
        }

        detectionFailed = lines.Count == 0 && InkCoverage(src, srcW, srcH) > 0.005;
        validity = ValidityScore(lines);
        resultLines = lines;
        }
        finally
        {
            if (!ReferenceEquals(srcPooled, AdoptedInputPlane)) BytePool.Return(srcPooled);
            if (rotPooled != null) BytePool.Return(rotPooled);
            if (binRotPooled != null && !ReferenceEquals(binRotPooled, srcPooled)) BytePool.Return(binRotPooled);
        }
        return resultLines;
    }

    // bounded row parallelism: unlimited degree multiplies in-flight buffers per core
    private static readonly ParallelOptions rowParallelism = new()
    {
        MaxDegreeOfParallelism = int.TryParse(Environment.GetEnvironmentVariable("HUB_OCR_ROWPAR"), out var rp) ? Math.Clamp(rp, 1, 8) : 3
    };

    // grow-only per-thread buffers for the row-recognition loop: bounds memory at
    // threads x max-row-size instead of unbounded LOH churn
    private sealed class RowBuffers
    {
        public long PrepTicks;
        public long InferTicks;
        public long DecodeTicks;
        private byte[] _crop = Array.Empty<byte>();
        private byte[] _resized = Array.Empty<byte>();
        private float[] _recData = Array.Empty<float>();
        public byte[] EnsureCrop(int n) { if (_crop.Length < n) _crop = new byte[n]; return _crop; }
        public byte[] EnsureResized(int n) { if (_resized.Length < n) _resized = new byte[n]; return _resized; }
        public float[] EnsureRecData(int n) { if (_recData.Length < n) _recData = new float[n]; return _recData; }
    }

    // recognizer width bucketing (P2): per-shape memory-pattern retention scales with
    // width (width-2560 activations are 40x width-64). 64-step allows ~40 distinct shapes;
    // geometric ladder caps diversity at 9 regardless of document. Padding is white/no-op
    // for CTC — only the padding amount changes, never glyph geometry.
    private static readonly int[] GeomBuckets = { 128, 256, 384, 512, 768, 1024, 1536, 2048, 2560 };
    private static int RecBucketWidth(int targetW)
    {
        string mode = (Environment.GetEnvironmentVariable("HUB_OCR_RECBUCKET") ?? "64").Trim().ToLowerInvariant();
        if (mode == "geom")
        {
            foreach (var b in GeomBuckets)
                if (targetW <= b) return b;
            return MaxRecWidth;
        }
        int step = int.TryParse(mode, out var s) && s >= 32 ? s : 64;
        return Math.Min(((targetW + step - 1) / step) * step, MaxRecWidth);
    }

    private static readonly System.Collections.Generic.Dictionary<char,char> Homoglyphs = new()
    {
        ['А']='A',['В']='B',['Е']='E',['К']='K',['М']='M',['Н']='H',['О']='O',['Р']='P',['С']='C',['Т']='T',['Х']='X',['а']='a',['е']='e',['о']='o',['р']='p',['с']='c',['х']='x',['у']='y',['Ф']='F'
    };

    internal static string FixSerialHomoglyphs(string text)
    {
        return System.Text.RegularExpressions.Regex.Replace(text, @"[A-Za-zА-Яа-я0-9№][A-Za-zА-Яа-я0-9\-/№]{3,}", m =>
        {
            var tok = m.Value;
            var chars = tok.ToCharArray();
            bool changed = false;
            int i = 0;
            while (i < chars.Length)
            {
                // maximal run of uppercase-homoglyph/latin-uppercase letters, digits, -, /
                if (!(char.IsDigit(chars[i]) || chars[i] == '-' || chars[i] == '/' || chars[i] == '\u2116' ||
                      (char.IsLetter(chars[i]) && (chars[i] < 128 ? char.IsUpper(chars[i]) : HomoglyphUpperSet.Contains(chars[i])))))
                { i++; continue; }
                int start = i;
                while (i < chars.Length && (char.IsDigit(chars[i]) || chars[i] == '-' || chars[i] == '/' || chars[i] == '\u2116' ||
                       (char.IsLetter(chars[i]) && (chars[i] < 128 ? char.IsUpper(chars[i]) : HomoglyphUpperSet.Contains(chars[i])))))
                    i++;
                int len = i - start;
                if (len < 4) continue;
                bool hasDigit = false, hasLetter = false, hasCyrillic = false, hasNumero = false;
                for (int k = start; k < i; k++)
                {
                    if (char.IsDigit(chars[k])) hasDigit = true;
                    else if (chars[k] == '\u2116') hasNumero = true;
                    else if (char.IsLetter(chars[k])) { hasLetter = true; if (chars[k] >= 128) hasCyrillic = true; }
                }
                // restore only mixed letter+digit segments containing cyrillic homoglyphs or
                // an embedded numero sign (the cyrillic recognition model emits U+2116 for the
                // Latin N glyph inside technical identifiers; legitimate numero usage is always
                // a standalone token separated by whitespace, so embedded context is unambiguous)
                if (!hasDigit || !hasLetter || !(hasCyrillic || hasNumero)) continue;
                for (int k = start; k < i; k++)
                {
                    if (chars[k] == '\u2116') { chars[k] = 'N'; changed = true; }
                    else if (Homoglyphs.TryGetValue(chars[k], out var latin)) { chars[k] = latin; changed = true; }
                }
            }
            return changed ? new string(chars) : tok;
        });
    }

    private static readonly System.Collections.Generic.HashSet<char> HomoglyphUpperSet = new()
        { 'А','В','Е','К','М','Н','О','Р','С','Т','Х', 'Ф'};
    private static List<(float x, float y, float w, float h, float score)> MergeLineBoxes(List<(float x, float y, float w, float h, float score)> rects)
    {
        var byLine = rects.OrderBy(r => r.y).ToList();
        var merged = new List<(float x, float y, float w, float h, float score)>();
        var used = new bool[byLine.Count];
        for (int i = 0; i < byLine.Count; i++)
        {
            if (used[i]) continue;
            var cur = byLine[i];
            used[i] = true;
            bool again = true;
            while (again)
            {
                again = false;
                for (int j = 0; j < byLine.Count; j++)
                {
                    if (used[j]) continue;
                    var o = byLine[j];
                    float vOverlap = Math.Min(cur.y + cur.h, o.y + o.h) - Math.Max(cur.y, o.y);
                    if (vOverlap < 0.5f * Math.Min(cur.h, o.h)) continue;
                    float gap = Math.Max(o.x, cur.x + cur.w) - Math.Min(o.x + o.w, cur.x);
                    float gap2 = Math.Max(cur.x, o.x + o.w) - Math.Min(cur.x + cur.w, o.x);
                    float realGap = Math.Max(gap, gap2);
                    if (realGap > cur.h * 2.5f) continue;
                    float x0 = Math.Min(cur.x, o.x), y0 = Math.Min(cur.y, o.y);
                    float x1 = Math.Max(cur.x + cur.w, o.x + o.w), y1 = Math.Max(cur.y + cur.h, o.y + o.h);
                    cur = (x0, y0, x1 - x0, y1 - y0, Math.Max(cur.score, o.score));
                    used[j] = true;
                    again = true;
                }
            }
            merged.Add(cur);
        }
        return merged;
    }

    private static List<(float x, float y, float w, float h, float score)> ReadingOrder(List<(float x, float y, float w, float h, float score)> rects)
    {
        // two-column detection: x-projection of narrow boxes; a wide zero-coverage
        // vertical band in the central region means columnar layout
        float pageRight = rects.Count > 0 ? rects.Max(r => r.x + r.w) : 0;
        if (pageRight > 100 && rects.Count >= 6)
        {
            int bins = (int)Math.Ceiling(pageRight / 4.0) + 1;
            var cover = new int[bins];
            float wideThresh = pageRight * 0.55f;
            // vote by LEFT-EDGE positions only: spanning titles cover the gutter and
            // defeat coverage analysis, but their left edge is just one vote in one bin
            foreach (var r in rects)
            {
                if (r.w > wideThresh) continue;
                int b0 = Math.Clamp((int)(r.x / 4), 0, bins - 1);
                cover[b0]++;
            }
            int lo = (int)(bins * 0.25), hi = (int)(bins * 0.75);
            int bestStart = -1, bestLen = 0, curStart = -1, curLen = 0;
            for (int b = lo; b < hi; b++)
            {
                if (cover[b] == 0) { if (curStart < 0) curStart = b; curLen++; if (curLen > bestLen) { bestLen = curLen; bestStart = curStart; } }
                else { curStart = -1; curLen = 0; }
            }
            float gapWidth = bestLen * 4f;
            if (bestStart >= 0 && gapWidth >= pageRight * 0.015f)
            {
                // separator: end of the empty left-edge band (just before the right
                // column starts); assign by box left edge — robust to line-length variance
                float gapX = (bestStart + bestLen) * 4f - 2f;
                var left = rects.Where(r => r.x < gapX && r.w <= wideThresh).ToList();
                var right = rects.Where(r => r.x >= gapX && r.w <= wideThresh).ToList();
                var spanning = rects.Where(r => r.w > wideThresh).OrderBy(r => r.y).ToList();
                if (left.Count >= 2 && right.Count >= 2)
                {
                    // prose columns have lines spanning most of the column width;
                    // table cells are short and irregular — those must keep row order
                    float leftColW = gapX, rightColW = pageRight - gapX;
                    var lw = left.Select(r => r.w).OrderBy(v => v).ToList();
                    var rw = right.Select(r => r.w).OrderBy(v => v).ToList();
                    float medL = lw[lw.Count / 2], medR = rw[rw.Count / 2];
                    bool proseLike = medL > leftColW * 0.45f && medR > rightColW * 0.45f;
                    if (!proseLike) return RowOrder(rects);
                }
                if (left.Count >= 2 && right.Count >= 2)
                {
                    var result = new List<(float x, float y, float w, float h, float score)>();
                    var leftOrdered = RowOrder(left);
                    var rightOrdered = RowOrder(right);
                    // spanning rows (titles) interleave by y into the left column flow
                    int si = 0;
                    foreach (var l in leftOrdered)
                    {
                        while (si < spanning.Count && spanning[si].y + spanning[si].h / 2 < l.y + l.h / 2) { result.Add(spanning[si]); si++; }
                        result.Add(l);
                    }
                    while (si < spanning.Count) { result.Add(spanning[si]); si++; }
                    result.AddRange(rightOrdered);
                    return result;
                }
            }
        }
        return RowOrder(rects);
    }

    private static List<(float x, float y, float w, float h, float score)> RowOrder(List<(float x, float y, float w, float h, float score)> rects)
    {
        var result = new List<(float x, float y, float w, float h, float score)>();
        var remaining = rects.OrderBy(r => r.y).ToList();
        while (remaining.Count > 0)
        {
            var first = remaining[0];
            float lineY = first.y;
            float lineH = first.h;
            var sameLine = remaining.Where(r => Math.Abs(r.y - lineY) < lineH * 0.8f).OrderBy(r => r.x).ToList();
            result.AddRange(sameLine);
            remaining = remaining.Except(sameLine).ToList();
        }
        return result;
    }

    private static List<(int x0, int y0, int x1, int y1, float mean)> ConnectedComponents(bool[] binary, int w, int h)
    {
        var visited = new bool[w * h];
        var result = new List<(int, int, int, int, float)>();
        var stack = new Stack<int>();
        for (int start = 0; start < binary.Length; start++)
        {
            if (!binary[start] || visited[start]) continue;
            int x0 = w, y0 = h, x1 = 0, y1 = 0, count = 0;
            stack.Push(start);
            visited[start] = true;
            while (stack.Count > 0)
            {
                int idx = stack.Pop();
                int x = idx % w, y = idx / w;
                count++;
                if (x < x0) x0 = x; if (x > x1) x1 = x;
                if (y < y0) y0 = y; if (y > y1) y1 = y;
                for (int dy = -1; dy <= 1; dy++)
                for (int dx = -1; dx <= 1; dx++)
                {
                    int nx = x + dx, ny = y + dy;
                    if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
                    int ni = ny * w + nx;
                    if (binary[ni] && !visited[ni]) { visited[ni] = true; stack.Push(ni); }
                }
            }
            if (count >= 3) result.Add((x0, y0, x1, y1, 1f));
        }
        return result;
    }

    // large-array pools: ArrayPool.Shared drops arrays >1MB (allocates fresh each rent),
    // which defeats pooling for page-size buffers (11+ MB at 200 dpi)
            // pooled buffers carry sensitive document content — always zero before return
        // so plaintext never lingers in reused memory (defense for shared-process hosting)
        private static class BytePool
    {
        private static readonly System.Buffers.ArrayPool<byte> Pool = System.Buffers.ArrayPool<byte>.Create(32 * 1024 * 1024, 1);
        public static byte[] Rent(int len) => Pool.Rent(len);
        public static void Return(byte[] arr) { Array.Clear(arr, 0, arr.Length); Pool.Return(arr); }
    }
    private static class FloatPool
    {
        private static readonly System.Buffers.ArrayPool<float> Pool = System.Buffers.ArrayPool<float>.Create(16 * 1024 * 1024, 1);
        public static float[] Rent(int len) => Pool.Rent(len);
        public static void Return(float[] arr) { Array.Clear(arr, 0, arr.Length); Pool.Return(arr); }
    }

    // global limit on concurrent native ONNX inferences across ALL nested parallel loops
    // (orientation probes x row loops x caller-level page parallelism) — bounds native memory
    private static readonly bool MemDiag = Environment.GetEnvironmentVariable("HUB_OCR_MEMDIAG") == "1";

    internal static void MemProbe(string phase)
    {
        if (!MemDiag) return;
        var ws = System.Diagnostics.Process.GetCurrentProcess().WorkingSet64 / 1048576.0;
        var priv = System.Diagnostics.Process.GetCurrentProcess().PrivateMemorySize64 / 1048576.0;
        var gc = GC.GetTotalMemory(false) / 1048576.0;
        Console.Error.WriteLine($"[mem] {phase}: ws={ws:F0} priv={priv:F0} gc={gc:F0}");
    }

    private static readonly System.Threading.SemaphoreSlim GlobalInferenceSlots = new(4, 4);
    private static T GuardedInference<T>(Func<T> run)
    {
        GlobalInferenceSlots.Wait();
        try { return run(); }
        finally { GlobalInferenceSlots.Release(); }
    }

    private static byte[] ReadPixels(Bitmap bmp, byte[]? dstBuf = null)
    {
        var rect = new Rectangle(0, 0, bmp.Width, bmp.Height);
        var data = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
        try
        {
            int need = bmp.Width * bmp.Height * 3;
            var pixels = dstBuf != null && dstBuf.Length >= need ? dstBuf : new byte[need];
            int stride = data.Stride;
            int rowBytes = bmp.Width * 3;
            if (stride == rowBytes)
            {
                // contiguous layout: one bulk copy for the whole image
                System.Runtime.InteropServices.Marshal.Copy(data.Scan0, pixels, 0, need);
            }
            else
            {
                // direct per-row copy into destination — no intermediate row buffer
                // (previously each row was copied twice plus a fresh row array per call:
                // measured 257-533 ms/page on 2000x2900 scans)
                for (int y = 0; y < bmp.Height; y++)
                    System.Runtime.InteropServices.Marshal.Copy(data.Scan0 + y * stride, pixels, y * rowBytes, rowBytes);
            }
            return pixels;
        }
        finally { bmp.UnlockBits(data); }
    }

    // Estimate small-angle skew: maximize variance of horizontal ink projection
    // over candidate angles, computed on a strided grayscale view. Cheap (~30ms).
    private static double EstimateSkewAngle(byte[] src, int w, int h, int ch = 3)
    {
        int stride = Math.Max(1, w / 480);
        int gw = w / stride, gh = h / stride;
        if (gw < 50 || gh < 50) return 0;
        var gray = new byte[gw * gh];
        for (int y = 0; y < gh; y++)
        for (int x = 0; x < gw; x++)
        {
            int si = ((y * stride) * w + x * stride) * ch;
            gray[y * gw + x] = ch == 1 ? src[si] : (byte)((src[si] + src[si + 1] + src[si + 2]) / 3);
        }
        double bestVar = double.MinValue, bestAngle = 0;
        for (double a = -5.0; a <= 5.001; a += 0.5)
        {
            double tan = Math.Tan(a * Math.PI / 180.0);
            var rowSum = new double[gh];
            for (int y = 0; y < gh; y++)
            for (int x = 0; x < gw; x++)
            {
                int yy = (int)Math.Round(y + x * tan);
                if (yy >= 0 && yy < gh && gray[y * gw + x] < 128) rowSum[yy]++;
            }
            double mean = 0; int cnt = 0;
            foreach (var v in rowSum) { mean += v; cnt++; }
            mean /= cnt;
            double var = 0;
            foreach (var v in rowSum) var += (v - mean) * (v - mean);
            if (var > bestVar) { bestVar = var; bestAngle = a; }
        }
        return bestAngle;
    }

    // Rotate BGR pixel array by angle degrees around center; same dims, white fill, bilinear.
    private static byte[] RotateBgr(byte[] src, int w, int h, double angleDeg, byte[]? dstBuf = null, int ch = 3)
    {
        double rad = angleDeg * Math.PI / 180.0;
        double cos = Math.Cos(rad), sin = Math.Sin(rad);
        double cx = w / 2.0, cy = h / 2.0;
        var dst = dstBuf != null && dstBuf.Length >= src.Length ? dstBuf : new byte[src.Length];
        for (int i = 0; i < src.Length; i++) dst[i] = 255;
        Parallel.For(0, h, y =>
        {
            for (int x = 0; x < w; x++)
            {
                double dx = x - cx, dy = y - cy;
                double sx0 = dx * cos + dy * sin + cx, sy0 = -dx * sin + dy * cos + cy;
                int x0i = (int)Math.Floor(sx0), y0i = (int)Math.Floor(sy0);
                if (x0i < 0 || y0i < 0 || x0i + 1 >= w || y0i + 1 >= h) continue;
                double fx = sx0 - x0i, fy = sy0 - y0i;
                int di = (y * w + x) * ch;
                for (int c = 0; c < ch; c++)
                {
                    int i00 = (y0i * w + x0i) * ch + c, i10 = i00 + ch, i01 = i00 + w * ch, i11 = i01 + ch;
                    double v = src[i00] * (1 - fx) * (1 - fy) + src[i10] * fx * (1 - fy) + src[i01] * (1 - fx) * fy + src[i11] * fx * fy;
                    dst[di + c] = (byte)Math.Clamp((int)Math.Round(v), 0, 255);
                }
            }
        });
        return dst;
    }

    // Split boxes that span large internal vertical whitespace gutters (merged columns).
    // Inter-word gaps are small relative to line height; column gutters are large.
    private static List<(float x, float y, float w, float h, float score)> SplitAtGutters(
        List<(float x, float y, float w, float h, float score)> rects, byte[] src, int srcW, int srcH, int ch = 3)
    {
        var result = new List<(float x, float y, float w, float h, float score)>();
        foreach (var r in rects)
        {
            var parts = new List<(float x, float w)>();
            float rx = r.x, rw = r.w;
            for (int iter = 0; iter < 3; iter++)
            {
                int x0 = Math.Max(0, (int)rx), x1 = Math.Min(srcW - 1, (int)Math.Ceiling(rx + rw));
                int y0 = Math.Max(0, (int)r.y), y1 = Math.Min(srcH - 1, (int)Math.Ceiling(r.y + r.h));
                if (x1 - x0 < 10 || y1 - y0 < 4) break;
                int wscan = x1 - x0;
                var colInk = new bool[wscan + 1];
                int ystride = Math.Max(1, (y1 - y0) / 6);
                for (int yy = y0; yy < y1; yy += ystride)
                for (int xx = x0; xx < x1; xx++)
                {
                    int si = (yy * srcW + xx) * ch;
                    int gray = ch == 1 ? src[si] : (src[si] + src[si + 1] + src[si + 2]) / 3;
                    if (gray < 150) colInk[xx - x0] = true;
                }
                float minGap = Math.Max(r.h * 1.2f, 22f);
                int bestStart = -1, bestLen = 0, curStart = -1, curLen = 0;
                for (int i = 0; i < wscan; i++)
                {
                    if (!colInk[i]) { if (curStart < 0) curStart = i; curLen++; if (curLen > bestLen) { bestLen = curLen; bestStart = curStart; } }
                    else { curStart = -1; curLen = 0; }
                }
                if (bestLen >= minGap && bestStart > 4 && bestStart + bestLen < wscan - 4)
                {
                    parts.Add((rx, bestStart));
                    rx = rx + bestStart + bestLen;
                    rw = rw - bestStart - bestLen;
                    if (rw < 8) break;
                }
                else break;
            }
            if (parts.Count == 0) { result.Add(r); continue; }
            foreach (var p in parts)
                result.Add((p.x, r.y, p.w, r.h, r.score));
            result.Add((rx, r.y, rw, r.h, r.score));
        }
        return result;
    }

    private static byte[] CropBgr(byte[] src, int srcW, int srcH, int x, int y, int w, int h, byte[]? dst = null)
    {
        x = Math.Clamp(x, 0, srcW - 1); y = Math.Clamp(y, 0, srcH - 1);
        w = Math.Min(w, srcW - x); h = Math.Min(h, srcH - y);
        var crop = dst != null && dst.Length >= w * h * 3 ? dst : new byte[w * h * 3];
        for (int yy = 0; yy < h; yy++)
            Array.Copy(src, ((y + yy) * srcW + x) * 3, crop, yy * w * 3, w * 3);
        return crop;
    }

    private static byte[] ResizeBilinear(byte[] src, int sw, int sh, int dw, int dh, byte[]? dstBuf = null, int ch = 3)
    {
        var dst = dstBuf != null && dstBuf.Length >= dw * dh * ch ? dstBuf : new byte[dw * dh * ch];
        double xr = (double)sw / dw, yr = (double)sh / dh;
        for (int y = 0; y < dh; y++)
        {
            double fy = (y + 0.5) * yr - 0.5;
            int y0 = (int)Math.Floor(fy); double wy = fy - y0;
            int y1 = Math.Clamp(y0 + 1, 0, sh - 1); y0 = Math.Clamp(y0, 0, sh - 1);
            for (int x = 0; x < dw; x++)
            {
                double fx = (x + 0.5) * xr - 0.5;
                int x0 = (int)Math.Floor(fx); double wx = fx - x0;
                int x1 = Math.Clamp(x0 + 1, 0, sw - 1); x0 = Math.Clamp(x0, 0, sw - 1);
                int di = (y * dw + x) * ch;
                for (int c = 0; c < ch; c++)
                {
                    double v00 = src[(y0 * sw + x0) * ch + c], v01 = src[(y0 * sw + x1) * ch + c];
                    double v10 = src[(y1 * sw + x0) * ch + c], v11 = src[(y1 * sw + x1) * ch + c];
                    double v = v00 * (1 - wx) * (1 - wy) + v01 * wx * (1 - wy) + v10 * (1 - wx) * wy + v11 * wx * wy;
                    dst[di + c] = (byte)Math.Clamp((int)Math.Round(v), 0, 255);
                }
            }
        }
        return dst;
    }

    public void Dispose()
    {
        _det.Dispose();
        _rec.Dispose();
    }
}
