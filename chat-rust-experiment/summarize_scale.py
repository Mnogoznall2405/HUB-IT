"""Summarize a frozen, complete 12-round capture; no DB or service access."""
import argparse
import gzip
import hashlib
import json
import math
from collections import Counter, defaultdict
from pathlib import Path
from statistics import median


def percentile(values, q):
    return round(sorted(values)[math.ceil(len(values)*q)-1], 3) if values else None


def read_round(path):
    with gzip.open(path, "rt", encoding="utf-8") as f:
        doc = json.load(f)
    if "setup_error" in doc:
        return {k:doc[k] for k in ("round", "peers", "arm", "setup_error")} | {
            "sha256":hashlib.sha256(path.read_bytes()).hexdigest()}, {}
    peers, requests, db = doc["peers"], doc["records"], doc["db"]
    timed = [r for r in requests if not r["warm"]]
    assert len(doc["events"]) == peers and len(requests) == 72 and len(timed) == 64
    committed = {mid: (seq, cid, sender, body, intents) for mid,seq,cid,sender,body,intents in db}
    received = defaultdict(list)
    missing = duplicates = unexpected = unordered = payload_errors = timed_unordered = 0
    timed_ids = {r["id"] for r in timed if r["id"]}
    for socket in doc["events"]:
        ids = {row[0] for row in socket}
        missing += len(committed.keys() - ids)
        duplicates += len(socket)-len(ids)
        unexpected += len(ids - committed.keys())
        seqs = [committed[row[0]][0] for row in socket if row[0] in committed]
        timed_seqs = [committed[row[0]][0] for row in socket if row[0] in timed_ids and row[0] in committed]
        unordered += int(seqs != sorted(seqs))
        timed_unordered += int(timed_seqs != sorted(timed_seqs))
        first_by_id = {}
        for mid, seq, body, stamp in socket:
            if mid in committed:
                payload_errors += int((seq,body) != (committed[mid][0],committed[mid][3]))
                first_by_id.setdefault(mid, stamp)
        for mid, t in first_by_id.items():
            received[mid].append(t)
    issues = doc["issues"]
    assert (missing,duplicates,unexpected,unordered,payload_errors) == tuple(
        issues[k] for k in ("missing","duplicates","unexpected","out_of_order_peers","bad_payload"))
    bad_db = not (len(db) == len(requests) == len({r["client_id"] for r in requests}) and
        [r[1] for r in db] == list(range(1,len(requests)+1)) and
        all(committed.get(r["id"]) == (r["seq"],r["client_id"],930000+r["sender"],r["body"],1)
            for r in requests))
    assert bad_db == issues["db_or_ack"]
    samples = defaultdict(list)
    for r in timed:
        if not (200 <= r["status"] < 300):
            continue
        samples["ack_ms"].append(r["ack"]-r["start"])
        ts = received[r["id"]]
        if len(ts) == peers:
            samples["first_ms"].append(min(ts)-r["start"])
            samples["last_ms"].append(max(ts)-r["start"])
            samples["spread_ms"].append(max(ts)-min(ts))
    s = doc["stats"]
    timing_ok = (doc["max_abs_lag_ms"] <= 50 and doc["overlapping_bursts"] == 16)
    assert doc["schedule_ok"] == timing_ok
    result = dict(round=doc["round"], peers=peers, arm=doc["arm"], issues=issues,
                  schedule_ok=timing_ok, correct=not any(issues.values()),
                  example=doc["example"], timed_out_of_order_peers=timed_unordered,
                  timed_sends=len(timed), successful_http=len(samples["ack_ms"]),
                  timed_verified_receipts=sum(len(received[mid]) for mid in timed_ids),
                  whole_room_covered=len(samples["last_ms"]), max_lag_ms=round(doc["max_abs_lag_ms"],3),
                  overlapping_bursts=doc["overlapping_bursts"],
                  median_rss_mib=median(s["rss_bytes"])/2**20,
                  app_cpu_ms_per_send=s["app_cpu_ms"]/len(timed),
                  driver_cpu_ms_per_send=s["driver_cpu_ms"]/len(timed),
                  sql_calls_per_send=s["sql_calls"]/len(timed), sql_exec_ms_per_send=s["sql_exec_ms"]/len(timed),
                  pg_stat_evictions=s["pg_stat_evictions"],
                  p95={k:percentile(v,.95) for k,v in samples.items()},
                  sha256=hashlib.sha256(path.read_bytes()).hexdigest())
    return result, samples


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("capture", type=Path)
    args = parser.parse_args()
    paths = sorted(args.capture.glob("round-*.json.gz"))
    assert len(paths)==12, "incomplete capture"
    results = [read_round(p) for p in paths]
    assert [(r["round"],r["peers"],r["arm"]) for r,_ in results] == [
        (i+1,n,a) for i,(n,a) in enumerate((n,a) for n in (50,200) for a in
                                            ("python","rust","rust","python","python","rust"))]
    groups = []
    for n in (50,200):
        for arm in ("python","rust"):
            planned = [(r,s) for r,s in results if (r["peers"],r["arm"])==(n,arm)]
            subset = [(r,s) for r,s in planned if "setup_error" not in r]
            rows = [r for r,_ in subset]
            issues = Counter()
            for r in rows:
                issues.update(r["issues"])
            totals = {k:sum(r[k] for r in rows) for k in ("timed_sends","successful_http",
                "timed_verified_receipts","whole_room_covered","timed_out_of_order_peers")}
            resources = {k:(round(median(r[k] for r in rows),3) if rows else None) for k in ("median_rss_mib",
                "app_cpu_ms_per_send","driver_cpu_ms_per_send","sql_calls_per_send","sql_exec_ms_per_send")}
            quantiles = {}
            for metric in ("ack_ms","first_ms","last_ms","spread_ms"):
                obs = [x for _,s in subset for x in s[metric]]
                quantiles[metric] = {str(q):percentile(obs,q) for q in (.50,.95,.99)}
            groups.append(dict(peers=n,arm=arm,setup_failures=len(planned)-len(rows),
                correct_rounds=sum(r["correct"] for r in rows),
                schedule_valid_rounds=sum(r["schedule_ok"] for r in rows),
                fully_valid_rounds=sum(r["correct"] and r["schedule_ok"] for r in rows),
                issues=issues, totals=totals, quantiles=quantiles, median_resources=resources))
    print(json.dumps(dict(groups=groups, rounds=[r for r,_ in results]), indent=2))


if __name__ == "__main__":
    main()
