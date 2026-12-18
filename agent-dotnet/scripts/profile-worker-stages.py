"""Prepare instrumented *copies*, or measure them. Never modifies the shipped workers."""

import argparse
import hashlib
import json
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import pymupdf


AGENT = Path(__file__).resolve().parents[1]


def once(text, old, new):
    if text.count(old) != 1:
        raise ValueError(f"instrumentation site changed: {old}")
    return text.replace(old, new)


def prepare(folder):
    folder.mkdir(exist_ok=False)
    shutil.copy(AGENT / "Directory.Build.props", folder)
    for project in ("Hub.Agent", "Hub.Agent.Core"):
        shutil.copytree(AGENT / "src" / project, folder / "src" / project,
                        ignore=shutil.ignore_patterns("bin", "obj"))
    proj = folder / "src/Hub.Agent/Hub.Agent.csproj"
    proj.write_text(once(proj.read_text(), r"..\..\..\patterns_strict.yaml",
                         str(AGENT.parent / "patterns_strict.yaml")), encoding="utf-8")
    worker = folder / "src/Hub.Agent.Core/Scan/PdfWorker.cs"
    text = worker.read_text(encoding="utf-8")
    text = once(text, "    public const int MaxInputBytes", """    private static readonly List<long> Times = new();
    private static void Mark() => Times.Add(Stopwatch.GetTimestamp());
    public const int MaxInputBytes""")
    for anchor in ("        Result result;", "        var hash = HashFile(path);", "        var text = string.Empty;",
                   "                    var slice = CreateSlice(path, pages);",
                   "                    if (slice.Length > 0 && slice.Length <= MaxSliceBytes)"):
        text = once(text, anchor, "        Mark();\n" + anchor)
    anchor = "        output.Write(JsonSerializer.Serialize(result));\n        return 0;"
    text = once(text, anchor, """        Mark();
        output.Write(JsonSerializer.Serialize(result));
        output.Flush();
        Mark();
        Console.Error.WriteLine(JsonSerializer.Serialize(Times.Skip(1).Select((t,i) =>
            1000.0 * (t - Times[i]) / Stopwatch.Frequency)));
        return 0;""")
    worker.write_text(text, encoding="utf-8")
    py = (AGENT.parent / "scan_agent/pdf_worker.py").read_text(encoding="utf-8")
    py = once(py, "import sys\n", "import sys\nimport time\nmarks = []\nmark = lambda: marks.append(time.perf_counter())\n")
    for anchor in ("        job = _limit_worker_memory()", "        file_hash = _pdf_hash(path)",
                   "    text_parts: list[str] = []", "                with fitz.open() as sliced:",
                   "                if len(data) <= MAX_PDF_SLICE_BYTES:", "        sys.stdout.buffer.write(json.dumps"):
        indent = anchor[:len(anchor) - len(anchor.lstrip())]
        py = once(py, anchor, indent + "mark()\n" + anchor)
    py = once(py, "        sys.stdout.buffer.flush()", """        sys.stdout.buffer.flush()
        mark()
        print(json.dumps([(b-a)*1000 for a,b in zip(marks,marks[1:])]), file=sys.stderr)""")
    (folder / "profile_worker.py").write_text(py, encoding="utf-8")
    shutil.copy(AGENT.parent / "agent_version.py", folder)


def measure(folder, exe, output):
    # Use the frozen agent's MuPDF (not the benchmark driver's PyMuPDF).
    lib = str(AGENT.parent / "build/agent-1.4.26/lib")
    bootstrap = ("import os,sys,runpy; p=sys.argv.pop(1); f=sys.argv.pop(1);"
                 "h=os.add_dll_directory(p+'/pymupdf');sys.path[:0]=[p,os.path.dirname(f)];"
                 "runpy.run_path(f,run_name='__main__')")
    commands = {"py-source": [sys.executable, "-c", bootstrap, lib, str(folder / "profile_worker.py")],
                "cs-bundle": [str(exe), "--pdf-worker"]}
    runs = {k: [] for k in commands}
    markers = [f"BenchmarkPage{i:02}" for i in range(1, 13)]
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "sample.pdf"
        with pymupdf.open() as doc:
            for marker in markers:
                doc.new_page().insert_text((72, 72), marker)
            doc.save(path)
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        for i in range(8):
            for name in list(commands)[::1 if i % 2 == 0 else -1]:
                start = time.perf_counter()
                p = subprocess.run([*commands[name], str(path)], cwd=tmp, capture_output=True,
                                   check=True, timeout=20)
                wall = 1000 * (time.perf_counter() - start)
                result = {k.lower().replace("_", ""): v for k, v in json.loads(p.stdout).items()}
                if (result["reason"] or result["filehash"] != digest or result["pages"] != 3
                        or result["text"].split() != markers[:10]):
                    raise ValueError(f"{name}: invalid result")
                stages = json.loads(p.stderr.splitlines()[-1])
                if len(stages) != 6:
                    raise ValueError(f"{name}: incomplete timing")
                if i:
                    runs[name].append([wall - sum(stages), *stages, wall])
    with output.open("x", encoding="utf-8") as file:
        json.dump(runs, file)
    print("outside markers / setup+imports / hash / text / slice / base64+close / JSON+pipe / total (ms)")
    for name, rows in runs.items():
        print(name, [round(statistics.median(col), 2) for col in zip(*rows)])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("--exe", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.exe and args.output:
        measure(args.folder.resolve(), args.exe.resolve(strict=True), args.output)
    elif not args.exe and not args.output:
        prepare(args.folder.resolve())
    else:
        parser.error("--exe and --output must be supplied together")
