"""Offline Windows x64 rehearsal. Read MSI streams, never start an installer or an agent."""
import ctypes
import hashlib
import io
import os
import struct
import subprocess
import sys
import tempfile
from contextlib import ExitStack
from pathlib import Path


PYTHON = "e027e713c837154e4569fccbcd4b6e600ed8ef380b743c71623f05e1fc197ba4"
REINSTALL = "82daf1671ba841c139139cefc49953f5988d38dd3671468e4f8467784dcc5a14"
GATE = "f6b0d1a3bb0f2f9b2fca9cf52eb9795bb92b1d53a90cec8a8bd0f77754f830ca"
CORE = "13ce6ddc687bd088d7e49b5b544de0d37b6a9d2c7ccd37c327ab761040117732"
HERE = Path(__file__).resolve().parent
SYSTEM = Path(os.environ["SystemRoot"]) / "System32"


def stream(package, name):
    api = ctypes.WinDLL("msi.dll", winmode=0x800)
    with ExitStack() as stack:
        def opened(call, *args):
            handle = ctypes.c_uint()
            assert call(*args, ctypes.byref(handle)) == 0
            stack.callback(api.MsiCloseHandle, handle)
            return handle

        db = opened(api.MsiOpenDatabaseW, str(package), None)
        view = opened(api.MsiDatabaseOpenViewW, db, f"SELECT `Data` FROM `_Streams` WHERE `Name`='{name}'")
        assert api.MsiViewExecute(view, 0) == 0
        record = opened(api.MsiViewFetch, view)
        result = bytearray()
        chunk = ctypes.create_string_buffer(65536)
        while True:
            size = ctypes.c_uint(len(chunk))
            assert api.MsiRecordReadStream(record, 1, chunk, ctypes.byref(size)) == 0
            if not size.value:
                return result
            result.extend(chunk.raw[:size.value])


def pinned_copy(packages, work, name, pin):
    source = packages / name
    data = source.read_bytes()
    if hashlib.sha256(data).hexdigest() != pin:
        raise ValueError(f"Unexpected MSI digest: {name}")
    # MSI and CAB readers must see the exact bytes that passed validation.
    target = work / name
    with target.open("xb") as output:
        output.write(data)
    return target


def extract(package, root, base, cabinet):
    import msilib  # Python 3.12 on Windows
    db = msilib.OpenDatabase(str(package), msilib.MSIDBOPEN_READONLY)

    def table(name, *cols):
        fields = ",".join(f"`{c}`" for c in cols)
        view = db.OpenView(f"SELECT {fields} FROM `{name}`")
        view.Execute(None)
        try:
            while row := view.Fetch():
                yield tuple(row.GetString(i + 1) for i in range(len(cols)))
        finally:
            view.Close()

    dirs = {k: (p, n.split("|")[-1]) for k, p, n in table("Directory", "Directory", "Directory_Parent", "DefaultDir")}
    components = dict(table("Component", "Component", "Directory_"))
    entries = sorted(table("File", "File", "Component_", "FileName", "FileSize", "Sequence"),
                     key=lambda r: int(r[-1]))
    assert list(table("Media", "Cabinet", "LastSequence")) == [("#" + cabinet, str(len(entries)))]
    cab = root.parent / cabinet
    cab.write_bytes(stream(package, cabinet))
    # Two Python cabinet IDs differ only in case. Never extract flat on NTFS.
    tar = str(SYSTEM / "tar.exe")
    names = subprocess.check_output([tar, "-tf", str(cab)]).decode("ascii").splitlines()
    assert names == [r[0] for r in entries], "CAB and MSI order differ"
    if cabinet == "distfiles":
        contents = io.BytesIO(subprocess.check_output([tar, "-xOf", str(cab)]))
    else:
        # Windows bsdtar can list but cannot decode this WiX LZX stream.
        expanded = root.parent / "expanded"
        expanded.mkdir()
        subprocess.run([str(SYSTEM / "expand.exe"), "-F:*", str(cab), str(expanded)],
                       check=True, capture_output=True)
        contents = io.BytesIO(b"".join((expanded / name).read_bytes() for name in names))
    manifest = {}
    for _, component, filename, size, _ in entries:
        parts = [filename.split("|")[-1]]
        directory = components[component]
        while directory != base:
            directory, name = dirs[directory]
            parts.append(name)
        path = root.joinpath(*reversed(parts))
        assert path.resolve().is_relative_to(root) and not path.exists()
        path.parent.mkdir(parents=True, exist_ok=True)
        data = contents.read(int(size))
        assert len(data) == int(size)
        path.write_bytes(data)
        manifest[path.relative_to(root)] = hashlib.sha256(data).digest()
    assert not contents.read(1)
    return manifest


def read_core(exe):
    # The pinned .NET 8 single-file payload stores the core assembly uncompressed.
    raw = exe.read_bytes()
    signature = bytes.fromhex("8b1202b96a612038727b930214d7a03213f5b9e6efae3318ee3b2dce24b36aae")
    bundle = io.BytesIO(raw)
    bundle.seek(struct.unpack_from("<Q", raw, raw.index(signature) - 8)[0])
    major, _, count = struct.unpack("<III", bundle.read(12))
    assert major == 6

    def text():
        length = 0
        for shift in range(0, 35, 7):
            b = bundle.read(1)[0]
            length |= (b & 127) << shift
            if b < 128:
                return bundle.read(length).decode()
        raise ValueError("Invalid bundle entry")

    text()
    bundle.read(40)
    for _ in range(count):
        offset, size, compressed, _ = struct.unpack("<qqqB", bundle.read(25))
        if text() == "Hub.Agent.Core.dll":
            core = raw[offset:offset + size]
            assert not compressed and hashlib.sha256(core).hexdigest() == CORE
            return core
    raise ValueError("Missing agent core")


def main(packages, work):
    python = pinned_copy(packages, work, "HUB-IT Agent-1.4.26-win64.msi", PYTHON)
    target = pinned_copy(packages, work, "HUB-IT-Agent-Reinstall-1.4.58-win64.msi", REINSTALL)
    old = extract(python, work / "program", "TARGETDIR", "distfiles")
    new = extract(target, work / "new", "agentfolder", "cab1.cab")
    assert len(old) == 557 and len(new) == 2
    assert old[Path("ITInventAgent.exe")].hex() == "b08a20ca1303488ee740288c3ea6cb33b39710b606480f436e967c9351b923e5"
    binary = stream(target, "Binary.Gate")
    assert hashlib.sha256(binary).hexdigest() == GATE
    (work / "Gate.exe").write_bytes(binary)
    (work / "Hub.Agent.Core.dll").write_bytes(read_core(work / "new/ITInventAgent.exe"))
    print("Verified Python and C# payloads, Reinstall gate and embedded agent core", flush=True)
    action = [str(SYSTEM / "WindowsPowerShell/v1.0/powershell.exe"), "-NonInteractive",
              "-NoProfile", "-File", str(HERE / "check-reinstall.ps1"), str(work)]

    def gate_check(stage):
        # Do not inherit PowerShell 7's module search path in Windows PowerShell.
        env = dict(os.environ)
        env["PSModulePath"] = str(SYSTEM / "WindowsPowerShell/v1.0/Modules")
        subprocess.run([*action, stage], check=True, env=env)

    gate_check("before")
    # Model only MSI-owned file moves in the fixture. Preserve the entire Python
    # tree so we can compare the simulated rollback byte for byte.
    program = work / "program"
    python_tree = work / "python-original"
    program.rename(python_tree)
    program.mkdir()
    try:
        gate_check("empty")
        for name in new:
            (work / "new" / name).rename(program / name)
        gate_check("installed")
        pwsh = Path(os.environ["ProgramFiles"]) / "PowerShell/7/pwsh.exe"
        subprocess.run([str(pwsh), "-NonInteractive", "-NoProfile", "-File",
                        str(HERE / "check-startup.ps1"), str(work)], check=True)
    finally:
        program.rename(work / "simulated-target")
        python_tree.rename(program)
    assert old == {p.relative_to(program): hashlib.sha256(p.read_bytes()).digest()
                   for p in program.rglob("*") if p.is_file()}
    gate_check("restored")
    print("Rehearsal passed: 557 original files intact. No live MSI or Task Scheduler actions.")


if __name__ == "__main__":
    if (sys.platform != "win32" or sys.version_info[:2] != (3, 12) or sys.maxsize <= 2**32
            or not __debug__ or not sys.flags.isolated or len(sys.argv) != 2):
        sys.exit("Use elevated Python 3.12 -I -B replay_reinstall.py <packages>")
    if not ctypes.windll.shell32.IsUserAnAdmin():
        sys.exit("Requires an elevated shell to create the isolated SYSTEM/Administrators test ACL")
    artifacts = HERE.parents[2] / "artifacts"
    artifacts.mkdir(exist_ok=True)
    if artifacts.is_symlink() or artifacts.is_junction():
        sys.exit("A local artifacts directory is required")
    with tempfile.TemporaryDirectory(prefix="replay-", dir=artifacts) as temp:
        acl = [str(SYSTEM / "icacls.exe"), temp]
        subprocess.run([*acl, "/setowner", "*S-1-5-32-544"], check=True)
        subprocess.run([*acl, "/inheritance:r", "/grant:r", "*S-1-5-18:(OI)(CI)F",
                        "*S-1-5-32-544:(OI)(CI)F"], check=True)
        main(Path(sys.argv[1]).resolve(strict=True), Path(temp))
