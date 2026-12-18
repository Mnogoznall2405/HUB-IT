"""Exercise the packed maintenance preflight, without running an installer, WMI or a task."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import types
import zipimport
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


ART = Path(__file__).resolve().parents[3] / 'artifacts'
LAB = ART / 'python-recovery-1437'
SAMPLE = ART / 'recovery-identity-1437/cross/server-final/sample'


def trial(root):
    assert root.parent == LAB / 'tmp' and root.name.startswith('start-')
    os.environ['ProgramFiles'] = str(root/'PF')
    os.environ['ProgramData'] = str(root/'PD')
    base = root/'PF/HUB-IT'
    csharp = base/'Agent/ITInventAgent.exe'
    marker = root/'PD/HUB-IT/AgentUpgrade/pending_update.json'
    data = root/'PD/HUB-IT/Agent'
    record = data/'inventory_identity.json'
    original = record.read_bytes()
    sample = json.loads((SAMPLE/'runtime.json').read_bytes())
    archive = LAB/'extracted/lib/library.zip'
    sys.path.insert(0, str(archive))
    loader = zipimport.zipimporter(str(archive))
    wrapper = loader.load_module('__main__itinventagent')
    agent = wrapper.agent
    assert Path(agent.__file__).parent == archive
    assert Path(agent.agent_installer.__file__).parent == archive
    assert Path(wrapper.agent_inventory_recovery.__file__).parent == archive
    action = SimpleNamespace(Type=0, Path=str(csharp), Arguments='')
    task = SimpleNamespace(Enabled=False, State=1, Definition=SimpleNamespace(Actions=SimpleNamespace(Count=1, Item=lambda i:action if i==1 else None)))
    folder = SimpleNamespace(GetTask=lambda name: task if name=='HUB-IT Agent' else None)
    scheduler = SimpleNamespace(Connect=lambda:None, GetFolder=lambda name:folder if name=='\\' else None)
    com = types.ModuleType('win32com')
    com.client = types.ModuleType('win32com.client')
    com.client.Dispatch=lambda kind: scheduler if kind=='Schedule.Service' else None
    processes=[]
    wmi = SimpleNamespace(WMI=lambda:SimpleNamespace(Win32_ComputerSystemProduct=lambda:[SimpleNamespace(UUID='00112233-4455-6677-8899-aabbccddeeff')]))
    args=['--recover-inventory','--once']
    with patch.dict(sys.modules,{'win32com':com,'win32com.client':com.client}), patch.object(agent.psutil,'process_iter',lambda:processes), patch.object(sys,'executable',str(base/'PythonRecovery1437/ITInventAgent.exe')), patch.object(agent,'main',return_value=42) as dispatch:
        assert wrapper.ready()
        task.Enabled=True
        assert wrapper.main(args)==4
        task.Enabled=False;task.State=4
        assert wrapper.main(args)==4
        task.State=1;action.Arguments='--unexpected'
        assert wrapper.main(args)==4
        action.Arguments='';action.Path=str(base/'wrong.exe')
        assert wrapper.main(args)==4
        action.Path=str(csharp)
        processes.append(SimpleNamespace(pid=-1,name=lambda:'ITInventAgent.exe'))
        assert wrapper.main(args)==4
        processes.clear()
        with marker.open('x', encoding='ascii') as out:
            out.write('{}')
        assert wrapper.main(args)==4
        marker.unlink()
        dispatch.assert_not_called()
        assert wrapper.main(args)==42
        dispatch.assert_called_once_with(args)
    recovery=agent.RecoveryIdentity.load(data,wmi)
    payload={'agent_runtime':{},'mac_address':'02-22-33-44-55-66'}
    recovery.apply(payload)
    assert payload['agent_runtime']['inventory_agent_id']==sample['inventory_agent_id']
    assert payload['agent_runtime']['inventory_hardware_hash']==sample['inventory_hardware_hash']
    assert payload['mac_address']=='AA-BB-CC-00-00-33' and record.read_bytes()==original


def check():
    assert sys.flags.isolated and __debug__
    with tempfile.TemporaryDirectory(dir=LAB/'tmp',prefix='start-') as tmp:
        root=Path(tmp)
        installed=root/'PF/HUB-IT/Agent';installed.mkdir(parents=True)
        shutil.copyfile(ART/'fleet-1437/publish/ITInventAgent.exe',installed/'ITInventAgent.exe')
        (root/'PD/HUB-IT/AgentUpgrade').mkdir(parents=True)
        data=root/'PD/HUB-IT/Agent';data.mkdir()
        (data/'.env').touch()
        shutil.copyfile(SAMPLE/'HUB-IT/Agent/inventory_identity.json',data/'inventory_identity.json')
        env={k:v for k,v in os.environ.items() if k.upper() in {'SYSTEMROOT','WINDIR','PATH','PATHEXT','COMSPEC','OS','NUMBER_OF_PROCESSORS','PROCESSOR_ARCHITECTURE','SYSTEMDRIVE'}}
        env.update(APPDATA=tmp,LOCALAPPDATA=tmp,USERPROFILE=tmp,HOME=tmp,TMP=tmp,TEMP=tmp,PYTHON_DOTENV_DISABLED='1')
        for index in (1,2):
            subprocess.run([sys.executable,'-I','-B',str(Path(__file__).resolve()),tmp],cwd=root,env=env,timeout=25,check=True)
            print('Synthetic preflight and identity: OK',index)


if __name__=='__main__':
    if not sys.flags.isolated or not __debug__:
        raise SystemExit(2)
    if len(sys.argv)==1:
        check()
    else:
        trial(Path(sys.argv[1]).resolve())