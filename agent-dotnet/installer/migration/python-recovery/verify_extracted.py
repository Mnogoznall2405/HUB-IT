"""Check the extracted program without starting a recovery or any external services."""
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

from prepare import ART, BUILD, digest


IMPORT_ARCHIVE = '''
import sys
import zipimport
from pathlib import Path
archive = Path(__file__).resolve().parents[1] / 'extracted/lib/library.zip'
loader = zipimport.zipimporter(str(archive))
for name in ('agent_inventory_recovery', 'agent'):
    module = loader.load_module(name)
    assert Path(module.__file__).parent == archive
    assert module is sys.modules[name]
assert sys.modules['agent'].RecoveryIdentity is sys.modules['agent_inventory_recovery'].RecoveryIdentity
'''


def check():
    assert sys.flags.isolated and __debug__
    manifest = json.loads((BUILD/'manifest.json').read_bytes())
    tree = BUILD/'extracted'
    assert (BUILD/'verified.json').is_file()
    def pristine():
        assert {p.relative_to(tree).as_posix() for p in tree.rglob('*') if p.is_file()} == {e['path'] for e in manifest.values()}
        assert all(digest(tree/e['path']) == e['sha256'] for e in manifest.values())
    pristine()
    lab = BUILD/'checks'
    lab.mkdir()
    env = {k:v for k,v in os.environ.items() if k.upper() in {'SYSTEMROOT','WINDIR','PATH','PATHEXT','COMSPEC','OS','NUMBER_OF_PROCESSORS','PROCESSOR_ARCHITECTURE','SYSTEMDRIVE'}}
    env.update(ProgramFiles=str(lab/'programs'), ProgramData=str(lab/'data'),TEMP=str(BUILD/'tmp'),TMP=str(BUILD/'tmp'),HOME=str(lab),APPDATA=str(lab),USERPROFILE=str(lab),LOCALAPPDATA=str(lab),NO_PROXY='*',PYTHON_DOTENV_DISABLED='1',PYTHONDONTWRITEBYTECODE='1')
    exe = tree/'ITInventAgent.exe'
    results = []
    for args, expected in [(['--verify-package'],0), ([],2), (['--once'],2), (['--recover-inventory','--check'],2), (['--recover-inventory'],4)]:
        proc = subprocess.run([str(exe),*args], cwd=lab, env=env, capture_output=True, timeout=18)
        assert proc.returncode == expected, (args,proc.returncode,proc.stderr[-300:])
        results.append([args,proc.returncode])
    assert not (lab/'data/HUB-IT').exists()
    pristine()
    print('Extracted executable checks:',results,flush=True)
    base=ART/'recovery-identity-1437/cross'
    root=lab/'server-final'
    root.mkdir();(root/'tmp').mkdir();(root/'data').mkdir()
    for f in (base/'server-final').rglob('*'):
        rel=f.relative_to(base/'server-final')
        if not f.is_file() or any(p in rel.parts for p in ('tmp','__pycache__','data','.pytest_runtime')):continue
        if f.suffix not in ('.py','.ini','.yaml') and rel.parts[0]!='sample':continue
        if rel.as_posix() in ('agent.py','agent_inventory_recovery.py') or f.name=='.env':continue
        target=root/rel;target.parent.mkdir(exist_ok=True,parents=True);shutil.copyfile(f,target)
    runner=(base/'run.py').read_text('utf8')
    runner=runner.replace('raise SystemExit(pytest.main',IMPORT_ARCHIVE+'\nraise SystemExit(pytest.main')
    assert IMPORT_ARCHIVE in runner
    (lab/'run.py').write_text(runner,encoding='utf8')
    proc=subprocess.run([sys.executable,'-I','-B',str(lab/'run.py'),'tests/test_agent_inventory_recovery.py','tests/test_queue_cross.py'],env=env,cwd=lab,timeout=160,capture_output=True)
    (lab/'pytest.log').write_bytes(proc.stdout+proc.stderr)
    assert proc.returncode==0 and b'Sandbox guard events: []' in proc.stdout, (proc.returncode,proc.stdout[-1200:],proc.stderr[-600:])
    print(proc.stdout[-350:].decode(errors='replace'))
    pristine()
    archived=ART/'fleet-1437/server'
    sys.path.insert(0,str(archived))
    from scan_server.agent_package import resolve_agent_package
    msi=BUILD/'msi/HUB-IT-Agent-PythonRecovery-1437-to-1426-win64.msi'
    try:
        resolve_agent_package(package_path=str(msi))
    except ValueError as exc:
        assert 'Maintenance-only MSI' in str(exc)
    else:
        raise AssertionError('General channel should not accept recovery')
    print('Maintenance-only marker respected')
    (lab/'result.json').write_text(json.dumps(dict(exe=results,shared_feed_blocked=True,extracted_unchanged=True,installer=False),indent=2))


if __name__=='__main__':
    check()