namespace Hub.Documents.Ocr;

/// <summary>
/// Adaptive page preprocessing for degraded scans. Oracle experiment (preproc-oracle2.json,
/// 25 stratified real pages x {none,clahe,otsu,sauvola} end-to-end through the unchanged
/// engine) measured: binarization rescues degraded pages (sauvola mean CER 0.861 -> 0.689
/// on the worst octile) but DAMAGES clean dense text (0040: 0.032 -> 0.055 sauvola, 0.073 otsu).
/// Therefore every transform here is applied ONLY when the degradation features say so —
/// clean pages must pass through bit-untouched. All operations are pure byte-array
/// functions over the pipeline's BGR24 layout; no external imaging dependencies.
/// </summary>
public static class ImagePreprocessing
{
    // quarter-turn rotation of tightly-packed BGR-triplet pixels — pure memory
    // permutation replacing GDI clone+RotateFlip in the byte[] pipeline (P1).
    // semantics match GDI exactly: Rotate90FlipNone is clockwise —
    // dst(x', y') = src(x, y) with x' = h-1-y, y' = x in the (h,w) output.
    public static void RotateBgr90(byte[] src, int w, int h, byte[] dst)
    {
        int outW = h;
        for (int y = 0; y < h; y++)
        for (int x = 0; x < w; x++)
        {
            int si = (y * w + x) * 3;
            int di = (x * outW + (h - 1 - y)) * 3;
            dst[di] = src[si]; dst[di + 1] = src[si + 1]; dst[di + 2] = src[si + 2];
        }
    }

    public static void RotateBgr180(byte[] src, int w, int h, byte[] dst)
    {
        for (int y = 0; y < h; y++)
        for (int x = 0; x < w; x++)
        {
            int si = (y * w + x) * 3;
            int di = ((h - 1 - y) * w + (w - 1 - x)) * 3;
            dst[di] = src[si]; dst[di + 1] = src[si + 1]; dst[di + 2] = src[si + 2];
        }
    }

    public static void RotateBgr270(byte[] src, int w, int h, byte[] dst)
    {
        int outW = h;
        for (int y = 0; y < h; y++)
        for (int x = 0; x < w; x++)
        {
            int si = (y * w + x) * 3;
            int di = ((w - 1 - x) * outW + y) * 3;
            dst[di] = src[si]; dst[di + 1] = src[si + 1]; dst[di + 2] = src[si + 2];
        }
    }


    /// <summary>image quality features used for adaptive selection; all computed on a
    /// strided sample so cost is negligible even for 12 MP pages</summary>
    public struct QualityFeatures
    {
        public required double ContrastStd;        // global stddev of gray values 0..255
        public required double IlluminationUnevenness; // stddev of coarse block means / global mean
        public required double NoiseRatio;         // fraction of pixels differing strongly from 3x3 local mean
        public required double InkCoverage;        // fraction of dark pixels (<128)
        public required double MeanBrightness;
    }

    public static QualityFeatures MeasureFeatures(byte[] bgr, int w, int h)
    {
        // strided sampling: every 4th pixel in both dims — 1/16 of pixels, stable statistics
        int step = 4;
        int gw = (w + step - 1) / step;
        int gh = (h + step - 1) / step;
        if (gw < 4 || gh < 4)
            return new QualityFeatures { ContrastStd = 60, IlluminationUnevenness = 0, NoiseRatio = 0, InkCoverage = 0.02, MeanBrightness = 200 };

        var gray = new double[gw * gh];
        double sum = 0, sum2 = 0;
        int dark = 0;
        for (int gy = 0; gy < gh; gy++)
        for (int gx = 0; gx < gw; gx++)
        {
            int si = ((gy * step) * w + gx * step) * 3;
            // BGR order; integer luma approximation
            double lum = (bgr[si] * 114 + bgr[si + 1] * 587 + bgr[si + 2] * 299) / 1000.0;
            gray[gy * gw + gx] = lum;
            sum += lum;
            sum2 += lum * lum;
            if (lum < 128) dark++;
        }
        int n = gw * gh;
        double mean = sum / n;
        double variance = Math.Max(0, sum2 / n - mean * mean);
        double std = Math.Sqrt(variance);

        // illumination unevenness: 4x4 block means variance, normalized by mean brightness
        int bw2 = Math.Max(1, gw / 4), bh2 = Math.Max(1, gh / 4);
        var blockMeans = new List<double>();
        for (int by = 0; by + bh2 <= gh; by += bh2)
        for (int bx = 0; bx + bw2 <= gw; bx += bw2)
        {
            double bs = 0; int bn = 0;
            for (int y = by; y < by + bh2; y++)
            for (int x = bx; x < bx + bw2; x++)
            {
                bs += gray[y * gw + x];
                bn++;
            }
            if (bn > 0) blockMeans.Add(bs / bn);
        }
        double illumUneven = 0;
        if (blockMeans.Count > 1 && mean > 1)
        {
            double bm = blockMeans.Average();
            double bv = blockMeans.Sum(v => (v - bm) * (v - bm)) / blockMeans.Count;
            illumUneven = Math.Sqrt(bv) / mean;
        }

        // noise: fraction of sampled pixels diverging from their 3x3 neighborhood mean
        int noisy = 0, checkedPx = 0;
        for (int gy = 1; gy < gh - 1; gy++)
        for (int gx = 1; gx < gw - 1; gx++)
        {
            double acc = 0;
            for (int dy = -1; dy <= 1; dy++)
            for (int dx = -1; dx <= 1; dx++)
                acc += gray[(gy + dy) * gw + gx + dx];
            double localMean = acc / 9.0;
            checkedPx++;
            if (Math.Abs(gray[gy * gw + gx] - localMean) > 40) noisy++;
        }
        double noiseRatio = checkedPx > 0 ? (double)noisy / checkedPx : 0;

        return new QualityFeatures
        {
            ContrastStd = std,
            IlluminationUnevenness = illumUneven,
            NoiseRatio = noiseRatio,
            InkCoverage = (double)dark / n,
            MeanBrightness = mean,
        };
    }

    /// <summary>Otsu global binarization. Output is BGR with pure black/white pixels.</summary>
    public static byte[] BinarizeOtsu(byte[] bgr, int w, int h)
    {
        int n = w * h;
        var gray = new byte[n];
        for (int i = 0; i < n; i++)
        {
            int si = i * 3;
            gray[i] = (byte)((bgr[si] * 114 + bgr[si + 1] * 587 + bgr[si + 2] * 299) / 1000);
        }
        int threshold = OtsuThreshold(gray);
        var outBuf = new byte[bgr.Length];
        for (int i = 0; i < n; i++)
        {
            byte v = gray[i] > threshold ? (byte)255 : (byte)0;
            outBuf[i * 3] = v;
            outBuf[i * 3 + 1] = v;
            outBuf[i * 3 + 2] = v;
        }
        return outBuf;
    }

    public static int OtsuThreshold(byte[] gray)
    {
        var hist = new int[256];
        foreach (var v in gray) hist[v]++;
        int total = gray.Length;
        double sumAll = 0;
        for (int i = 0; i < 256; i++) sumAll += i * (double)hist[i];
        double sumB = 0;
        long wB = 0;
        double best = -1;
        int bestT = 127;
        for (int t = 0; t < 256; t++)
        {
            wB += hist[t];
            if (wB == 0) continue;
            long wF = total - wB;
            if (wF == 0) break;
            sumB += t * (double)hist[t];
            double mB = sumB / wB;
            double mF = (sumAll - sumB) / wF;
            double between = wB * (double)wF * (mB - mF) * (mB - mF);
            if (between > best) { best = between; bestT = t; }
        }
        return bestT;
    }

    /// <summary>Sauvola local adaptive binarization, sliding-window implementation:
    /// O(n) time, O(w) memory — two column-accumulator rows instead of full integral
    /// images (a 8.75 MP page would otherwise allocate ~140 MB of double integrals,
    /// unacceptable inside the memory-constrained worker). Window 25, k 0.2, R 128 —
    /// oracle-validated parameters. Edge windows shrink to in-bounds pixels; the outer
    /// 12px ring statistics differ marginally from replicate-padded references, which
    /// is irrelevant at document scales.</summary>
    public static byte[] BinarizeSauvola(byte[] bgr, int w, int h, int win = 25, double k = 0.2, double r = 128.0)
        => BinarizeSauvolaCore(bgr, w, h, 3, win, k, r);

    // single-channel variant (P2): detection consumes only grayscale-equivalent
    // binarized input — triplicating every byte costs 2n of simultaneous memory
    // (17MB at 8.7Mpx) for zero information. Bit-identical values, 1/3 the bytes.
    public static byte[] BinarizeSauvola1ch(byte[] bgr, int w, int h, int win = 25, double k = 0.2, double r = 128.0)
        => BinarizeSauvolaCore(bgr, w, h, 1, win, k, r);

    private static byte[] BinarizeSauvolaCore(byte[] bgr, int w, int h, int outCh, int win, double k, double r)
    {
        int n = w * h;
        // float[n] halves the dominant transient allocation (70MB -> 35MB at 2500x3500).
        // Precision: luma in [0,255] — float relative error ~1e-5, far below binarization
        // decision margins; window accumulation stays double in colSum/colSum2.
        // pooled: 35MB-class transient — across a 100-page document this removes 3.5GB
        // of LOH allocation+zeroing churn. The init loop fully overwrites [0,n), so the
        // rent is never read stale; returned in finally. Reuse is confined to this worker
        // process (one document invocation) — no cross-document confidentiality surface.
        // ring-buffer grayscale (P2): rows are consumed in strict sliding order —
        // each row's luma is computed once, when the row first enters the window,
        // into ring slot row%(win+1); the slot is only overwritten after the row has
        // left the window for good. Arithmetic is bit-identical to the full-plane
        // version (same integer math, same float division, same accumulation order) —
        // only the storage footprint changes: (win+1)*w floats instead of w*h.
        // At 2500x3500 that is 250KB instead of 35MB of live memory at peak.
        int hw = win / 2;
        int ringRows = win + 1;
        var grayPooled = System.Buffers.ArrayPool<float>.Shared.Rent(ringRows * w);
        var gray = grayPooled;
        var lumaComputed = new int[h]; // rows whose luma is present in the ring (0/1 flags would suffice but int[] is pool-free small)
        try
        {
        void ComputeLumaRow(int ry)
        {
            int ringBase = (ry % ringRows) * w;
            int rowBase = ry * w * 3;
            for (int x = 0; x < w; x++)
            {
                int si = rowBase + x * 3;
                gray[ringBase + x] = (bgr[si] * 114 + bgr[si + 1] * 587 + bgr[si + 2] * 299) / 1000.0f;
            }
            lumaComputed[ry] = 1;
        }
        var colSum = new double[w];
        var colSum2 = new double[w];
        var outBuf = new byte[n * outCh];

        // prime column accumulators with rows 0..hw (clamped)
        void AddRow(int ry, double sign)
        {
            if (lumaComputed[ry] == 0) ComputeLumaRow(ry);
            int rowBase = (ry % ringRows) * w;
            for (int x = 0; x < w; x++)
            {
                double v = gray[rowBase + x];
                colSum[x] += sign * v;
                colSum2[x] += sign * v * v;
            }
        }
        for (int ry = 0; ry <= Math.Min(hw, h - 1); ry++) AddRow(ry, 1.0);
        int rowsInWindow = Math.Min(hw, h - 1) + 1;

        for (int y = 0; y < h; y++)
        {
            // horizontal sliding window over the column sums
            double winSum = 0, winSum2 = 0;
            int colsInWindow = 0;
            for (int x = 0; x <= Math.Min(hw, w - 1); x++)
            {
                winSum += colSum[x];
                winSum2 += colSum2[x];
                colsInWindow++;
            }
            for (int x = 0; x < w; x++)
            {
                double count = rowsInWindow * (double)colsInWindow;
                double mean = winSum / count;
                double var = winSum2 / count - mean * mean;
                double std = Math.Sqrt(Math.Max(0, var));
                double thr = mean * (1 + k * (std / r - 1));
                byte v = gray[(y % ringRows) * w + x] > thr ? (byte)255 : (byte)0;
                int di = (y * w + x) * outCh;
                outBuf[di] = v;
                if (outCh == 3)
                {
                    outBuf[di + 1] = v;
                    outBuf[di + 2] = v;
                }
                // slide right
                int xOut = x - hw;
                int xIn = x + hw + 1;
                if (xIn < w)
                {
                    winSum += colSum[xIn];
                    winSum2 += colSum2[xIn];
                    if (xOut >= 0)
                    {
                        winSum -= colSum[xOut];
                        winSum2 -= colSum2[xOut];
                    }
                    else colsInWindow++;
                }
                else if (xOut >= 0)
                {
                    winSum -= colSum[xOut];
                    winSum2 -= colSum2[xOut];
                    colsInWindow--;
                }
            }
            // slide down: drop row y-hw, add row y+hw+1
            int yOut = y - hw;
            int yIn = y + hw + 1;
            if (yIn < h)
            {
                AddRow(yIn, 1.0);
                if (yOut >= 0)
                {
                    AddRow(yOut, -1.0);
                }
                else rowsInWindow++;
            }
            else if (yOut >= 0)
            {
                AddRow(yOut, -1.0);
                rowsInWindow--;
            }
        }
        return outBuf;
        }
        finally
        {
            System.Buffers.ArrayPool<float>.Shared.Return(grayPooled, clearArray: true);
        }
    }

    /// <summary>CLAHE-lite on the luma channel: clip-limited histogram equalization over
    /// 8x8 tiles with bilinear interpolation. Operates on luma only; chroma (irrelevant
    /// for recognition anyway) is zeroed to gray.</summary>
    public static byte[] ApplyClahe(byte[] bgr, int w, int h, double clipLimit = 3.0, int tiles = 8)
    {
        int n = w * h;
        var luma = new byte[n];
        for (int i = 0; i < n; i++)
        {
            int si = i * 3;
            luma[i] = (byte)((bgr[si] * 114 + bgr[si + 1] * 587 + bgr[si + 2] * 299) / 1000);
        }
        int tw = Math.Max(1, w / tiles), th = Math.Max(1, h / tiles);
        // per-tile clipped histograms -> mapping tables
        int tilesX = (w + tw - 1) / tw, tilesY = (h + th - 1) / th;
        var maps = new byte[tilesX * tilesY][];
        for (int ty = 0; ty < tilesY; ty++)
        for (int tx = 0; tx < tilesX; tx++)
        {
            int x0 = tx * tw, y0 = ty * th;
            int x1 = Math.Min(w, x0 + tw), y1 = Math.Min(h, y0 + th);
            var hist = new int[256];
            int cnt = 0;
            for (int y = y0; y < y1; y++)
            for (int x = x0; x < x1; x++)
            {
                hist[luma[y * w + x]]++;
                cnt++;
            }
            if (cnt == 0) { maps[ty * tilesX + tx] = IdentityMap(); continue; }
            int clip = Math.Max(1, (int)(clipLimit * cnt / 256));
            int excess = 0;
            for (int i = 0; i < 256; i++)
            if (hist[i] > clip) { excess += hist[i] - clip; hist[i] = clip; }
            int perBin = excess / 256;
            for (int i = 0; i < 256; i++) hist[i] += perBin;
            // cdf -> mapping
            var map = new byte[256];
            int acc = 0;
            for (int i = 0; i < 256; i++)
            {
                acc += hist[i];
                map[i] = (byte)Math.Min(255, acc * 255 / Math.Max(1, cnt));
            }
            maps[ty * tilesX + tx] = map;
        }
        // bilinear interpolation of tile mappings
        var outBuf = new byte[bgr.Length];
        for (int y = 0; y < h; y++)
        for (int x = 0; x < w; x++)
        {
            double fx = (double)x / tw - 0.5;
            double fy = (double)y / th - 0.5;
            int tx0 = Math.Clamp((int)Math.Floor(fx), 0, tilesX - 1);
            int ty0 = Math.Clamp((int)Math.Floor(fy), 0, tilesY - 1);
            int tx1 = Math.Min(tx0 + 1, tilesX - 1);
            int ty1 = Math.Min(ty0 + 1, tilesY - 1);
            double ax = Math.Clamp(fx - tx0, 0, 1);
            double ay = Math.Clamp(fy - ty0, 0, 1);
            int lv = luma[y * w + x];
            double v00 = maps[ty0 * tilesX + tx0][lv];
            double v10 = maps[ty0 * tilesX + tx1][lv];
            double v01 = maps[ty1 * tilesX + tx0][lv];
            double v11 = maps[ty1 * tilesX + tx1][lv];
            double v = (v00 * (1 - ax) + v10 * ax) * (1 - ay) + (v01 * (1 - ax) + v11 * ax) * ay;
            byte ov = (byte)Math.Clamp((int)Math.Round(v), 0, 255);
            int di = (y * w + x) * 3;
            outBuf[di] = ov;
            outBuf[di + 1] = ov;
            outBuf[di + 2] = ov;
        }
        return outBuf;
    }

    private static byte[] IdentityMap()
    {
        var m = new byte[256];
        for (int i = 0; i < 256; i++) m[i] = (byte)i;
        return m;
    }

    // Cheap pre-detection density estimation (P1 density predictor). Runs on a strided
    // grid (~1/36 pixels) BEFORE any ONNX detection — cost is a single pass over a small
    // array. Outputs line-band structure from horizontal projection profiles plus an
    // ink-ratio, enabling offline evaluation of resolution-routing strategies without
    // paying detection cost for the measurement itself.
    public struct DensityFeatures
    {
        public int BandCount;          // text-line-like bands in horizontal projection
        public double MedianBandHeight; // median band thickness in grid rows (line pitch proxy)
        public double InkRatio;         // fraction of dark pixels on the grid
        public int GridW, GridH;        // grid dimensions for normalization
        public double BandsPerKpx;      // bands normalized per 1000px of page height
    }

    public static DensityFeatures EstimateDensity(byte[] bgr, int w, int h)
    {
        var f = new DensityFeatures();
        int step = 6;
        int gw = (w + step - 1) / step;
        int gh = (h + step - 1) / step;
        f.GridW = gw; f.GridH = gh;
        if (gw < 8 || gh < 8) return f;
        var lum = new byte[gw * gh];
        double sum = 0, sum2 = 0;
        for (int gy = 0; gy < gh; gy++)
        for (int gx = 0; gx < gw; gx++)
        {
            int si = ((gy * step) * w + gx * step) * 3;
            byte l = (byte)((bgr[si] * 114 + bgr[si + 1] * 587 + bgr[si + 2] * 299) / 1000);
            lum[gy * gw + gx] = l;
            sum += l; sum2 += l * l;
        }
        int n = gw * gh;
        double mean = sum / n;
        double std = Math.Sqrt(Math.Max(1, sum2 / n - mean * mean));
        // ink threshold: significantly darker than the local mean — robust to illumination
        double thr = mean - Math.Max(20, std * 0.7);
        // horizontal projection: ink pixels per row
        var rows = new int[gh];
        int ink = 0;
        for (int gy = 0; gy < gh; gy++)
        for (int gx = 0; gx < gw; gx++)
            if (lum[gy * gw + gx] < thr) { rows[gy]++; ink++; }
        f.InkRatio = (double)ink / n;
        // a row belongs to a text band if it carries meaningful ink (>= 0.5% of row width)
        int rowThr = Math.Max(1, gw / 200);
        // band detection with small gap tolerance (1 empty grid row inside a line)
        var heights = new List<int>();
        int cur = 0, gap = 0;
        for (int gy = 0; gy < gh; gy++)
        {
            if (rows[gy] >= rowThr) { cur++; gap = 0; }
            else
            {
                gap++;
                if (gap > 1)
                {
                    if (cur >= 1) heights.Add(cur);
                    cur = 0; gap = 0;
                }
            }
        }
        if (cur >= 1) heights.Add(cur);
        // merge micro-bands: a true text line at grid step 6 is usually 2-6 rows thick;
        // isolated single-row bands are often noise unless dense tables — keep all and
        // let offline analysis decide; record count and median height
        f.BandCount = heights.Count;
        if (heights.Count > 0)
        {
            heights.Sort();
            f.MedianBandHeight = heights.Count % 2 == 1
                ? heights[heights.Count / 2]
                : (heights[heights.Count / 2 - 1] + heights[heights.Count / 2]) / 2.0;
        }
        f.BandsPerKpx = h > 0 ? f.BandCount * 1000.0 / h : 0;
        return f;
    }
}
