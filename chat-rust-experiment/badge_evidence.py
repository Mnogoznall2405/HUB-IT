"""Freeze explicitly selected credential-free badge results and reduce per-request samples."""
import argparse
import hashlib
import json
import math
from pathlib import Path


HERE=Path(__file__).resolve().parent
DEST=HERE/"badge-evidence"


def percentiles(values):
    s=sorted(values)
    return {f"p{p}":round(s[math.ceil(len(s)*p/100)-1],2) for p in (50,95,99)} if s else None


def sha(data):
    return hashlib.sha256(data).hexdigest()


def report(d):
    args=d["args"]
    rows=list(d["cases"].values())
    assert d.get("cluster_stopped") and rows
    if args["mode"]=="load":
        valid=[r for r in rows if r["ok"]]
        for r in valid:
            assert r["correct"] and not r["regressing_badges"] and r["schedule_ok"]
            assert r["text_clients"]==r["final_badges_and_sidebars"]==args["peers"]
            assert len(r["ack_ms"])==len(r["badge_ms"])==len(r["last_ms"])==r["offered"]==args["bursts"]*4
            assert r["push"]["rows"]==(r["offered"]+4)*(args["peers"]+3)
            assert r["jobs"]=={"delivered":r["offered"]+4}
            if args["arm"] in ("new","pynew"):
                assert r["refs"].get("hubit_inbox_ref_v1")==r["offered"]+4
        return dict(rounds=len(rows),accepted_rounds=len(valid),
                    send_denominator=sum(r["offered"] for r in valid),
                    verified_timed_ws=sum(r["offered"]*r["peers"] for r in valid),
                    latency_ms={k:percentiles([v for r in valid for v in r[k]]) for k in ("ack_ms","last_ms","badge_ms")},
                    invalid=[dict(phase=r["phase"],http=r.get("http"),schedule_lag_ms=r.get("schedule_lag_ms"),
                                  end_clients=r.get("final_badges_and_sidebars"),regressing=r.get("regressing_badges"),
                                  settled=r.get("settled_without_resend")) for r in rows if not r["ok"]])
    if args["mode"]=="writes":
        out={}
        for split in (0,1):
            rs=[r for k,r in d["cases"].items() if k.endswith(f"-{split}")]
            s=[v for r in rs for v in r["samples"]]
            out["separate" if split else "hot"]=dict(ok=all(r["all_correct"] for r in rs),offered=len(s),
                confirmed=sum(r["ack"] for r in rs),ack_ms=percentiles([v["ack_ms"] for v in s]) if all(r["all_correct"] for r in rs) else None)
        return out
    return {k:r["ok"] for k,r in d["cases"].items()}


def paired_inbox(entries):
    order=("load-pynew-batch-200x8-ifhb_6xo.json","load-new-batch-200x8-l5szoi9r.json",
           "load-new-batch-200x8-u1_bgtm6.json","load-pynew-batch-200x8-w1b2gsr0.json")
    if not all(name in entries for name in order):return
    arms={}
    for name in order:
        d=json.loads((DEST/name).read_text("utf-8"))
        assert report(d)["accepted_rounds"]==1 and d["args"]["repeat"]==1
        arm=d["args"]["arm"]
        arms.setdefault(arm,[]).append((d["harness"],d["source"],d["cases"]["0"]))
    result={}
    assert len({h for cohort in arms.values() for h,_,_ in cohort})==1
    for k,cohort in arms.items():
        assert len(cohort)==2 and len({source for _,source,_ in cohort})==1
        rs=[r for _,_,r in cohort]
        result[k]=dict(requested=sum(r["offered"] for r in rs),timed_frames=sum(r["offered"]*r["peers"] for r in rs),
            latency_ms={kind:percentiles([x for r in rs for x in r[kind]]) for kind in ("ack_ms","last_ms","badge_ms")},
            sql_calls=[r["sql_calls"] for r in rs],wal_bytes=[r["wal_bytes"] for r in rs],
            consumed_badge_frames=[r["badge_frames"] for r in rs],push_with_warmups=sum(r["push"]["rows"] for r in rs))
    return dict(order=order,sha256=[entries[n]["sha256"] for n in order],arms=result)


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("lab",nargs="*",help="group-ab-badge-... fixture directory basenames")
    args=p.parse_args()
    DEST.mkdir(exist_ok=True)
    index=DEST/"manifest.json"
    entries=json.loads(index.read_text("utf-8")) if index.exists() else {}
    for name in args.lab:
        assert Path(name).name==name and name.startswith("group-ab-badge-")
        lab=HERE.parent/".codex_tmp"/name
        assert not (lab/"pgdata/postmaster.pid").exists()
        raw=(lab/"badge.json").read_bytes()
        d=json.loads(raw)
        assert d["cluster_stopped"]
        spec=d["args"]
        key=f"{spec['mode']}-{spec['arm']}"
        if spec.get("batch"):key+="-batch"
        if spec["mode"]=="load": key+=f"-{spec['peers']}x{spec['bursts']}"
        dest=DEST/(key+"-"+name.removeprefix("group-ab-badge-")+".json")
        assert not dest.exists() or dest.read_bytes()==raw
        if not dest.exists():dest.write_bytes(raw)
        entries[dest.name]=dict(lab=name,sha256=sha(raw),key=key)
    summaries={}
    for f,entry in sorted(entries.items()):
        raw=(DEST/f).read_bytes()
        assert sha(raw)==entry["sha256"]
        summaries[f]=report(json.loads(raw))
    index.write_text(json.dumps(entries,indent=2,sort_keys=True)+"\n",encoding="ascii")
    (DEST/"summary.json").write_text(json.dumps(summaries,indent=2)+"\n",encoding="ascii")
    paired=paired_inbox(entries)
    if paired:(DEST/"paired-inbox.json").write_text(json.dumps(paired,indent=2)+"\n",encoding="ascii")
    print("Verified",len(entries),"files in",DEST)


if __name__=="__main__":main()
