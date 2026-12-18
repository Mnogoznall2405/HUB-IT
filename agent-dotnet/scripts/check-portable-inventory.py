"""Check a published Windows agent's real inventory JSON with disposable portable programs."""

import argparse
import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import win32api


def main(exe):
    exe = exe.resolve(strict=True)
    if not exe.is_relative_to(Path(__file__).resolve().parents[1] / "artifacts"):
        raise ValueError("use an isolated benchmark build under agent-dotnet/artifacts")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        library = root / "PortableApps"
        package = library / "SyntheticPortable"
        info = package / "App" / "AppInfo"
        info.mkdir(parents=True)
        (info / "appinfo.ini").write_text(
            "[Format]\nType=PortableApps.comFormat\n[Details]\nName=Fixture Writer Portable\nPublisher=Fixture\n"
            "[Version]\nPackageVersion=8.9.0.0\nDisplayVersion=8.9 ESR\n[Control]\nStart=Writer.exe\n", encoding="utf-8-sig")
        (package / "Writer.exe").touch()  # Not executable: inventory must never run the launcher.
        stale = library / "RemovedPortable" / "App" / "AppInfo"
        stale.mkdir(parents=True)
        (stale / "appinfo.ini").write_text((info / "appinfo.ini").read_text(encoding="utf-8-sig")
                                            .replace("Fixture Writer Portable", "Removed Fixture"), encoding="utf-8")

        binary = root / "Standalone.exe"
        shutil.copyfile(sys.executable, binary)
        lang, cp = win32api.GetFileVersionInfo(str(binary), r"\VarFileInfo\Translation")[0]
        prefix = rf"\StringFileInfo\{lang:04x}{cp:04x}"
        product = win32api.GetFileVersionInfo(str(binary), prefix + r"\ProductName")
        version = win32api.GetFileVersionInfo(str(binary), prefix + r"\ProductVersion")
        # A real loose EXE in the library must be found without naming it in the config.
        loose = library / "Loose.exe"
        shutil.copyfile(exe, loose)
        loose_lang, loose_cp = win32api.GetFileVersionInfo(str(loose), r"\VarFileInfo\Translation")[0]
        loose_prefix = rf"\StringFileInfo\{loose_lang:04x}{loose_cp:04x}"
        loose_name = win32api.GetFileVersionInfo(str(loose), loose_prefix + r"\ProductName")
        loose_version = win32api.GetFileVersionInfo(str(loose), loose_prefix + r"\ProductVersion")
        bad = library / "NotAnApp.exe"
        bad.write_bytes(b"not an executable")
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith(("SCAN_", "ITINV_"))}
        env.update(ITINV_PORTABLE_SOFTWARE_PATHS=";".join(map(str, (library, binary, package, bad))),
                   ITINV_AGENT_API_KEY=secrets.token_hex(32), SCAN_AGENT_API_KEY=secrets.token_hex(32),
                   ITINV_SCAN_ENABLED="0", ITINV_REBOOT_REMINDER_ENABLED="0",
                   ITINV_OUTLOOK_SEARCH_ROOTS=str(root / "empty"), ITINV_AGENT_SERVER_URL="http://127.0.0.1:1")
        out = root / "report.json"
        subprocess.run([str(exe), "--dry-run", "--force-software", "--skip-profiles", "--skip-outlook",
                        "--data-dir", str(root / "data"), "--out", str(out)], cwd=tmp, env=env,
                       check=True, timeout=120, stdout=subprocess.DEVNULL)
        report = json.loads(out.read_bytes())
        if "outlook" in report or "outlook" in report["agent_runtime"]["collector_ms"]:
            raise AssertionError("Outlook was not skipped")
        software = report["software_inventory"]
        portable = software["portable"]
        found = [(row["display_name"], row["display_version"]) for row in portable["items"]]
        if sorted(found) != sorted([("Fixture Writer Portable", "8.9 ESR"), (product, version),
                                   (loose_name, loose_version)]) or portable["truncated"]:
            raise ValueError("wrong portable programs, versions or duplicate count")
        if any(str(root) in value for row in portable["items"] for value in row.values()):
            raise ValueError("portable inventory contains a local path")
        if any(row["display_name"] == "Fixture Writer Portable" for row in software["items"]):
            raise ValueError("portable program counted as an installation")
        env["ITINV_SOFTWARE_INVENTORY_INTERVAL_HOURS"] = "0"
        disabled = root / "disabled.json"
        subprocess.run([str(exe), "--dry-run", "--skip-profiles", "--skip-outlook", "--data-dir", str(root / "data"),
                        "--out", str(disabled)], cwd=tmp, env=env, check=True, timeout=120, stdout=subprocess.DEVNULL)
        if "software_inventory" in json.loads(disabled.read_bytes()):
            raise ValueError("disabled software inventory still scanned")
        print("PASS: package display version, exact and loose EXE versions, deduplication, missing launcher, "
              "invalid EXE, separate installed/portable lists and disabled collection")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("agent", type=Path)
    main(parser.parse_args().agent)
