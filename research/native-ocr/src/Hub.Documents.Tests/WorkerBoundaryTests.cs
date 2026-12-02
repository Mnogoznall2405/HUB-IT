using System.Diagnostics;
using System.Text;
using Xunit;

namespace Hub.Documents.Tests;

/// <summary>
/// Worker-process boundary tests. ProcessStartInfo.ArgumentList passes Unicode argv directly,
/// so these tests do not depend on PowerShell console encoding or shell quoting.
/// </summary>
public class WorkerBoundaryTests : IDisposable
{
    private readonly string _dir;

    public WorkerBoundaryTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "тест документы ünïcode-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
    }

    public void Dispose()
    {
        try { Directory.Delete(_dir, true); } catch { }
    }

    private static string WorkerExe()
    {
        var path = Path.Combine(AppContext.BaseDirectory, "Hub.Documents.Worker.exe");
        Assert.True(File.Exists(path), $"worker executable not copied to test output: {path}");
        return path;
    }

    private static (int exit, string stdout, string stderr) RunWorker(params string[] args)
    {
        var psi = new ProcessStartInfo
        {
            FileName = WorkerExe(),
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
        };
        foreach (var arg in args) psi.ArgumentList.Add(arg);
        using var process = Process.Start(psi)!;
        var stdoutTask = process.StandardOutput.ReadToEndAsync();
        var stderrTask = process.StandardError.ReadToEndAsync();
        if (!process.WaitForExit(20_000))
        {
            try { process.Kill(entireProcessTree: true); } catch { }
            throw new TimeoutException("worker did not finish within 20s");
        }
        return (process.ExitCode, stdoutTask.GetAwaiter().GetResult(), stderrTask.GetAwaiter().GetResult());
    }

    private static byte[] GenerateTextPdf()
    {
        using var doc = new PdfSharpCore.Pdf.PdfDocument();
        var page = doc.AddPage();
        using var g = PdfSharpCore.Drawing.XGraphics.FromPdfPage(page);
        var font = new PdfSharpCore.Drawing.XFont("Arial", 11);
        g.DrawString("Electronic text layer in a Unicode path fixture with enough valid characters for the text pipeline decision.", font, PdfSharpCore.Drawing.XBrushes.Black, 60, 60);
        g.DrawString("Additional Latin paragraph pushes the alphanumeric count beyond the worker usability threshold without OCR.", font, PdfSharpCore.Drawing.XBrushes.Black, 60, 82);
        using var ms = new MemoryStream();
        doc.Save(ms);
        return ms.ToArray();
    }

    [Fact]
    public void UnicodePdfInputAndOutputPaths_WorkerWritesJsonl()
    {
        var models = Path.Combine(_dir, "модели пустые");
        Directory.CreateDirectory(models);
        var input = Path.Combine(_dir, "входной документ ünïcode.pdf");
        var output = Path.Combine(_dir, "выходной результат ünïcode.jsonl");
        File.WriteAllBytes(input, GenerateTextPdf());

        var (exit, stdout, stderr) = RunWorker(
            "--pdf", input,
            "--models", models,
            "--out", output,
            "--dpi", "200");

        Assert.True(exit == 0, $"exit={exit}\nstdout={stdout}\nstderr={stderr}");
        Assert.True(File.Exists(output), "unicode output jsonl was not created");
        var jsonl = File.ReadAllText(output, Encoding.UTF8);
        Assert.Contains("text-layer", jsonl);
        Assert.Contains("Unicode path fixture", jsonl);
    }

    [Fact]
    public void LiteOnnxWithoutManifest_FailsClosedBeforeAnyModelLoad()
    {
        var models = Path.Combine(_dir, "models");
        Directory.CreateDirectory(models);
        var input = Path.Combine(_dir, "image.png");
        var output = Path.Combine(_dir, "out.jsonl");
        File.WriteAllBytes(input, new byte[] { 1, 2, 3 });

        var (exit, _, stderr) = RunWorker(
            "--image", input,
            "--models", models,
            "--out", output);

        Assert.Equal(3, exit);
        Assert.Contains("INTEGRITY:", stderr);
        Assert.Contains("requires --manifest", stderr);
    }
}
