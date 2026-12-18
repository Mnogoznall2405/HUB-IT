"""Inspect a pinned MSI and extract only verified files. No installer actions."""
import ctypes
import json
import os
import runpy
import subprocess
import sys
import tempfile
from pathlib import Path


ART = Path(__file__).resolve().parents[3] / "artifacts"
LAB = ART / "python-recovery-1437"
MSI = LAB / "msi/HUB-IT-Agent-PythonRecovery-1437-to-1426-win64.msi"
FLEET = ART / "fleet-1437/msi/HUB-IT-Agent-Migration-1.4.37-win64.msi"
FLEET_SHA = "5238cbbe674aa97eb7a8432fe9624b2b4c154c168f6e21fe2921c31892125803"


def check(pin):
    if not __debug__ or not sys.flags.isolated or len(pin) != 64:
        raise SystemExit("Use python -I -B with the exact expected SHA256")
    lib = runpy.run_path(str(ART / "pilot-1437/tests/check_package.py"))
    api, helpers = lib["msi"], lib["helpers"]
    helpers["verify"](MSI, pin.lower())
    helpers["verify"](FLEET, FLEET_SHA)

    def read(sql):
        return lib["read"](MSI, sql)

    previous, props = (helpers["properties"](p) for p in (FLEET, MSI))
    assert props["HUB_MAINTENANCE_ONLY"] == "1" and props["HUB_PYTHON_RECOVERY"] == "1437"
    assert props["ProductVersion"] == "1.4.26" and props["UpgradeCode"] != previous["UpgradeCode"]
    assert not any("API_KEY" in k for k in props)
    assert not {"CustomAction", "ServiceInstall", "ServiceControl", "Registry", "RemoveFile", "Shortcut", "Binary"}.intersection(
        k for k, in read("SELECT `Name` FROM `_Tables`"))
    assert "RemoveExistingProducts" not in helpers["sequence"](MSI)
    upgrades = read("SELECT `ActionProperty`,`UpgradeCode`,`VersionMin`,`VersionMax`,`Attributes` FROM `Upgrade`")
    assert len(upgrades) == 5 and all(int(row[-1]) & 2 for row in upgrades)
    assert ("HUB_FLEET", previous["UpgradeCode"], "1.4.37", "1.4.37", "770") in upgrades
    api.MsiSetInternalUI(2, None)
    (condition,), = read("SELECT `Condition` FROM `LaunchCondition`")
    base = dict(Installed="", VersionNT64="1000", RollbackDisabled="", HUB_FLEET=previous["ProductCode"],
                HUB_OLDER="", HUB_NEWER="", HUB_PILOT="", HUB_OTHER_RECOVERY="")
    bad = [{"HUB_FLEET": x} for x in ("", props["ProductCode"], "{10BD8B93-F3BA-4945-8D52-8AD6F1BB935A}",
                                      "{2B9424D8-D04E-41F4-B42B-4FF3F82C36E9}",
                                      previous["ProductCode"] + ";" + props["ProductCode"])]
    bad += [{"VersionNT64": ""}] + [{k: "1"} for k in base if not base[k] and k != "Installed"]
    with helpers["session"](MSI) as evaluate:
        for case in [*bad, {}]:
            assert evaluate(condition, **(base | case)) == (not case), case
        assert evaluate(condition, **(base | {"HUB_FLEET": "", "Installed": "1"}))

    dirs = {key: (parent, name.split("|")[-1]) for key, parent, name in
            read("SELECT `Directory`,`Directory_Parent`,`DefaultDir` FROM `Directory`")}
    assert dirs["RecoveryFolder"] == ("RecoveryCompany", "PythonRecovery1437")
    assert dirs["RecoveryCompany"] == ("ProgramFiles64Folder", "HUB-IT")
    components = dict(read("SELECT `Component`,`Directory_` FROM `Component`"))
    entries = read("SELECT `File`,`Component_`,`FileName`,`FileSize` FROM `File`")
    manifest = json.loads((LAB / "manifest.json").read_bytes())
    assert len(entries) == len(components) == len(manifest) == 552
    assert {entry[0] for entry in entries} == set(manifest)
    assert read("SELECT `Cabinet`,`LastSequence` FROM `Media`") == [("#cab1.cab", "552")]
    output = LAB / "extracted"
    assert not output.exists()
    with tempfile.TemporaryDirectory(dir=LAB / "tmp") as stage:
        tmp = Path(stage)
        db = ctypes.c_uint()
        lib["check"](api.MsiOpenDatabaseW(str(MSI), None, ctypes.byref(db)))
        try:
            lib["extract"](db, "cab1.cab", tmp / "cab1.cab")
        finally:
            api.MsiCloseHandle(db)
        subprocess.run([str(Path(os.environ["SystemRoot"]) / "System32/expand.exe"), "-F:*",
                        str(tmp / "cab1.cab"), str(tmp)], check=True, capture_output=True)
        assert {p.name for p in tmp.iterdir()} == set(manifest) | {"cab1.cab"}
        tree = tmp / "verified"
        for key, component, file, size in entries:
            parts = [file.split("|")[-1]]
            parent = components[component]
            while parent != "RecoveryFolder":
                parent, name = dirs[parent]
                parts.insert(0, name)
                assert parent and len(parts) < 32
            path = Path(*parts)
            assert path.as_posix() == manifest[key]["path"] and not path.is_absolute() and ".." not in parts
            assert path.suffix.lower() not in {".ps1", ".cmd", ".bat", ".msi"} and path.name != ".env"
            assert (tmp / key).stat().st_size == int(size)
            helpers["verify"](tmp / key, manifest[key]["sha256"])
            assert lib["sha"](tmp / key) == lib["sha"](LAB / "payload" / path)
            dest = tree / path
            dest.parent.mkdir(parents=True, exist_ok=True)
            assert not dest.exists()
            (tmp / key).rename(dest)
        helpers["verify"](MSI, pin.lower())
        tree.rename(output)
    return dict(sha256=pin.lower(), product=props["ProductCode"], fleet=previous["ProductCode"],
                files=len(entries), denied=len(bad), installer_actions=False)


if __name__ == "__main__":
    result = check(sys.argv[1])
    (LAB / "verified.json").write_text(json.dumps(result, indent=2))
    print(result)
