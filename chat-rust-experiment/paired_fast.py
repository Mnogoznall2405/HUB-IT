"""One cluster, balanced execution order, isolated source snapshots, no concurrent arms."""
import argparse
import json
import secrets
import sys
import tempfile
from pathlib import Path

import psycopg

sys.path.insert(0,str(Path(__file__).resolve().parent))
import fast_matrix as f


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--bridge",action="store_true",help="also measure designated Rust send/Python sockets")
    args=p.parse_args()
    lab=Path(tempfile.mkdtemp(prefix="group-ab-paired-",dir=f.a.TMP))
    labfast=Path(tempfile.mkdtemp(prefix="group-ab-companion-",dir=f.a.TMP))
    labs=[lab,labfast]
    if args.bridge:
        labs.append(Path(tempfile.mkdtemp(prefix="group-ab-companion-",dir=f.a.TMP)))
    for i,d in enumerate(labs):
        f.kit.copy_sources(d)
        f.push.local_preferences(d)
        if i:
            f.patch_fixture(d)
            f.patch_fixture(d,f.PY_LANE)
        if i==2:f.patch_fixture(d,f.PY_BRIDGE)
    key=secrets.token_hex(32)
    arms=["base-python","lane-python","lane-rust"]+(["bridge-hybrid"] if args.bridge else [])
    order=arms+list(reversed(arms))
    print("Paired lab:",lab,order,flush=True)
    cases=[]
    with f.kit.cluster(lab,statement_stats=True) as (url,pg):
        std=f.kit.setup_fixture(lab,url,key)
        std.update(CHAT_RUST_LAB_GROUP_PUSH="1",CHAT_RUST_OUTBOX_WORKER="1",CHAT_LAB_RECOVER_EVENTS="1")
        with psycopg.connect(**pg,dbname=f.kit.DB,autocommit=True) as c:
            c.execute("CREATE EXTENSION pg_stat_statements")
            f.kit.seed(c,[f.a.uid()],[204])
            c.execute("""UPDATE app.sessions SET device_label='Chrome on Windows',
                      user_agent='Mozilla/5.0 (Windows NT 10.0) Chrome/132.0',ip_address='192.0.2.1',
                      idle_expires_at=last_seen_at+interval '30 minutes' WHERE user_id BETWEEN %s AND %s""",
                      (f.a.FIRST,f.a.FIRST+203))
            for n,arm in enumerate(order):
                variant,profile=arm.split("-")
                src=labs[{"base":0,"lane":1,"bridge":2}[variant]]
                env=dict(std)
                f.kit.RUST={"base":f.OLD,"lane":f.LANE,"bridge":f.BRIDGE}[variant]
                if variant!="base":env["CHAT_RUST_LAB_DELIVERY_LANE"]="1"
                if variant=="bridge":env["CHAT_RUST_LAB_PYTHON_RELAY"]="1"
                creds=f.kit.tokens(key,204)
                with f.ExitStack() as stack:
                    base,proc,worker,secondary=f.services(stack,src,env,profile,f"pair-{n}")
                    name=f"wave-{n}"
                    try: live=f.do_fanout(lab,base,proc,c,creds,200,name,8,secondary,worker)
                    except (ValueError,RuntimeError,TimeoutError) as e:live=dict(ok=False,error=str(e)[:200])
                    write=f.write_case(secondary or base,proc,worker,c,creds,200,False)
                    separate=f.write_case(secondary or base,proc,worker,c,creds,200,True)
                cases.append(dict(arm=arm,live=live,same=write,split=separate))
                print(n,arm,"live",live.get("last_pct",live.get("error")),"hot",write["ack"],write["wrong_unread"],
                      "separate",separate["ack"],flush=True)
                f.a.dump(lab/"paired.json",dict(order=order,cases=cases,cluster_stopped=False))
    results={}
    for arm in arms:
        trials=[r for r in cases if r["arm"]==arm]
        good=[r["live"] for r in trials if r["live"]["ok"]]
        results[arm]=dict(live_rounds=len(good),last_ms=f.pct([v for r in good for v in r["last_ms"]]),
                          live_ack_ms=f.pct([v for r in good for v in r["ack_ms"]]))
        for kind in ("same","split"):
            rows=[r[kind] for r in trials]
            samples=[s for r in rows for s in r["samples"]]
            results[arm][kind]=dict(ack=sum(r["ack"] for r in rows),requested=len(samples),
                ack_ms=f.pct([s["ack_ms"] for s in samples]) if all(s["status"]==200 for s in samples) else None,
                wrong_unread=sum(r["wrong_unread"] for r in rows),
                missing_push=sum(r["missing_push"] for r in rows),correct_rounds=sum(r["all_correct"] for r in rows))
    d=dict(order=order,cases=cases,summary=results,cluster_stopped=not (lab/"pgdata/postmaster.pid").exists(),
           driver_sha=f.sha(Path(__file__)),fast_matrix_sha=f.sha(Path(f.__file__)),patch_sha=f.sha(f.PATCH),
           lane_patch_sha=f.sha(f.PY_LANE),original_rust_sha=f.sha(f.OLD),lane_rust_sha=f.sha(f.LANE))
    f.a.dump(lab/"paired.json",d)
    print("Paired evidence:",lab/"paired.json",json.dumps(results),flush=True)


if __name__=="__main__":main()
