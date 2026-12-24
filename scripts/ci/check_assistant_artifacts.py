"""Check reproducible pins and flag compiled inputs left on the previous kit."""
from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SHIM = ROOT / "desktop/opencode-shim"
MANIFEST = SHIM / "artifact-manifest.json"
AGENT = "agent-tools/Hub.AgentTools.exe"
SHARED = {
    "desktop/Shared/BoundedPdfFilterProvider.cs",
    "desktop/Shared/OpenCodePassiveArtifactValidation.cs",
    "research/native-ocr/src/Hub.Documents.Pdf/VectorTableExtractor.cs",
}
OCR_PROJECTS = {
    "src/Hub.Documents.Worker": "Hub.Documents.Worker",
    "src/Hub.Documents.Pdf": "Hub.Documents.Pdf",
    "src/Hub.Documents.Structure": "Hub.Documents.Structure",
    "src/Hub.Documents.Ocr": "Hub.Documents.Ocr",
    "src/Hub.Documents.Ocr.Tesseract": "Hub.Documents.Ocr.Tesseract",
    "ext/EasyOcrSharp": "EasyOcrSharp",
}
MODEL_DIRS = {
    "model": "models/ppocrv5-cyrillic", "dictionary": "wordlists",
    "structure": "models/structure", "tessdata": "tessdata-fast",
    "tessdatabest": "tessdata-best",
}


def pins(entries):
    result = {item["path"]: (item["sha256"].lower(), item["sizeBytes"]) for item in entries}
    if len({path.casefold() for path in result}) != len(entries):
        raise ValueError("Duplicate artifact path")
    return result


def text_pin(path):
    # Same BOM removal and newline normalization as Copy-TextNormalizedLf.
    data = path.read_text(encoding="utf-8-sig").encode()
    return hashlib.sha256(data).hexdigest(), len(data)


def compare_inputs(manifest, previous, changes):
    old, new = pins(previous["runtimeFiles"]), pins(manifest["runtimeFiles"])
    if old != new and previous["kit"]["kitId"] == manifest["kit"]["kitId"]:
        yield "Runtime changed under a previously assigned kit ID"
    if old.get(AGENT) == new[AGENT] and any(
        path in SHARED or (path.startswith(("desktop/Hub.AgentTools/", "desktop/Hub.AgentIsolation/"))
                           and path.endswith((".cs", ".csproj", ".ttf", ".props", ".targets")))
        for path in changes
    ):
        yield "AgentTools inputs changed without a new Hub.AgentTools.exe pin"
    if old.get("pipe-shim.js") == new["pipe-shim.js"] and (
        any(previous[key] != manifest[key] for key in ("patches", "build", "opencode"))
        or previous["bun"]["executableSha256"].lower() != manifest["bun"]["executableSha256"].lower()
    ):
        yield "Shim inputs changed without a new pipe-shim.js pin"
    affected = set()
    for path in changes:
        if path == "research/native-ocr/Directory.Build.props":
            affected.add("Hub.Documents.Worker")
        for project, assembly in OCR_PROJECTS.items():
            if path.startswith(f"research/native-ocr/{project}/") and path.endswith((".cs", ".csproj", ".targets", ".props")):
                affected.add(assembly)
    for assembly in sorted(affected):
        dll = f"ocr/worker/{assembly}.dll"
        if dll not in new or old.get(dll) == new[dll]:
            yield f"OCR inputs changed without a new {assembly}.dll pin"


def check_models(runtime, raw):
    # Copy-OcrModelInventory copies the Windows checkout verbatim; Linux CI sees LF.
    lf = raw.replace(b"\r\n", b"\n")
    if runtime.get("ocr/MANIFEST.json") not in {
        (hashlib.sha256(data).hexdigest(), len(data)) for data in (lf, lf.replace(b"\n", b"\r\n"))
    }:
        yield "Missing or stale OCR model manifest"
    models = []
    for item in json.loads(raw)["files"]:
        folder = MODEL_DIRS[item["kind"]]
        models.append({"path": f"ocr/{folder}/{item['file']}", "sha256": item["sha256"], "sizeBytes": item["bytes"]})
    prefixes = tuple(f"ocr/{folder}/" for folder in MODEL_DIRS.values())
    if not models or pins(models) != {p: v for p, v in runtime.items() if p.startswith(prefixes)}:
        yield "OCR model pins differ from MANIFEST.json"


def check(base):
    manifest = json.loads(MANIFEST.read_bytes())
    runtime = pins(manifest["runtimeFiles"])
    yield from check_models(runtime, (ROOT / "research/native-ocr/MANIFEST.json").read_bytes())
    skills = {"skills/" + path.name: text_pin(path) for path in SHIM.glob("hub-*.md")}
    for name in sorted(skills.keys() | {name for name in runtime if name.startswith("skills/")}):
        if runtime.get(name) != skills.get(name):
            yield f"Missing or stale skill: {name}"
    for directory in (SHIM, ROOT / "desktop/opencode-gui"):
        config = json.loads((directory / MANIFEST.name).read_bytes())
        patches = pins(config["patches"])
        sources = {path.relative_to(directory).as_posix(): text_pin(path)
                   for path in (directory / "upstream-patches").glob("*/*.patch")
                   if path.parent.name == config["opencode"]["tag"]}
        if patches != sources:
            yield f"Patch set or contents differ from {directory.name} manifest"
    if text_pin(SHIM / "tools/build-pipe-shim.ts")[0] != manifest["build"]["toolSha256"].lower():
        yield "Shim build tool differs from its pin"
    rg = json.loads((SHIM / "ripgrep-pin.json").read_bytes())
    if runtime["agent-tools/rg.exe"] != (rg["exeSha256"].lower(), rg["exeSize"]):
        yield "Runtime ripgrep pin differs from ripgrep-pin.json"
    if base:
        previous = subprocess.check_output(
            ["git", "show", f"{base}:{MANIFEST.relative_to(ROOT).as_posix()}"], cwd=ROOT)
        changes = subprocess.check_output(
            ["git", "diff", "--name-only", "--no-renames", "-z", base, "--"], cwd=ROOT)
        yield from compare_inputs(manifest, json.loads(previous), changes.decode().split("\0"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", help="Compare compiled inputs and kit identity against this commit")
    problems = list(check(parser.parse_args().base))
    if problems:
        raise SystemExit("\n".join(problems + ["Rebuild with desktop/build-assistant-kit.ps1."]))
    print("Assistant artifact inputs OK (not a substitute for runtime and ZIP verification).")
