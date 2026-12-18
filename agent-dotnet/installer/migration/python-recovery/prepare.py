"""Stage a fresh, pinned Python 3.12 recovery MSI input without reading deployment configuration."""
import hashlib
import json
import py_compile
import shutil
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]
ART = ROOT / 'agent-dotnet/artifacts'
BUILD = ART / 'python-recovery-1437'
SOURCE = ROOT / 'build/agent-1.4.26'
PINS = ART / 'fleet-1431/pilot-review-20261213-0002/bridge/auto-src/migration/Python1426.tsv'
SKIP = {'ITInventAgentMsiHelper.exe', 'ITInventScanAgent.exe', 'scripts/install_agent_task.ps1',
        'scripts/uninstall_agent_task.ps1', 'scripts/uninstall_probe_task.ps1'}


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def bytecode(source, name):
    dest = BUILD / 'tmp' / (source.stem + '.pyc')
    py_compile.compile(str(source), cfile=str(dest), dfile=name, doraise=True, optimize=0,
                       invalidation_mode=py_compile.PycInvalidationMode.CHECKED_HASH)
    return dest.read_bytes()


def package_python(payload):
    main = bytecode(ROOT / 'agent.py', 'agent.py')
    updates = {'agent.pyc': main, '__main__itinventagent.pyc': bytecode(HERE / 'recovery_main.py', 'recovery_main.py'),
               'agent_inventory_recovery.pyc': bytecode(ROOT / 'agent_inventory_recovery.py', 'agent_inventory_recovery.py')}
    (payload / 'lib/itinvent_agent/agent.pyc').write_bytes(main)
    exclude = {'__main__itinventagentmsihelper.pyc','__init__itinventagentmsihelper.pyc',
               '__main__itinventscanagent.pyc','__init__itinventscanagent.pyc'}
    with ZipFile(SOURCE / 'lib/library.zip') as z, ZipFile(payload / 'lib/library.zip','x') as out:
        for n in z.namelist():
            if n not in exclude and n not in updates:
                out.writestr(z.getinfo(n), z.read(n))
        for n, content in updates.items():
            out.writestr(ZipInfo(n), content, compress_type=ZIP_DEFLATED)
    with ZipFile(payload / 'lib/library.zip') as archive:
        assert archive.testzip() is None and set(updates) <= set(archive.namelist())
        assert not exclude.intersection(archive.namelist())
        assert len(archive.namelist()) == len(set(archive.namelist()))


def wix(files):
    top = ET.Element('Wix', xmlns='http://wixtoolset.org/schemas/v4/wxs')
    fragment = ET.SubElement(top, 'Fragment')
    directory = ET.SubElement(fragment, 'DirectoryRef', Id='RecoveryFolder')
    group = ET.SubElement(fragment,'ComponentGroup', Id='RecoveryPayload')
    folders = {Path('.'):directory}
    for number, path in enumerate(files):
        for folder in reversed(path.parents):
            if folder not in folders:
                folders[folder] = ET.SubElement(folders[folder.parent], 'Directory', Id=f'D{len(folders)}', Name=folder.name)
        component = ET.SubElement(folders[path.parent], 'Component', Id=f'C{number}', Bitness='always64', Guid='*')
        ET.SubElement(component,'File', Id=f'F{number}', Name=path.name, Source=str(BUILD/'payload'/path), KeyPath='yes')
        ET.SubElement(group,'ComponentRef', Id=f'C{number}')
    ET.indent(top)
    ET.ElementTree(top).write(BUILD/'Payload.wxs', encoding='utf-8', xml_declaration=True)


def main():
    if not __debug__ or sys.version_info[:2] != (3,12) or sys.platform != 'win32' or not sys.flags.isolated:
        raise SystemExit('Use isolated Windows CPython 3.12 with assertions')
    assert digest(PINS)=='fd85a450c1ec270227494f5a28362412b126b4d66d4b70352ad9858ed6ede52c'
    assert digest(ROOT/'agent.py')==digest(ROOT/'agent/src/itinvent_agent/agent.py')=='f6f5f725e673348220a7e47198098763bc0f23774e2717821b72938a7b358cad'
    assert digest(ROOT/'agent_inventory_recovery.py')=='b8f98c3c3580f7d8bbbdf64e5b9f821a9643d56646da7e5bdfa98fdf4da38647'
    pins = {Path(n):h.lower() for h,n in (line.split('\t') for line in PINS.read_text('utf8').splitlines())}
    assert len(pins)==557 and SKIP <= {p.as_posix() for p in pins}
    assert all(digest(SOURCE/p)==h for p,h in pins.items())
    for name in ('payload','tmp','home','feed','msi','obj'):
        (BUILD/name).mkdir()
    payload=BUILD/'payload'
    files=sorted((p for p in pins if p.as_posix() not in SKIP), key=lambda p:p.as_posix())
    for path in files:
        if path.as_posix()=='lib/library.zip':
            continue
        dest=payload/path
        dest.parent.mkdir(parents=True,exist_ok=True)
        shutil.copyfile(SOURCE/path,dest)
    package_python(payload)
    wix(files)
    (BUILD/'manifest.json').write_text(json.dumps({f'F{i}':{'path':p.as_posix(),'sha256':digest(payload/p)} for i,p in enumerate(files)},indent=2))
    for f in ('Recovery.wixproj','Recovery.wxs'):
        shutil.copyfile(HERE/f,BUILD/f)
    shutil.copyfile(ART/'fleet-1437/NuGet.Config',BUILD/'NuGet.Config')
    print('staged', len(files), 'files')


if __name__ == '__main__':
    main()