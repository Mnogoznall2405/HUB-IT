"""Separate maintenance entry point. Never start from a default or MSI invocation."""
import hashlib
import os
import sys
from pathlib import Path

import agent
import agent_inventory_recovery


def ready():
    import win32com.client

    base = Path(os.environ['ProgramFiles']) / 'HUB-IT'
    installed = base / 'Agent' / 'ITInventAgent.exe'
    if Path(sys.executable).parent != base / 'PythonRecovery1437':
        return False
    with installed.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != '435106a6c398965b3b1ec46861701489791d6db4dc3fafd5f92db35adbc7eb2e':
            return False
    scheduler = win32com.client.Dispatch('Schedule.Service')
    scheduler.Connect()
    task = scheduler.GetFolder('\\').GetTask('HUB-IT Agent')
    if task.Enabled or task.State != 1 or task.Definition.Actions.Count != 1:
        return False
    action = task.Definition.Actions.Item(1)
    if action.Type != 0 or Path(action.Path) != installed or action.Arguments:
        return False
    root = agent.PROGRAM_DATA_ROOT
    if not (root / 'Agent/.env').is_file() or (root / 'AgentUpgrade/pending_update.json').exists():
        return False
    for process in agent.psutil.process_iter():
        if process.pid == os.getpid():
            continue
        try:
            if process.name().lower() in {'itinventagent.exe', 'itinventscanagent.exe', 'itinventpdfworker.exe', 'hub.updateworker.exe', 'itinventagentmsihelper.exe'}:
                return False
        except agent.psutil.NoSuchProcess:
            continue
    return True


def main(args):
    if args == ['--verify-package']:
        # Offline import check only: no WMI queries, configuration, logs or network.
        return 0 if (getattr(sys, 'frozen', False) and agent.AGENT_VERSION == '1.4.26'
                     and agent.wmi is not None and agent.RecoveryIdentity is agent_inventory_recovery.RecoveryIdentity
                     and agent.parse_args(['--recover-inventory']).recover_inventory) else 3
    if args not in (['--recover-inventory'], ['--recover-inventory', '--once']):
        return 2
    try:
        if not ready():
            return 4
    except Exception:
        return 4
    return agent.main(args)


if __name__ == '__main__':
    raise SystemExit(main(sys.argv[1:]))