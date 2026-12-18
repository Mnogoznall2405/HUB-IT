"""Compare shipped worker processes on a synthetic document; never start an agent loop."""

import argparse
import base64
import hashlib
import json
import statistics
import subprocess
import tempfile
import time
from pathlib import Path

import fitz


def compare(python_worker, csharp_agent):
    commands = {
        "python": [str(python_worker.resolve())],
        "csharp": [str(csharp_agent.resolve()), "--pdf-worker"],
    }
    samples = {name: [] for name in commands}
    markers = [f"BenchmarkPage{i:02}" for i in range(1, 13)]
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "sample.pdf"
        with fitz.open() as doc:
            for marker in markers:
                doc.new_page().insert_text((72, 72), marker)
            doc.save(path)
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        for run in range(8):
            for name in list(commands)[::1 if run % 2 == 0 else -1]:
                start = time.perf_counter()
                process = subprocess.run(
                    [*commands[name], str(path)], capture_output=True, cwd=directory,
                    check=True, timeout=20,
                )
                elapsed = (time.perf_counter() - start) * 1000
                result = {k.lower().replace("_", ""): v for k, v in json.loads(process.stdout).items()}
                if (result["reason"] or result["filehash"] != digest or result["pages"] != 3
                        or result["text"].split() != markers[:10]):
                    raise ValueError(f"{name}: invalid extraction, reason={result['reason']!r}")
                with fitz.open(stream=base64.b64decode(result["sliceb64"], validate=True),
                               filetype="pdf") as sliced:
                    if [p.get_text().strip() for p in sliced] != markers[:3]:
                        raise ValueError(f"{name}: invalid PDF slice")
                if run:
                    samples[name].append(round(elapsed, 2))
    return {name: {"samples_ms": values, "median_ms": statistics.median(values)}
            for name, values in samples.items()}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("python_worker", type=Path)
    parser.add_argument("csharp_agent", type=Path)
    args = parser.parse_args()
    print(json.dumps(compare(args.python_worker, args.csharp_agent), indent=2))
