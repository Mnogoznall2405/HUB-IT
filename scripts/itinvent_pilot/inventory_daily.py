"""Scheduled Windows backup of the inventory database only. Publish after verification."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import msvcrt
import os
from pathlib import Path
import shutil
import subprocess as sp
import sys

from dotenv import dotenv_values
import psycopg
import win32crypt
import win32security
import win32wnet

from network_backup import checksum, decrypt, encrypt, require

BASE = Path(__file__).resolve().parent
DATABASE = "hubit_inventory"
USER = "hubit_inventory_backup"
SCHEMAS = ("legacy_source", "snapshot_read", "pilot_import", "pilot_ops")


def log(message):
    with (BASE / "inventory-status.log").open("a", encoding="utf-8") as file:
        print(datetime.now(timezone.utc).isoformat(), message, file=file)
    print(message, flush=True)


def private(path):
    sec = win32security.GetFileSecurity(str(path), win32security.DACL_SECURITY_INFORMATION)
    acl = sec.GetSecurityDescriptorDacl()
    require(acl is not None and acl.GetAceCount() == 2 and
            {win32security.ConvertSidToStringSid(acl.GetAce(i)[2]) for i in (0, 1)}
            == {"S-1-5-18", "S-1-5-32-544"} and
            all(acl.GetAce(i)[0][0] == win32security.ACCESS_ALLOWED_ACE_TYPE for i in (0, 1)),
            "unexpected profile permissions")


def storage(config):
    settings = dotenv_values(config["storage_profile"], interpolate=False)
    share = config["share"]
    require(share.startswith("\\\\") and settings["HUBIT_STORAGE_UNC"].rstrip("\\") == share,
            "unexpected NAS")
    dest = Path(share) / "project-backups"
    if not dest.is_dir():
        user = settings["HUBIT_STORAGE_USERNAME"].strip()
        if "\\" not in user and "@" not in user:
            user = share.split("\\")[2] + "\\" + user
        win32wnet.WNetAddConnection2(1, None, share, None, user, settings["HUBIT_STORAGE_PASSWORD"], 4)
    require((dest / "db06-daily").is_dir(), "NAS unavailable")
    return dest / "db06-inventory-daily"


def profile(config):
    protected = BASE / "inventory.dpapi"
    private(protected)
    password = win32crypt.CryptUnprotectData(protected.read_bytes(), None, None, None, 1)[1].decode()
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("PG")}
    env.update(PGHOST=config["host"], PGPORT="5432", PGDATABASE=DATABASE, PGUSER=USER,
               PGCONNECT_TIMEOUT="10", PGPASSWORD=password, PGSSLMODE="require",
               PGAPPNAME="hubit-inventory-backup", PGOPTIONS="-c default_transaction_read_only=on")
    with psycopg.connect(host=config["host"], port=5432, dbname=DATABASE, user=USER, password=password,
                         connect_timeout=10, sslmode="require", options=env["PGOPTIONS"]) as db:
        state = db.execute("""SELECT current_setting('transaction_read_only'),pg_is_in_recovery(),
            has_table_privilege('pilot_import.items','UPDATE'),count(DISTINCT db_id)
            FROM pilot_import.items""").fetchone()
        require(db.pgconn.ssl_in_use and state == ("on", False, False, 4), "unsafe database profile")
        names = {s+"."+t for s, t in db.execute("""SELECT schemaname,tablename FROM pg_tables
            WHERE schemaname=ANY(%s)""", (list(SCHEMAS),))}
        require(len(names) >= 112 and {"legacy_source.files", "legacy_source.owners",
                "pilot_import.item_records", "pilot_ops.operations"} <= names, "schema mismatch")
    return env, names


def check(folder, record, cms, cert, recovery):
    digest = hashlib.sha256()
    count = 0
    restore = str(BASE / "pgsql" / "pg_restore.exe")
    with sp.Popen([restore, "--exit-on-error", "--file=NUL"], stdin=sp.PIPE,
                  stdout=sp.DEVNULL, stderr=sp.DEVNULL) as reader:
        with reader.stdin:
            for i, block in enumerate(decrypt(cms, cert, recovery, folder, record["parts"])):
                if i == 0:
                    toc = sp.run([restore, "--list"], input=block, stdout=sp.PIPE,
                                 stderr=sp.DEVNULL, timeout=90, check=True).stdout
                    lines = toc.decode("utf-8").splitlines()
                    actual = {".".join(row.split(" TABLE DATA ", 1)[1].split()[:2])
                              for row in lines if " TABLE DATA " in row and not row.startswith(";")}
                    require(actual == set(record["tables"]) and
                            any("dbname: " + DATABASE in row for row in lines), "incomplete dump")
                digest.update(block)
                count += len(block)
                require(reader.stdin.write(block) == len(block), "restore input incomplete")
        require(reader.wait(timeout=300) == 0, "restore stream rejected")
    require(count == record["bytes"] and digest.hexdigest() == record["sha256"], "dump hash mismatch")


def main(probe=False):
    private(BASE)
    config = json.loads((BASE / "inventory-settings.json").read_text(encoding="utf-8-sig"))
    dest = storage(config)
    env, tables = profile(config)
    cert = Path(config["recovery"]) / "recovery.crt"
    recovery = cert.with_suffix(".key")
    require(recovery.is_file() and checksum(cert) == config["certificate_sha256"], "recovery mismatch")
    require(shutil.disk_usage(dest.parent).free > 16 * 1024**3, "NAS space low")
    if probe:
        log(f"PROBE OK tables={len(tables)}")
        return
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    folder = dest / stamp
    blocks = folder / "blocks"
    blocks.mkdir(parents=True, exist_ok=False)
    cms = [str(BASE / "cms" / "openssl.exe"), "cms", "-binary"]
    dump = [str(BASE / "pgsql" / "pg_dump.exe"), "-w", "-Fc", "--compress=2",
            "--lock-wait-timeout=8s", "--strict-names", *["--schema="+s for s in SCHEMAS]]
    log("START " + stamp)
    length, digest, parts = encrypt(dump, cms, cert, blocks, source_env=env)
    record = dict(id=stamp, database=DATABASE, tables=sorted(tables), bytes=length,
                  sha256=digest, parts=parts)
    log(f"CHECK {stamp} blocks={len(parts)} bytes={length}")
    check(blocks, record, cms, cert, recovery)
    record.update(verified_utc=datetime.now(timezone.utc).isoformat(), full_read=True)
    pending = folder / "verified.json.part"
    marker = folder / "verified.json"
    with pending.open("x", encoding="utf-8") as file:
        json.dump(record, file, indent=2)
        file.flush()
        os.fsync(file.fileno())
    pending.rename(marker)
    require(json.loads(marker.read_text(encoding="utf-8")) == record, "marker mismatch")
    with (BASE / ("inventory-"+stamp+".json")).open("xb") as file:
        file.write(marker.read_bytes())
    log(f"PASS {stamp} marker={checksum(marker)}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--probe", action="store_true")
    args = parser.parse_args()
    try:
        with (BASE / "inventory.lock").open("a+b") as lock:
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            main(args.probe)
    except Exception as exc:
        import traceback
        frame = traceback.extract_tb(exc.__traceback__)[-1]
        log("FAILED " + type(exc).__name__ + " " + Path(frame.filename).name + ":" +
            str(frame.lineno) + " " + str(getattr(exc, "sqlstate", "")))
        sys.exit(1)
