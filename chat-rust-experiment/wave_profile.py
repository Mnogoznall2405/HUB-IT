"""Compare independent four-author waves in fresh rooms on one disposable cluster."""
import argparse
import asyncio
import json
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import psycopg

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import main_live
from main_evidence import pct, summarize
from wave_gc import Collections

kit = main_live.b.kit
sha = main_live.b.f.sha
CHAT = Path("WEB-itinvent/backend/chat")
FILES = ("notification_dispatcher.py", "postgres_realtime.py", "realtime_side_effects.py",
         "event_outbox_service.py", "chat_notification_orchestrator.py")
P17_FILES = ("chat_delivery_state.py", "chat_conversation_read_store.py", "chat_serialization.py")
P19_FILES = FILES + P17_FILES + ("realtime.py", "service.py", "chat_presence_service.py")


def sql_snapshot(db):
    # Buckets only, not SQL/binds. Includes startup and readers for each pass.
    stats = {}
    for sql, calls, rows, ms, wal in db.execute("""
        SELECT query, calls, rows, total_exec_time, wal_bytes FROM pg_stat_statements
        WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database()) AND toplevel"""):
        tables = re.findall(r"\b(?:chat|app)\.([a-z_]+)\b", sql)
        op = sql.strip().split()[0].upper()
        label = " ".join((op, *dict.fromkeys(tables))) if tables else "other"
        row = stats.setdefault(label, [0, 0, 0, 0])
        for index, value in enumerate((calls, rows, ms, int(wal))):
            row[index] += value
    return stats


def analyze(case):
    rows = case["timing"][0]["waves"]
    assert len(rows) == case["offered"] + 4 and set(rows) == set(case["sequence"])
    measured = []
    for key, seq in sorted(case["sequence"].items(), key=lambda item: item[1]):
        row, = rows[key]
        if seq <= 4:
            continue
        measured.append(row)
    leaders = [row for row in measured if "snapshot" in row]
    assert leaders and all("relayed" in row and "push" in row for row in measured)
    stats = {
        "snapshots": len(leaders),
        "state_queued": pct([r["state"]["start"] - r["start"] for r in measured]),
        "state_to_refresh": pct([r["ready"] - r["state"]["end"] for r in measured]),
        "wait_previous": pct([r["snapshot"] - r["ready"] for r in leaders]),
        "relay_total": pct([sum(end - start for _, start, end in r["relay"]) for r in leaders]),
        "ready_to_done": pct([r["relayed"] - r["ready"] for r in measured]),
        "publish_count": sum(len(r["relay"]) for r in leaders),
        "before_relay": pct([min(start for _, start, _ in r["relay"]) - r["snapshot"] for r in leaders]),
        "relay_wall": pct([max(end for _, _, end in r["relay"]) - min(start for _, start, _ in r["relay"])
                           for r in leaders]),
    }
    for key in ("state", "push", "invalidate", "views", "counts"):
        sample = measured if key in ("state", "push") else leaders
        stats[key] = pct([r[key]["end"] - r[key]["start"] for r in sample])
        stats[key + "_sql"] = pct([r[key]["sql_ms"] for r in sample])
        if sample is leaders:
            stats[key + "_queued"] = pct([r[key]["start"] - r[key + "_submitted"] for r in sample])
    return stats


def run(lab, env, db, key, arm, index, *, gc_trial=False, bursts=8, files=FILES):
    config = dict(env, CHAT_LAB_WAVES="1")
    if gc_trial and arm == "B":
        config["CHAT_LAB_SPARSE_FULL_GC"] = "1"
    collections = Collections()
    collections.start_recording()
    try:
        case = asyncio.run(main_live.live(lab, config, db, kit.tokens(key, 204), True,
                                         bursts=bursts))
    finally:
        collections.stop_recording()
    case["client_gc"] = collections.snapshot()
    if env.get("CHAT_LAB_STAGE_CPU") == "1":
        with (lab / "profile.json").open("x", encoding="ascii") as output:
            json.dump(case["timing"][0]["waves"], output)
    logs = [(lab / f"server-{name}.log").read_text("utf8", errors="replace") for name in ("postgres", "reader")]
    case["publish_errors"] = sum(text.count("async publish failed") for text in logs)
    assert all("Traceback (most recent call last)" not in text for text in logs)
    print(index, arm, case["ok"], case.get("phase"), case.get("percentiles"), flush=True)
    if not case["ok"] or case["publish_errors"]:
        print("Rejected", case.get("correct"), case.get("schedule_lag_ms"), case["publish_errors"], flush=True)
        raise RuntimeError("Rejected wave run")
    stats = analyze(case)
    print({k: v["p50"] if isinstance(v, dict) else v for k, v in stats.items()}, flush=True)
    result = dict(arm=arm, case=case, stages=stats, sources={name: sha(lab / CHAT / name) for name in files})
    with (lab / f"wave-{index}.json").open("x", encoding="ascii") as output:
        json.dump(result, output)
    return result


def apply_fixture_patch(lab, name, *, reverse=False):
    assert lab.parent == (kit.REPO / ".codex_tmp").resolve() and lab.name.startswith("group-ab-waves-")
    git = shutil.which("git") or kit.REPO.parent / "tools/git-portable/cmd/git.exe"
    flags = ["--reverse"] if reverse else []
    subprocess.run([git, "-c", "core.autocrlf=false", "apply", *flags, HERE / name], cwd=lab,
                   env=dict(kit.system_env(), GIT_CEILING_DIRECTORIES=str(lab.parent)), check=True)


def main():
    assert __debug__
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--compare", action="store_true", help="Rehearse the isolated push patch in ABBA order.")
    mode.add_argument("--reverse", action="store_true", help="Repeat the push comparison in BAAB order.")
    mode.add_argument("--gc-trial", choices=("ABBA", "BAAB"),
                      help="Only vary generation 2 frequency on the writer; 256 measured messages per run.")
    mode.add_argument("--delivery-trial", choices=("ABBA", "BAAB"),
                      help="Compare the current push writer against the pre-fix copy with default GC.")
    mode.add_argument("--p17", choices=("ABBA", "BAAB"), help="Compare delivery-state and group reads.")
    mode.add_argument("--p19", choices=("ABBA", "BAAB"), help="Compare the frozen P18 sender with the current candidate.")
    mode.add_argument("--p24", choices=("ABBA", "BAAB"), help="Compare group profile projection against P23.")
    mode.add_argument("--stage-cpu", action="store_true", help="Profile worker stages; not for latency comparisons.")
    parser.add_argument("--screen", action="store_true", help="Short P19 screening, not a release measurement.")
    parser.add_argument("--sql-buckets", action="store_true", help="Report additional PG aggregates for whole passes.")
    parser.add_argument("--candidate-dir", type=Path, help="P19 only: substitute selected modules from .codex_tmp.")
    mode.add_argument("--isolate", action="store_true", help="Screen state-only S and views-only V against A and B.")
    mode.add_argument("--wait", action="store_true", help="Accept a single edited source file between lab runs.")
    args = parser.parse_args()
    if args.screen and not (args.p19 or args.p24):
        parser.error("--screen requires --p19 or --p24")
    if args.candidate_dir and (not args.p19 or not args.candidate_dir.resolve().is_relative_to((kit.REPO / ".codex_tmp").resolve())):
        parser.error("--candidate-dir requires a private P19 test directory")
    if shutil.disk_usage(kit.REPO).free <= 1100 * 1024**2:
        raise SystemExit("Not enough space for a new wave fixture")
    lab = Path(tempfile.mkdtemp(prefix="group-ab-waves-", dir=kit.REPO / ".codex_tmp"))
    print("Fixture:", lab, flush=True)
    kit.copy_sources(lab)
    main_live.b.f.push.local_preferences(lab)
    files = FILES + P17_FILES if args.p17 or args.isolate else FILES
    if args.p19:
        files = P19_FILES
    if args.p24:
        files = ("chat_presence_service.py", "chat_serialization.py", "chat_conversation_read_store.py")
    original = {name: (lab / CHAT / name).read_bytes() for name in files}
    candidate = dict(original)
    if args.p24:
        control = kit.REPO / ".codex_tmp/p24-control"
        original = {name: (control / name).read_bytes() for name in files}
        assert original != candidate
    if args.p19:
        control = kit.REPO / ".codex_tmp/p19-control"
        original = {name: (control / name).read_bytes() for name in files}
        if args.candidate_dir:
            for name in files:
                path = args.candidate_dir / name
                if path.is_file():
                    candidate[name] = path.read_bytes()
        assert original != candidate
    if args.p17 or args.isolate:
        control = kit.REPO / ".codex_tmp/p17-control"
        for name in P17_FILES:
            original[name] = (control / name).read_bytes()
        assert original != candidate
    if args.compare or args.reverse or args.gc_trial or args.delivery_trial:
        # Reconstruct the legacy control only in the disposable tree.
        apply_fixture_patch(lab, "delivery-push.patch", reverse=True)
        original = {name: (lab / CHAT / name).read_bytes() for name in FILES}
        if args.compare or args.reverse:
            apply_fixture_patch(lab, "wave-push.patch")
            candidate = {name: (lab / CHAT / name).read_bytes() for name in FILES}
        elif args.gc_trial:
            candidate = dict(original)
    key = secrets.token_hex(32)
    runs = []
    stopped_early = False

    def series(order):
        nonlocal stopped_early
        for arm in order:
            if shutil.disk_usage(lab).free <= 850 * 1024**2:
                stopped_early = True
                print("Space limit reached; retaining completed runs", flush=True)
                break
            for name in files:
                use_new = (arm == "B" or (arm == "S" and name == "chat_delivery_state.py")
                           or (arm == "V" and name != "chat_delivery_state.py"))
                source = (candidate if use_new else original)[name]
                if (lab / CHAT / name).read_bytes() != source:
                    (lab / CHAT / name).write_bytes(source)
            if args.sql_buckets:
                before = sql_snapshot(db)
            runs.append(run(lab, env, db, key, arm, len(runs), gc_trial=bool(args.gc_trial),
                            bursts=64 if args.gc_trial or args.delivery_trial or args.p17 or ((args.p19 or args.p24) and not args.screen) else 8,
                            files=files))
            if args.sql_buckets:
                runs[-1]["sql_buckets"] = {
                    name: [round(a - b, 3) for a, b in zip(values, before.get(name, [0]*4), strict=True)]
                    for name, values in sql_snapshot(db).items()
                    if values != before.get(name)
                }

    with kit.cluster(lab, statement_stats=True) as (url, pg):
        env = kit.setup_fixture(lab, url, key)
        if args.stage_cpu:
            env["CHAT_LAB_STAGE_CPU"] = "1"
        with psycopg.connect(**pg, dbname=kit.DB, autocommit=True) as db:
            assert Path(db.execute("SHOW data_directory").fetchone()[0]).resolve() == (lab / "pgdata").resolve()
            assert db.execute("SELECT to_regclass('chat.chat_conversations') IS NOT NULL").fetchone()[0]
            db.execute("CREATE EXTENSION pg_stat_statements")
            kit.seed(db, [main_live.b.a.uid()], [204])
            db.execute("""UPDATE app.sessions SET device_label='Chrome on Windows',
                          user_agent='Mozilla/5.0 (Windows NT 10.0) Chrome/132.0',ip_address='192.0.2.1',
                          idle_expires_at=last_seen_at+interval '30 minutes' WHERE user_id BETWEEN %s AND %s""",
                       (kit.FIRST, kit.FIRST + 203))
            series("ASVBBVSA" if args.isolate else args.p24 or args.p19 or args.p17 or args.gc_trial or args.delivery_trial or (
                "BAAB" if args.reverse else "ABBA" if args.compare else "A"))
            if args.wait and not stopped_early:
                for index in range(1, 5):
                    request = lab / f"request-{index}"
                    deadline = time.monotonic() + 1200
                    while not request.exists() and time.monotonic() < deadline:
                        time.sleep(1)
                    if not request.exists() or request.read_text().strip() == "stop":
                        break
                    order = request.read_text().strip()
                    assert order in {"A", "B", "ABBA", "BAAB", "BBA"}
                    candidate = {name: (kit.REPO / CHAT / name).read_bytes() for name in FILES}
                    assert sum(candidate[name] != original[name] for name in FILES) <= 1
                    series(order)
                    if stopped_early:
                        break
                    print("Completed request", index, flush=True)
    assert not (lab / "pgdata/postmaster.pid").exists()
    for row in runs:
        assert summarize(dict(cluster_stopped=True, cases=[row["case"]]))["postgres"]["accepted"]
    files = ("wave_profile.py", "wave_trace.py", "wave_gc.py", "main_live.py", "lab_python.py", "badge_matrix.py")
    with (lab / "waves.json").open("x", encoding="ascii") as output:
        json.dump(dict(cluster_stopped=True, stopped_early=stopped_early,
                       drivers={f: sha(HERE / f) for f in files}, runs=runs), output)
    print("Stopped", flush=True)
    if stopped_early:
        raise SystemExit("Incomplete wave series")


if __name__ == "__main__":
    main()
