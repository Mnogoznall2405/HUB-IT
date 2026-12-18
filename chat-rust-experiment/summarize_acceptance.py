"""Read only frozen, sanitized captures; never query a live service to render results."""
import collections
import hashlib
import json
import math
from pathlib import Path


def summarize(directory):
    files=sorted(directory.glob("*.json"))
    docs={p.stem:json.loads(p.read_text("utf-8")) for p in files if p.stem!="summary"}
    digests={p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in files if p.stem!="summary"}
    for name,doc in docs.items():
        if isinstance(doc,dict) and "suite" in doc:
            assert doc["cluster_stopped"] and doc["rust_sha256"]==docs["contract"]["rust_sha256"],name
    checks=docs["contract"]["cases"]
    assert set(checks["python"])==set(checks["rust"])
    f=docs["contract"]["surface"]
    routes=f["routes"]
    assert len({(r["method"],r["path"]) for r in routes})==len(routes)
    coverage=dict(route_total=len(routes),rust_registered=sum(r["rust_registered"] for r in routes),
                  ws_commands=len(f["ws_commands"]),rust_dispatch=sum(c["rust_dispatch_arm"] for c in f["ws_commands"]),
                  cases={k:dict(collections.Counter("pass" if v["pass"] else "fail" for v in arm.values()))
                         for k,arm in checks.items()})
    writers=[]
    for width in (8,32,200):
        for split in ("same","separate"):
            for arm in ("python","rust"):
                rounds=[r for key,r in docs["writers"]["cases"].items() if key.startswith(f"{width}-")
                        and key.endswith(f"-{arm}-{split}")]
                assert len(rounds)==2
                for r in rounds:
                    s=r["samples"]
                    assert len(s)==width and {x["sender"] for x in s}==set(range(width))
                    ok=[x for x in s if x["status"]==200]
                    assert r["ack"]==len(ok)==len({x["id"] for x in ok})
                    assert max(x["start_ms"] for x in s)<min(x["start_ms"]+x["ack_ms"] for x in s)
                    if split=="same": assert sorted(x["seq"] for x in ok)==list(range(1,len(ok)+1))
                    else: assert all(x["seq"]==1 for x in ok)
                accepted=all(r["ok"] for r in rounds)
                times=sorted(x["ack_ms"] for r in rounds for x in r["samples"] if x["status"]==200)
                writers.append(dict(width=width,arm=arm,topology=split,ack=len(times),offered=2*width,
                    per_round=[r["ack"] for r in rounds],both_correct=accepted,
                    pooled_ack_p95_ms=times[math.ceil(len(times)*.95)-1] if accepted else None))
    admission=[]
    for key,r in docs["admission"]["cases"].items():
        assert len(r["samples"])==200
        s=sorted(x["ack_ms"] for x in r["samples"] if x["status"]==200)
        admission.append(dict(round=key,ack=len(s),correct=r["ok"],statuses=r["statuses"],
            reasons=dict(collections.Counter(x["reason"] for x in r["samples"] if x["reason"])),
            p95_ms=s[math.ceil(len(s)*.95)-1] if r["ok"] else None))
    recovery={name:{k:{field:v[field] for field in ("connected","cursor_recovered","live",
                  "pushes_by_seq","artificially_expired_claims","ok")} for k,v in docs[name]["cases"].items()}
              for name in ("recovery","expired-claim")}
    return dict(sha256=digests,coverage=coverage,writers=writers,admission=admission,recovery=recovery,
                native=dict(collections.Counter(status for r in docs["native"]["native"] for _,status in r["tests"])),
                python=dict(collections.Counter(t["outcome"] for t in docs["reference-python"])),
                outage=docs["db-outage"]["cases"])


if __name__=="__main__":
    print(json.dumps(summarize(Path(__file__).resolve().parent/"acceptance-evidence"),indent=2))
