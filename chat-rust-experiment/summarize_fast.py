"""Verify frozen experiment manifests; report exact denominators and only comparable p95s."""
import gzip
import hashlib
import json
import math
import statistics
from collections import Counter, defaultdict
from pathlib import Path


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def percentiles(values):
    data=sorted(values)
    return {f"p{p}":round(data[math.ceil(len(data)*p/100)-1],2) for p in (50,95,99)} if data else {}


def paired_summary(directory):
    d=json.loads((directory/"paired.json").read_text("utf-8"))
    assert d["cluster_stopped"] and d["order"]==[c["arm"] for c in d["cases"]]
    assert d["order"]==d["order"][::-1]
    result={}
    for arm,recorded in d["summary"].items():
        trials=[r for r in d["cases"] if r["arm"]==arm]
        good=[t["live"] for t in trials if t["live"]["ok"]]
        arrivals,ack=[],[]
        for live in good:
            p=directory/("paired-"+live["raw"])
            assert digest(p)==live["raw_sha"]
            with gzip.open(p,"rt",encoding="utf-8") as f: raw=json.load(f)
            assert len(raw["events"])==200 and raw["schedule_ok"] and not any(raw["issues"].values())
            expected=[r[0] for r in raw["db"]]
            last={}
            for peer in raw["events"]:
                assert [e[0] for e in peer]==expected
                for mid,seq,body,at in peer: last[mid]=max(last.get(mid,at),at)
            arrivals.extend(last[r["id"]]-r["start"] for r in raw["records"] if not r["warm"])
            ack.extend(r["ack"]-r["start"] for r in raw["records"] if not r["warm"])
        assert recorded["last_ms"]==percentiles(arrivals) and recorded["live_ack_ms"]==percentiles(ack)
        rates={}
        for kind in ("same","split"):
            rows=[t[kind] for t in trials]
            samples=[s for r in rows for s in r["samples"]]
            assert len(samples)==recorded[kind]["requested"] and sum(s["status"]==200 for s in samples)==recorded[kind]["ack"]
            if all(s["status"]==200 for s in samples):
                assert percentiles([s["ack_ms"] for s in samples])==recorded[kind]["ack_ms"]
            def span(r):
                ss=r["samples"]
                return max(s["start_ms"]+s["ack_ms"] for s in ss)-min(s["start_ms"] for s in ss)
            rates[kind]=[round(1000*r["ack"]/span(r),1) for r in rows]
        result[arm]=dict(**recorded,burst_ack_per_second=rates)
    return result


def summarize(directory):
    manifest=json.loads((directory/"manifest.json").read_text("utf-8"))
    reads,writes,live={}, {}, {}
    gates={}
    source={}
    for name,entry in manifest.items():
        path=directory/(name+".json")
        assert entry["sha256"]==digest(path)
        v=json.loads(path.read_text("utf-8"))
        args=v["args"]
        assert v["cluster_stopped"]
        assert name==f"{args['suite']}-{args['variant']}-{args['profile']}"
        # Compare the executable actually used. A Rust-only run never imports the
        # copied Python application; the stateless Python load driver is identical.
        variant=args["variant"]
        if args["profile"]!="rust":
            assert source.setdefault(variant+"_python",v["python_files_sha"])==v["python_files_sha"]
        assert source.setdefault(variant+"_rust",v["rust_sha"])==v["rust_sha"]
        rows=v["cases"]
        if args["suite"]=="read":
            for key in next(iter(rows.values()))["routes"]:
                rs=[r["routes"][key] for r in rows.values()]
                raw=[x for r in rs for x in r["ms"]]
                passed=all(r["ok"] for r in rs)
                reads[name+"/"+key]=dict(ok=passed,n=len(raw),latency=percentiles(raw) if passed else None,
                    sql_calls_per_33=[r["sql_calls_33"] for r in rs])
        elif args["suite"]=="write":
            groups=defaultdict(list)
            for k,r in rows.items():
                groups[k.split("-",1)[1]].append(r)
            for k,rs in groups.items():
                samples=[t for r in rs for t in r["samples"]]
                passed=all(r["all_correct"] for r in rs)
                for r in rs:
                    good=[t for t in r["samples"] if t["status"]==200]
                    assert len(good)==r["ack"]==len({t["id"] for t in good})
                    assert len(r["samples"])==r["width"]
                writes[name+"/"+k]=dict(ok=passed,offered=len(samples),statuses=dict(Counter(str(x["status"]) for x in samples)),
                    wrong_unread=[r["wrong_unread"] for r in rs],missing_push=[r["missing_push"] for r in rs],
                    counts_state_insert=[r["sql"].get("state_insert",[0])[0] for r in rs],
                    cpu_ms_per_burst=[r["cpu_ms"] for r in rs],rss_mib=[r["rss_mib"] for r in rs],
                    ack_if_all_200=percentiles([x["ack_ms"] for x in samples]) if all(x["status"]==200 for x in samples) else None)
        elif args["suite"] in ("live","steady"):
            groups=defaultdict(list)
            for k,r in rows.items():
                groups[k.split("-",1)[1]].append(r)
                if "raw" in r:
                    gz=directory/(name+"-"+r["raw"])
                    assert digest(gz)==r["raw_sha"]
                    with gzip.open(gz,"rt",encoding="utf8") as f: d=json.load(f)
                    assert len(d["records"])>=len(r["last_ms"]) and d["issues"]==r["issues"]
            for k,rs in groups.items():
                passing=[r for r in rs if r["ok"]]
                raw=[x for r in passing for x in r["last_ms"]]
                live[name+"/"+k]=dict(ok=len(rs)==len(passing),valid_rounds=len(passing),rounds=len(rs),sends=len(raw),
                    ws_deliveries=len(raw)*int(k),last_ms=percentiles(raw),ack_ms=percentiles([x for r in passing for x in r["ack_ms"]]),
                    cpu_ms=[round(r["stats"]["app_cpu_ms"],2) for r in passing],
                    rss_mib=[round(statistics.median(r["stats"]["rss_bytes"])/1048576,1) for r in passing],
                    invalid=[r.get("error",r.get("issues")) for r in rs if not r["ok"]])
        else:
            gates[name]=rows
    return dict(paired=paired_summary(directory),reads=reads,writes=writes,live=live,gates=gates,source_fingerprints=source)


if __name__=="__main__":
    print(json.dumps(summarize(Path(__file__).resolve().parent/"fast-evidence"),indent=2,ensure_ascii=True))
