"""Assemble a measurement kit for a shim variant.

Layout produced (consumed by the desktop dev-layout resolver):
  <root>/kit/runtime/...          <- artifact root passed as HUB_OPENCODE_ARTIFACT_ROOT
  <root>/desktop/opencode-shim/artifact-manifest.json   <- walk-up trust anchor

Base runtime copied from a reference kit (everything except pipe-shim.js is
identical across shim variants of the same upstream commit); pipe-shim.js is
swapped for the variant build. The manifest is regenerated: every runtimeFiles
entry gets the hash/size of the actual file in the assembled tree, so the
artifact validator passes exactly as it would for a production kit.

Measurement scaffolding only - never used for production artifacts.
"""
import hashlib
import json
import os
import shutil
import sys

MIB = 1048576.0


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest().upper()


def main():
    label = sys.argv[1]                      # e.g. c-clean or v1-providers
    variant_shim = sys.argv[2]               # path to variant pipe-shim.js
    reference_runtime = sys.argv[3]          # runtime dir to copy everything else from
    template_manifest = sys.argv[4]          # manifest json to use as template

    root = os.path.join("C:/Temp/memsoak-kits", label)
    shutil.rmtree(root, ignore_errors=True)
    kit = os.path.join(root, "kit")
    runtime = os.path.join(kit, "runtime")

    print("copying reference runtime...")
    shutil.copytree(reference_runtime, runtime)

    target_shim = os.path.join(runtime, "pipe-shim.js")
    shutil.copyfile(variant_shim, target_shim)
    size_mib = os.path.getsize(target_shim) / MIB
    print(f"variant pipe-shim.js: {size_mib:.2f} MiB")

    manifest = json.load(open(template_manifest, encoding="utf-8"))
    entries = []
    missing = []
    for entry in manifest["runtimeFiles"]:
        rel = entry["path"]
        full = os.path.join(runtime, rel.replace("/", os.sep))
        if not os.path.isfile(full):
            missing.append(rel)
            continue
        entries.append({
            "path": rel,
            "sha256": sha256(full),
            "sizeBytes": os.path.getsize(full),
        })
    if missing:
        print("WARNING: entries missing in runtime:", missing[:8], f"({len(missing)} total)")
        # drop missing entries from manifest - validator iterates manifest, extra
        # files in tree would fail, missing files fail only if listed.
    extra = []
    listed = {e["path"].replace("/", os.sep).lower() for e in entries}
    for dirpath, _dirs, files in os.walk(runtime):
        for f in files:
            full = os.path.join(dirpath, f)
            rel = os.path.relpath(full, runtime)
            if rel.lower() not in listed:
                extra.append(rel)
    if extra:
        print("WARNING: files in runtime not covered by template manifest:", extra[:8], f"({len(extra)} total)")
        for rel in extra:
            full = os.path.join(runtime, rel)
            entries.append({
                "path": rel.replace(os.sep, "/"),
                "sha256": sha256(full),
                "sizeBytes": os.path.getsize(full),
            })
        print("  (appended to manifest - exact-set validation requires coverage)")

    manifest["runtimeFiles"] = entries
    anchor = os.path.join(root, "desktop", "opencode-shim")
    os.makedirs(anchor, exist_ok=True)
    with open(os.path.join(anchor, "artifact-manifest.json"), "w", encoding="utf-8", newline="\n") as fh:
        json.dump(manifest, fh, indent=2)
        fh.write("\n")
    total = sum(os.path.getsize(os.path.join(dp, f)) for dp, _, fs in os.walk(kit) for f in fs)
    print(f"kit staged at {kit} ({total / MIB:.0f} MiB), {len(entries)} manifest entries")
    print(f"artifact root for driver: {kit}")


if __name__ == "__main__":
    main()
