"""Copy only verified non-secret workload outputs (never fixture directories or server logs)."""
import argparse
import hashlib
import json
import shutil
from pathlib import Path


HERE=Path(__file__).resolve().parent
TMP=HERE.parent/".codex_tmp"
DEST=HERE/"fast-evidence"


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("labs",nargs="+",help="fixture directory basenames")
    args=parser.parse_args()
    DEST.mkdir(exist_ok=True)
    index=DEST/"manifest.json"
    manifest=json.loads(index.read_text("utf-8")) if index.exists() else {}
    for labname in args.labs:
        assert Path(labname).name==labname and labname.startswith("group-ab-fast-")
        lab=TMP/labname
        data=lab/"fast.json"
        d=json.loads(data.read_text("utf-8"))
        assert d["cluster_stopped"] and not (lab/"pgdata/postmaster.pid").exists()
        a=d["args"]
        key="-".join(a[k] for k in ("suite","variant","profile"))
        for p in (data, *[lab/x["raw"] for x in d["cases"].values() if "raw" in x]):
            assert p.resolve().parent==lab.resolve()
            out=DEST/(key+(".json" if p==data else "-"+p.name))
            assert not out.exists() or sha(out)==sha(p), f"refusing to replace {out.name}"
            if not out.exists(): shutil.copyfile(p,out)
        manifest[key]={"lab":labname,"sha256":sha(data),"rust_sha":d["rust_sha"],
                       "python_files_sha":d["python_files_sha"],"patch_sha":d["patch_sha"],
                       "lane_patch_sha":d.get("lane_patch_sha"),"bridge_patch_sha":d.get("bridge_patch_sha")}
    index.write_text(json.dumps(manifest,sort_keys=True,indent=2)+"\n",encoding="ascii")


if __name__=="__main__":
    main()
