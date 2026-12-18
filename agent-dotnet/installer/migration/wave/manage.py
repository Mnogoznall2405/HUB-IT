"""Maintenance wave coordinator. No write access to Scan, Inventory or remote PCs."""
import argparse
import hashlib
import json
import shutil
import sys
from pathlib import Path

from decision import GATE, MSI, PINS, RECOVERY, decide
from telemetry import observe


HERE = Path(__file__).resolve().parent
ART = HERE.parents[2] / "artifacts"
FLEET = ART / "fleet-1437"
STATE = ART / "managed-wave-1437"
LIST_SHA = "4aae0efee89eca15d74ac0cfb4e10b9c71cbc2803da4efd99040e955d8a83b2b"
FILES = {
    "migration.msi": (FLEET / "msi/HUB-IT-Agent-Migration-1.4.37-win64.msi", MSI),
    "recovery.msi": (ART / "python-recovery-1437/msi/HUB-IT-Agent-PythonRecovery-1437-to-1426-win64.msi", RECOVERY),
    "MigrationGate.exe": (FLEET / "obj/Release/MigrationGate.exe", GATE),
    "Python1426.tsv": (ART / "fleet-1431/pilot-review-20261213-0002/bridge/auto-src/migration/Python1426.tsv", PINS),
}


class Hold(Exception):
    pass


def check(condition, reason):
    if not condition:
        raise Hold(reason)


def file_sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def read(path):
    check(path.stat().st_size <= 65536, "Oversized record")
    return json.loads(path.read_text("utf-8-sig"))


def save_new(path, data):
    with path.open("x", encoding="utf8") as stream:
        json.dump(data, stream, indent=2)


def targets():
    path = FLEET / "shortlist.json"
    check(file_sha(path) == LIST_SHA, "Target list changed")
    return [item["host"] for item in read(path)["review_only"]]


def capture(state, hosts, snap):
    pins = {r["host"]: {key: r[key] for key in ("anchor", "binding")} for r in snap["rows"]}
    baseline = dict(captured=snap["observed"], bindings=pins)
    report = decide(hosts, baseline, snap, {})
    check(not report["hold"] and all(v == "SOURCE_READY" for v in report["states"].values()),
          "Cannot capture an incomplete or unhealthy source wave")
    state.mkdir()
    save_new(state / "baseline.json", baseline)


def review(state, hosts, snap):
    baseline = read(state / "baseline.json")
    receipts = {}
    pending = []
    for host in hosts:
        directory = state / host
        if not directory.exists():
            continue
        # A failed or interrupted hand-off never implicitly generates a second package.
        if not (directory / "result.json").is_file():
            pending.append(host)
            continue
        ticket = read(directory / "target.json")
        result = read(directory / "result.json")
        check(ticket["host"] == host == result["host"] and result["ticket"] == file_sha(directory / "target.json"),
              "Result does not match its hand-off")
        check(ticket["observed"] <= result["started"] < ticket["expires"], "Outside maintenance window")
        receipts[host] = result
    report = decide(hosts, baseline, snap, receipts)
    if pending:
        report.update(hold="PENDING_LOCAL_RESULT", pending=pending, next_host=None, complete=False)
    report.update(observed=snap["observed"], pilot_ok=snap["pilot_ok"],
                  reasons={r["host"]: r["reasons"] for r in snap["rows"] if r["reasons"]},
                  action="read_only")
    return report


def approval(record, host, now):
    check(record["host"] == host and record["msi"] == MSI and record["recovery"] == RECOVERY,
          "Wrong target or build")
    for key in ("clone_test", "restore_test", "scan_ocr", "distribution", "snapshot", "operator"):
        check(isinstance(record.get(key), str) and record[key].strip(), "Missing evidence: " + key)
    check(type(record["from"]) is int and type(record["until"]) is int
          and record["from"] <= now < record["until"], "Not in maintenance window")


def stage(state, hosts, snap, host, record):
    report = review(state, hosts, snap)
    check(host == report["next_host"] and not report["hold"] and not report["complete"], "Not the next host")
    now = snap["observed"]
    approval(record, host, now)
    row, = (r for r in snap["rows"] if r["host"] == host)
    expires = min(record["until"], now + 720, row["scan"] + 720, row["seen"] + 720, row["full"] + 3600)
    check(expires > now, "Source telemetry expired")
    for source, expected in FILES.values():
        check(file_sha(source) == expected, "Release file mismatch")
    pin = read(state / "baseline.json")["bindings"][host]
    # mkdir is the exclusive reservation. A partial directory intentionally holds the wave.
    directory = state / host
    directory.mkdir()
    for name, (source, expected) in FILES.items():
        shutil.copyfile(source, directory / name)
        check(file_sha(directory / name) == expected, "Staging copy mismatch")
    for name in ("layout.ps1", "check-host.ps1", "install-local.ps1"):
        shutil.copyfile(HERE / name, directory / name)
    ticket = dict(host=host, observed=now, expires=expires, **pin,
                  approval=hashlib.sha256(json.dumps(record, sort_keys=True).encode()).hexdigest())
    save_new(directory / "target.json", ticket)
    return dict(action="local_files_only", host=host, expires=ticket["expires"],
                hashes={p.name: file_sha(p) for p in directory.iterdir()})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_mutually_exclusive_group()
    commands.add_argument("--capture", action="store_true", help="Freeze bindings once, without exporting packages")
    commands.add_argument("--stage", metavar="HOST", help="Prepare one approved hand-off in local storage only")
    args = parser.parse_args()
    hosts = targets()
    snap = observe(hosts, "C:/Project/Image_scan/.env")
    if args.capture:
        check(not STATE.exists(), "Baseline already exists")
        capture(STATE, hosts, snap)
    if args.stage:
        check(args.stage in hosts, "Not in this wave")
        record = read(STATE / (args.stage + ".approval.json"))
        report = stage(STATE, hosts, snap, args.stage, record)
    else:
        report = review(STATE, hosts, snap)
        report["action"] = "baseline_saved" if args.capture else "read_only"
        if report["next_host"]:
            host = report["next_host"]
            report["approval_present"] = (STATE / (host + ".approval.json")).is_file()
    print(json.dumps(report, indent=2))
    return 2 if report.get("hold") else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Hold as exc:
        sys.exit("HOLD: " + str(exc))
    except Exception as exc:
        # SQL driver messages and filesystem exceptions can contain private details.
        sys.exit("HOLD: " + type(exc).__name__)
