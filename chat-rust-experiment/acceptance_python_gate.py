"""Run the repository's Python chat gate + E2E on disposable copied sources only."""
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
from pathlib import Path


def child():
    lab=Path.cwd().resolve()
    assert lab.name.startswith("group-ab-pytest-") and not (lab/".env").exists()
    sys.path[:0]=[str(lab),str(lab/"WEB-itinvent"),str(lab/"tests")]
    def guard(event,args):
        if event=="socket.connect" and sys._getframe(1).f_code is not socket.socketpair.__code__:
            raise PermissionError("external sockets unavailable in acceptance fixture")
        if event=="open" and isinstance(args[0],(bytes,str)):
            path=Path(os.fsdecode(args[0]))
            if path.name==".env" and not path.resolve().is_relative_to(lab):
                raise PermissionError("repository dotenv is not part of the acceptance fixture")
            if args[2] & (os.O_WRONLY|os.O_TRUNC|os.O_RDWR|os.O_APPEND|os.O_CREAT):
                if not path.resolve().is_relative_to(lab) and path.name.lower()!="nul":
                    raise PermissionError("write outside acceptance fixture")
    sys.addaudithook(guard)
    import pyodbc
    import pytest
    def no_sql_server(*args,**kwargs):
        raise RuntimeError("SQL Server not used in this fixture")
    pyodbc.connect=no_sql_server
    files=json.loads((lab/"selected.json").read_text("utf-8"))
    return pytest.main(["-c",str(lab/"acceptance.ini"),"--confcutdir",str(lab),"--continue-on-collection-errors","-q","--tb=short",
                        "-p","no:cacheprovider","-p","pytest_asyncio.plugin",
                        "--log-file",str(lab/"pytest-events.log"),"--junitxml=reference.xml",*files])


def main():
    if sys.argv[1:]==["--child"]:
        return child()
    sys.path.insert(0,str(Path(__file__).resolve().parent))
    import group_ab as kit
    lab=Path(tempfile.mkdtemp(dir=kit.REPO/".codex_tmp",prefix="group-ab-pytest-"))
    kit.copy_sources(lab)
    gate=(kit.REPO/"scripts/pytest-chat-backend-gate.ps1").read_text("utf-8-sig")
    selected=re.findall(r"(?:WEB-itinvent/backend/)?tests/\w+\.py",gate)
    assert selected and len(selected)==len(set(selected))
    selected.extend("tests/"+x for x in ("test_e2e_chat_flow.py","test_e2e_chat_groups.py",
        "test_e2e_chat_delivery_recovery.py","test_e2e_chat_reader_compatibility.py"))
    (lab/"tests").mkdir()
    for name in ["tests/conftest.py",*selected]:
        if not (lab/name).exists():
            shutil.copyfile(kit.REPO/name,lab/name)
    (lab/"selected.json").write_text(json.dumps(selected),encoding="utf-8")
    (lab/"acceptance.ini").write_text("[pytest]\nasyncio_mode = auto\n",encoding="ascii")
    (lab/"tmp").mkdir()
    env=dict(kit.system_env(),PYTHON_DOTENV_DISABLED="1",PYTEST_DISABLE_PLUGIN_AUTOLOAD="1",
             APP_ENV="test",JWT_SECRET_KEY=os.urandom(32).hex(),TEMP=str(lab/"tmp"),TMP=str(lab/"tmp"),
             HYPOTHESIS_STORAGE_DIRECTORY=str(lab/"hypothesis"))
    print("Lab:",lab,flush=True)
    if sys.argv[1:]==["--fast"]:
        from fast_matrix import patch_fixture
        patch_fixture(lab)
    elif sys.argv[1:]:
        raise ValueError("expected no arguments or --fast")
    with (lab/"pytest.log").open("wb") as f:
        p=subprocess.run([sys.executable,"-I","-B",Path(__file__).resolve(),"--child"],cwd=lab,env=env,
                         stdout=f,stderr=subprocess.STDOUT)
    print("Exit",p.returncode,"evidence",lab/"reference.xml")
    return p.returncode


if __name__=="__main__":
    sys.exit(main())
