"""Archive explicit, stopped rehearsal results; never aggregate failed or partial rounds."""
import argparse
import hashlib
import json
import math
from pathlib import Path


HERE=Path(__file__).resolve().parent


def pct(values):
    sample=sorted(values)
    return {f"p{p}":round(sample[math.ceil(len(sample)*p/100)-1],2) for p in (50,95,99)}


def summarize(data):
    assert data["cluster_stopped"]
    if data["mode"] not in ("load","ws-load"):
        tests=data["cases"]
        if data["ok"] and data["mode"]=="browser":
            case=tests["chromium"]
            ui=case["ui"]
            assert case["ok"] and case["push"]["rows"]==18 and case["chat_chunks"]
            assert ui["visible"]==6 and ui["opens"]>=2 and ui["badge"]==[1,0] and not ui["diagnostics"]
            assert all(ui[k] for k in ("caught_up","live_after_reconnect","reloaded","read_receipt",
                                       "offline_resend","http_fallback","same_key"))
            if data["binary"] is None:
                assert not data["patches"] and case["writer_refs"]==[0]*6 and "states" in case
            else:
                assert case["writer_refs"][:5]==[0,1,1,0,0] and len(case["writer_refs"])==6
            if "states" in case:
                assert [row[1:] for row in case["states"]]==[[6,0,0]]*2+[[0,6,0]]*2
        if data["ok"] and data["mode"]=="mixed":
            assert len(tests)==2
            for case in tests.values():
                assert case["ok"] and case["both_exact"] and case["ws_retry_same_id"]
                assert case["relay_order"]==case["ws_order"]==case["remote_order"]==list(range(1,33))
                assert case["confirmed"]==32 and len(case["rust_seq"])==16 and case["push"]["rows"]==96
        if data["ok"] and data["mode"]=="fault":
            assert len(tests["public_contract"])==20 and all(tests["public_contract"].values())
            assert tests["sixth_group_in_one_minute"]==429 and tests["access_and_input"]==[401,403,422]
            assert tests["updated_rollback"]["peer_counts"]==[4,1,2] and tests["old_after_drain"]["push"]["rows"]==15
        if data["ok"] and data["mode"]=="recovery":
            assert tests["membership"]["push"]["rows"]==7 and tests["restart_after_ack"]["push"]["rows"]==3
            assert tests["negative_control"]["actual_push"]==0
        return dict(ok=data["ok"],cases=tests)
    cases=list(data["cases"].values())
    if len(cases)!=4:
        assert not data["ok"]
        return dict(ok=False,partial_rounds=len(cases))
    def arm(r):
        if data.get("comparison"):
            assert data["comparison"]==("rust_writer" if data["mode"]=="load" else "group_members")
            assert r["ordered_only"]==(data["mode"]=="ws-load") and r["routed"]!=r["ordered_only"]
            if r["ok"]:
                assert r["rust_writes"]==36*r["routed"]
            return r["revision"]
        if r.get("ordered_only"):
            assert not r["routed"] and r.get("rust_writes",0)==0
            return "ordered_python"
        return "routed" if r["routed"] else "python"
    arms=["python","routed"]
    if "route-control-python.patch" in data["patches"]:
        arms=["python","ordered_python"] if data["mode"]=="ws-load" else ["ordered_python","routed"]
    if data.get("comparison"):
        arms=["before","after"]
    assert [arm(r) for r in cases]==arms+arms[::-1]
    assert data["ok"]==all(r["ok"] for r in cases)
    assert len({r["peers"] for r in cases if r["ok"]})<=1
    out={}
    for label in arms:
        trials=[r for r in cases if arm(r)==label]
        good=[r for r in trials if r["ok"]]
        for r in good:
            assert r["correct"] and r["settled_without_resend"] and r["retry_no_extra"] and not r["regressing_badges"]
            assert r["offered"]==32 and r["text_clients"]==r["final_badges_and_sidebars"]==r["peers"]
            assert r["push"]["rows"]==36*(r["peers"]+3) and r["refs"].get("hubit_group_ref_v1",0)==36*(label!="python")
            assert r["refs"]["hubit_inbox_ref_v1"]==36
            if data["mode"]=="ws-load":assert r["rust_writes"]==0
            assert all(len(r[k])==32 and pct(r[k])==r["percentiles"][v] for k,v in
                       (("ack_ms","ack"),("last_ms","text"),("badge_ms","badge")))
        out[label]=dict(accepted_rounds=len(good),attempted_rounds=len(trials),
            invalid=[dict(phase=r["phase"],http=r.get("http"),connected=r.get("connected"),lag=r.get("schedule_lag_ms"))
                     for r in trials if not r["ok"]],sends=sum(r["offered"] for r in good),
            frames=sum(r["offered"]*r["peers"] for r in good),push_with_warmups=sum(r["push"]["rows"] for r in good),
            percentiles={k:pct([x for r in good for x in r[k]]) for k in ("ack_ms","last_ms","badge_ms")} if data["ok"] else None)
    return out


def main():
    if not __debug__:raise RuntimeError("Evidence checks require assertions")
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("labs",nargs="*")
    args=parser.parse_args()
    dest=HERE/"route-evidence"
    dest.mkdir(exist_ok=True)
    for name in args.labs:
        assert name==Path(name).name and name.startswith("group-ab-route-")
        lab=HERE.parent/".codex_tmp"/name
        assert not (lab/"pgdata/postmaster.pid").exists()
        blob=(lab/"route.json").read_bytes()
        data=json.loads(blob)
        assert data["cluster_stopped"] and not any(s in blob.lower() for s in (b"bearer ",b"postgresql://",b"cookie=",b"password="))
        target=dest/(data["mode"]+"-"+name.removeprefix("group-ab-route-")+".json")
        if target.exists():assert target.read_bytes()==blob
        else:target.write_bytes(blob)
    summary={}
    for target in sorted(dest.glob("*.json")):
        if target.name=="summary.json":continue
        blob=target.read_bytes()
        summary[target.name]=dict(sha256=hashlib.sha256(blob).hexdigest(),result=summarize(json.loads(blob)))
    (dest/"summary.json").write_text(json.dumps(summary,indent=2)+"\n",encoding="ascii")
    print("Verified",len(summary),"rehearsal artifacts")


if __name__=="__main__":main()
