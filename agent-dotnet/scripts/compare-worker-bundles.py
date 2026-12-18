"""Windows: check shipped PDF subprocesses on a synthetic corpus. No agent loop or network."""

import argparse
import base64
import hashlib
import io
import json
import statistics
import subprocess
import tempfile
import time
from pathlib import Path

import pymupdf as pdf
import win32process
from PIL import Image


def corpus(root):
    cases = {}
    for kind, count in (("text", 12), ("long", 80), ("image", 4), ("drawing", 5)):
        path = root / (kind + ".pdf")
        with pdf.open() as doc:
            for i in range(count):
                page = doc.new_page(width=1600 if kind == "drawing" else 595, height=842)
                if kind == "image":
                    image = Image.new("RGB", (1200, 1600), (41 * i, 120, 180))
                    with io.BytesIO() as buf:
                        image.save(buf, "PNG")
                        page.insert_image(page.rect, stream=buf.getvalue())
                else:
                    page.insert_text((72, 72), f"BenchmarkPage{i + 1:02}")
                    if kind == "drawing":
                        shape = page.new_shape()
                        for n in range(2000):
                            shape.draw_line((n % 1590, 84 + n % 700), (n * 7 % 1590, 84 + n * 3 % 700))
                        shape.finish(width=0.4, color=(0.3, 0.5, 0.9))
                        shape.commit()
            doc.save(path, deflate=True)
        with pdf.open(path) as doc:
            cases[path] = (hashlib.sha256(path.read_bytes()).hexdigest(),
                           " ".join(p.get_text() for p in list(doc)[:10]).split(),
                           [p.get_pixmap(matrix=pdf.Matrix(0.25, 0.25)).digest for p in list(doc)[:3]])
    path = root / "broken.pdf"
    path.write_bytes(b"not a PDF")
    cases[path] = (hashlib.sha256(path.read_bytes()).hexdigest(), [], [])
    return cases


def measure(command, path, reference):
    start = time.perf_counter()
    with subprocess.Popen([*command, str(path)], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          cwd=path.parent) as proc:
        try:
            stdout, _ = proc.communicate(timeout=20)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.communicate()
            raise
        elapsed = (time.perf_counter() - start) * 1000
        if proc.returncode:
            raise RuntimeError(f"worker exited {proc.returncode}")
        peak = win32process.GetProcessMemoryInfo(int(proc._handle))["PeakWorkingSetSize"]
        cpu = win32process.GetProcessTimes(int(proc._handle))
    result = {k.lower().replace("_", ""): v for k, v in json.loads(stdout).items()}
    digest, words, rasters = reference
    if (result["filehash"] != digest or result["text"].split() != words
            or result["pages"] != len(rasters) or bool(result["reason"]) == bool(rasters)):
        raise ValueError(f"{path.name}: incorrect result ({result['reason']!r})")
    rendered = []
    if rasters:
        with pdf.open(stream=base64.b64decode(result["sliceb64"], validate=True), filetype="pdf") as doc:
            rendered = [p.get_pixmap(matrix=pdf.Matrix(0.25, 0.25)).digest for p in doc]
            if len(rendered) != len(rasters) or " ".join(p.get_text() for p in doc).split() != words[:3]:
                raise ValueError(f"{path.name}: invalid slice contents")
    elif result["sliceb64"]:
        raise ValueError(f"{path.name}: unexpected slice")
    return ((round(elapsed, 2), round(peak / 2**20, 2), round((cpu["UserTime"] + cpu["KernelTime"]) / 10000, 2)),
            rendered)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("python_worker", type=Path)
    parser.add_argument("compressed", type=Path)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    commands = {name: [str(exe.resolve(strict=True))] + ([] if name == "python" else ["--pdf-worker"])
                for name, exe in (("python", args.python_worker), ("compressed", args.compressed),
                                  ("candidate", args.candidate))}
    runs = {k: [] for k in commands}
    with tempfile.TemporaryDirectory() as folder:
        cases = corpus(Path(folder))
        baseline_rasters = {}
        differing = set()
        for i in range(10):  # one warm-up; rotate the order evenly over nine measured passes
            order = list(commands)
            for name in order[i % 3:] + order[:i % 3]:
                run = {}
                for p, expected in cases.items():
                    run[p.stem], rendered = measure(commands[name], p, expected)
                    if name == "python" and rendered != expected[2]:
                        raise ValueError(f"{p.name}: Python slice differs from reference")
                    if name == "compressed" and not i:
                        baseline_rasters[p] = rendered
                    if name != "python" and rendered != baseline_rasters[p]:
                        raise ValueError(f"{p.name}: C# rendering changed between runs or builds")
                    if rendered != expected[2]:
                        differing.add(p.stem)
                if i:
                    runs[name].append(run)
    with args.output.open("x", encoding="utf-8") as file:
        json.dump({"metrics": ["wall_ms", "peak_working_set_MiB", "cpu_ms"], "runs": runs,
                   "existing_csharp_raster_differences": sorted(differing),
                   "exe_bytes": {k: Path(v[0]).stat().st_size for k, v in commands.items()}}, file)
    for name, rows in runs.items():
        print(name, {case: tuple(round(statistics.median(row[case][m] for row in rows), 2)
                                 for m in range(3)) for case in rows[0]})
        print("median corpus wall ms:", statistics.median(sum(v[0] for v in row.values()) for row in rows))


if __name__ == "__main__":
    main()
