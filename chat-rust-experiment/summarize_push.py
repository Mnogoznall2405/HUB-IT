"""Audit a frozen push-parity capture and pool only complete passing pairs."""
import argparse
import gzip
import hashlib
import json
import sys
from pathlib import Path
from statistics import median

sys.path.insert(0,str(Path(__file__).resolve().parent))
from summarize_scale import percentile, read_round


def summarize(directory):
    contracts = json.loads((directory/"contracts.json").read_text(encoding="utf-8"))
    assert set(contracts)=={"python","rust"}
    for check in contracts.values():
        assert check["messages"]==2 and check["queue"]["rows"]==14 and check["custom_viewer_read_write"]
        assert check["nonmember_http"] in (403,404)
    rows, observations = [], []
    paths = sorted(directory.glob("round-*.json.gz"))
    assert len(paths)==6
    for i,(path,arm) in enumerate(zip(paths,("python","rust","rust","python","python","rust"),strict=True),1):
        row, times = read_round(path)
        assert (row["round"],row["peers"],row["arm"]) == (i,200,arm)
        doc = json.loads(gzip.decompress(path.read_bytes()))
        if "setup_error" not in row:
            # Independent reconstruction of every intended SQL row, keyed by logical message,
            # not just a check of aggregate counts. run-time hash is taken from actual DB rows.
            jobs = sorted((r["id"],930000+n,"chat",False,"lab",
                           f"group-lab-{r['sender']}: {r['body']}","queued",0)
                          for r in doc["records"] if r["id"] for n in range(204) if n!=r["sender"])
            digest = hashlib.sha256(json.dumps(jobs,ensure_ascii=True,separators=(",",":")).encode()).hexdigest()
            row["push_verified"] = (len(jobs)==72*203 and
                                    doc.get("push")=={"rows":len(jobs),"sha256":digest})
            row["push_rows"] = doc.get("push",{}).get("rows")
            row["timed_push_rows_before_retry"] = doc["timed_push_rows_before_retry"]
            if "push_error" in doc:
                row["push_error"] = doc["push_error"]
        rows.append(row)
        observations.append(times)
    pairs = []
    for a in range(0,6,2):
        if all(r.get("correct") and r.get("schedule_ok") and r.get("push_verified")
               for r in rows[a:a+2]):
            pairs.append((a,a+1))
    grouped = {}
    for arm in ("python","rust"):
        indices = [j for p in pairs for j in p if rows[j]["arm"]==arm]
        if not indices:
            continue
        samples = {k:[x for j in indices for x in observations[j][k]]
                   for k in ("ack_ms","first_ms","last_ms","spread_ms")}
        grouped[arm] = dict(
            sends=len(samples["ack_ms"]),
            recipient_events=sum(rows[j]["timed_verified_receipts"] for j in indices),
            expected_timed_push_rows=203*len(samples["ack_ms"]),
            timed_push_rows_before_retry=sum(rows[j]["timed_push_rows_before_retry"] for j in indices),
            percentiles={k:{str(q):percentile(v,q) for q in (.5,.95,.99)} for k,v in samples.items()},
            median_run_resources={k:round(median(rows[j][k] for j in indices),3)
                                  for k in ("median_rss_mib","app_cpu_ms_per_send",
                                            "sql_calls_per_send","sql_exec_ms_per_send")})
    return dict(paired_rounds=[[x+1,y+1] for x,y in pairs], groups=grouped, rounds=rows)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory",type=Path)
    print(json.dumps(summarize(parser.parse_args().directory), indent=2))
