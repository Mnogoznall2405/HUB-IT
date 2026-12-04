using System.Diagnostics;
using Microsoft.ML.OnnxRuntime;
using Microsoft.ML.OnnxRuntime.Tensors;

// MemoryShapeProbe — controlled-shape memory attribution experiment (P1).
// Warms inference sessions with a controlled sequence of unique input shapes and
// measures private-bytes after each NEW shape, after re-running seen shapes,
// and after session Dispose. Variants via env:
//   PROBE_PATTERN=0|1   EnableMemoryPattern (default 1 = production)
//   PROBE_ARENA=0|1     EnableCpuMemArena (default 0 = production)
//   PROBE_SHAPES=N      unique shapes to warm (default 24)
//   PROBE_MODE=det|rec|both
// Usage: MemoryShapeProbe <modelsDir>

var modelsDir = args.Length > 0 ? args[0] : "C:/Project/ocr-research-artifacts/kit-multi-models";
bool memPattern = Environment.GetEnvironmentVariable("PROBE_PATTERN") != "0";
bool arena = Environment.GetEnvironmentVariable("PROBE_ARENA") == "1";
int shapeCount = int.TryParse(Environment.GetEnvironmentVariable("PROBE_SHAPES"), out var sn) ? sn : 24;
string mode = Environment.GetEnvironmentVariable("PROBE_MODE") ?? "both";

long Priv() => Process.GetCurrentProcess().PrivateMemorySize64;

SessionOptions MakeOpts(int threads)
{
    var o = new SessionOptions
    {
        IntraOpNumThreads = threads,
        GraphOptimizationLevel = GraphOptimizationLevel.ORT_ENABLE_ALL,
        EnableMemoryPattern = memPattern
    };
    if (!arena) o.EnableCpuMemArena = false;
    return o;
}

void Probe(string label, string modelFile, bool isDet)
{
    using var session = new InferenceSession(Path.Combine(modelsDir, modelFile), MakeOpts(isDet ? 2 : 1));
    var inputMeta = session.InputMetadata.Keys.First();
    GC.Collect(2, GCCollectionMode.Aggressive, true, true);
    GC.WaitForPendingFinalizers();
    long baseline = Priv();
    Console.WriteLine($"[{label}] baseline after session create: {baseline / 1048576}MB priv");

    // unique shapes: det — square-ish canvases multiples of 32 with varying aspect;
    // rec — fixed height 48, widths stepping 64/128 mixed like real line widths
    var shapes = new List<(int h, int w)>();
    var rnd = new Random(42);
    for (int i = 0; i < shapeCount; i++)
    {
        if (isDet)
        {
            int h = 32 * (12 + rnd.Next(20));  // 384..992
            int w = 32 * (12 + rnd.Next(20));
            shapes.Add((h, w));
        }
        else
        {
            int w = 64 * (2 + rnd.Next(30));   // 128..1984 in 64-steps
            shapes.Add((48, w));
        }
    }

    long prev = baseline;
    foreach (var (h, w) in shapes)
    {
        var tensor = new DenseTensor<float>(new[] { 1, 3, h, w });
        var inputs = new[] { NamedOnnxValue.CreateFromTensor(inputMeta, tensor) };
        using var results = session.Run(inputs);
        long now = Priv();
        Console.WriteLine($"[{label}] new shape {h}x{w}: priv {now / 1048576}MB (+{(now - prev) / 1048576}MB)");
        prev = now;
    }
    long afterAll = Priv();

    // re-run first shapes again — should be flat if retention is per-shape cache
    for (int i = 0; i < 4; i++)
    {
        var (h, w) = shapes[i];
        var tensor = new DenseTensor<float>(new[] { 1, 3, h, w });
        var inputs = new[] { NamedOnnxValue.CreateFromTensor(inputMeta, tensor) };
        using var results = session.Run(inputs);
    }
    long afterRerun = Priv();
    Console.WriteLine($"[{label}] after re-running seen shapes: {afterRerun / 1048576}MB (delta {(afterRerun - afterAll) / 1048576}MB — expect ~0 if per-shape cache)");
    Console.WriteLine($"[{label}] TOTAL shape-warming cost: {(afterAll - baseline) / 1048576}MB for {shapeCount} unique shapes (~{(afterAll - baseline) / 1048576 / shapeCount}MB/shape)");
}

long startPriv = Priv();
Console.WriteLine($"probe start: {startPriv / 1048576}MB priv, pattern={memPattern} arena={arena} shapes={shapeCount} mode={mode}");

if (mode is "det" or "both")
    Probe("det", "PP-OCRv5_mobile_det.onnx", true);
if (mode is "rec" or "both")
    Probe("rec", "PP-OCRv6_tiny_rec_cyrillic.onnx", false);

// dispose-and-collect: how much memory actually returns?
GC.Collect(2, GCCollectionMode.Aggressive, true, true);
GC.WaitForPendingFinalizers();
Console.WriteLine($"final after GC (sessions still in scope but unreferenced): {Priv() / 1048576}MB");
