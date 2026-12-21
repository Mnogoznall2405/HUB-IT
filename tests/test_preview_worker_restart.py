# -*- coding: utf-8 -*-
"""Isolated tests for scripts/pm2/restart-preview-worker.ps1.

Every run executes real Windows PowerShell against a copied script inside a
tmp_path fake scripts/pm2 layout. The real runtime-operations.ps1 is copied
verbatim and test stubs are appended after it, so the mocks override the
originals while the real Test-HubitProcessDescendant and
Get-HubitPythonExecutionProcesses implementations are exercised. Nothing
reaches a live PM2, WMI, or database.
"""
import os
import subprocess
import uuid
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
SOURCE_SCRIPT = REPO / "scripts" / "pm2" / "restart-preview-worker.ps1"
SOURCE_RUNTIME = REPO / "scripts" / "pm2" / "runtime-operations.ps1"
PS = Path(os.environ.get('WINDIR', 'C:/Windows')) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
pytestmark = pytest.mark.skipif(not PS.exists(), reason='Windows PowerShell operational harness')

FAKE_RUNTIME = r"""

# --- test stubs appended after the real runtime; these override the originals ---
function Initialize-HubitRuntime { param([string]$ProjectRoot) }

function Start-Sleep { param([int]$Seconds) }

function Invoke-HubitPm2 {
    param([string]$Pm2Command, [string[]]$Arguments, [int]$TimeoutSeconds)
    if (@($Arguments) -ne 'jlist' -or $TimeoutSeconds -ne 30) { throw 'Unexpected PM2 invocation.' }
    if ($env:FAKE_IDLE -eq 'timeout') {
        return [pscustomobject]@{ ExitCode = 124; TimedOut = $true; Output = '' }
    }
    $wpidFile = Join-Path $env:FAKE_DIR 'pid.txt'
    $wpid = [int](Get-Content $wpidFile)
    if ($env:FAKE_PIDDRIFT -eq '1') {
        $wpid = $wpid + 1
        Set-Content -Path $wpidFile -Value $wpid
    }
    $row = @{ name = 'itinvent-preview-worker'; pid = $wpid; pm2_env = @{ status = 'online'; pm_cwd = (Join-Path $env:FAKE_DIR 'WEB-itinvent'); args = @('start_preview_worker.py') } }
    return [pscustomobject]@{ ExitCode = 0; TimedOut = $false; Output = ('notice' + (ConvertTo-Json -Compress -Depth 4 -InputObject @($row))) }
}

function Get-CimInstance {
    param([string]$Filter)
    $wpid = [int](Get-Content (Join-Path $env:FAKE_DIR 'pid.txt'))
    $cmd = 'python start_preview_worker.py'
    if ($env:FAKE_FOREIGN -eq '1') { $cmd = 'python totally_other_script.py' }
    if ($env:FAKE_VENV -eq 'venv' -or $env:FAKE_VENV -eq 'unrelated') {
        $parentId = $wpid
        if ($env:FAKE_VENV -eq 'unrelated') { $parentId = 99 }
        return @(
            [pscustomobject]@{ Name = 'python.exe'; ProcessId = $wpid; ParentProcessId = 1; CreationDate = [datetime]'2026-01-01'; ExecutablePath = 'X:\isolated\.venv\Scripts\python.exe'; CommandLine = $cmd },
            [pscustomobject]@{ Name = 'python.exe'; ProcessId = ($wpid + 1); ParentProcessId = $parentId; CreationDate = [datetime]'2026-01-02'; ExecutablePath = 'X:\bin\python.exe'; CommandLine = $cmd }
        )
    }
    return @([pscustomobject]@{ Name = 'python.exe'; ProcessId = $wpid; ParentProcessId = 1; CreationDate = [datetime]'2026-01-01'; ExecutablePath = 'X:\bin\python.exe'; CommandLine = $cmd })
}

function Restart-HubitWorker {
    param([string]$Name, [string]$Pm2Command, [string]$ProjectRoot)
    Add-Content -Path $env:FAKE_MARKER -Value $Name
    $wpidFile = Join-Path $env:FAKE_DIR 'pid.txt'
    Set-Content -Path $wpidFile -Value ([int](Get-Content $wpidFile) + 100)
}

function python {
    $counterFile = Join-Path $env:FAKE_DIR 'probe-count.txt'
    $count = 0
    if (Test-Path $counterFile) { $count = [int](Get-Content $counterFile) }
    $count = $count + 1
    Set-Content -Path $counterFile -Value $count
    $mode = $env:FAKE_IDLE
    if ($mode -eq 'busy2' -and $count -ge 2) { cmd /c exit 1 | Out-Null; return }
    if ($mode -eq 'error') { cmd /c exit 2 | Out-Null; return }
    if ($mode -eq 'junk') { Write-Output 'junk'; cmd /c exit 0 | Out-Null; return }
    Write-Output 'idle'
    cmd /c exit 0 | Out-Null
}
"""


def make_lab(tmp_path: Path, mode: str, foreign: bool = False, drift: bool = False, venv: str = ""):
    fake = tmp_path / "scripts" / "pm2"
    fake.mkdir(parents=True)
    script = SOURCE_SCRIPT.read_text(encoding="utf-8")
    mutex = "Global\\HUB-IT-PM2-Operations"
    assert mutex in script
    script = script.replace(mutex, "Local\\HUB-IT-PM2-Test-" + uuid.uuid4().hex)
    (fake / "restart-preview-worker.ps1").write_text(script, encoding="ascii")
    runtime = SOURCE_RUNTIME.read_text(encoding="utf-8-sig")
    (fake / "runtime-operations.ps1").write_text(runtime + FAKE_RUNTIME, encoding="ascii")
    (fake / "preview_worker_idle.py").write_text("# fake probe placeholder\n", encoding="ascii")
    (tmp_path / "pid.txt").write_text("4242", encoding="ascii")
    marker = tmp_path / "marker.txt"
    env = dict(os.environ)
    for key in ("APP_DATABASE_URL", "CHAT_DATABASE_URL"):
        env.pop(key, None)
    env.update(
        {
            "APPDATA": str(tmp_path),
            "FAKE_DIR": str(tmp_path),
            "FAKE_MARKER": str(marker),
            "FAKE_IDLE": mode,
            "FAKE_FOREIGN": "1" if foreign else "0",
            "FAKE_PIDDRIFT": "1" if drift else "0",
            "FAKE_VENV": venv,
        }
    )
    return fake / "restart-preview-worker.ps1", marker, env


def run_script(script: Path, env, whatif: bool = False):
    cmd = [str(PS), "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script)]
    if whatif:
        cmd.append("-WhatIf")
    return subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=120)


def test_whatif_restart_does_not_touch_the_worker(tmp_path):
    script, marker, env = make_lab(tmp_path, "idle")
    proc = run_script(script, env, whatif=True)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "[WhatIf] idle itinvent-preview-worker PID=4242" in proc.stdout
    assert not marker.exists()


def test_idle_worker_is_restarted_exactly_once(tmp_path):
    script, marker, env = make_lab(tmp_path, "idle")
    proc = run_script(script, env)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert marker.read_text(encoding="ascii").split() == ["itinvent-preview-worker"]
    assert "stable PID=4342 previous=4242" in proc.stdout


def test_verified_venv_launcher_pair_is_accepted(tmp_path):
    script, marker, env = make_lab(tmp_path, "idle", venv="venv")
    proc = run_script(script, env)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert marker.read_text(encoding="ascii").split() == ["itinvent-preview-worker"]


def test_unrelated_second_python_is_rejected(tmp_path):
    script, marker, env = make_lab(tmp_path, "idle", venv="unrelated")
    proc = run_script(script, env)
    assert proc.returncode != 0
    assert "Unverified preview worker PID." in proc.stderr
    assert not marker.exists()


def test_pm2_timeout_blocks_the_restart(tmp_path):
    script, marker, env = make_lab(tmp_path, "timeout")
    proc = run_script(script, env)
    assert proc.returncode != 0
    assert "Cannot inspect PM2." in proc.stderr
    assert not marker.exists()


def test_busy_second_sample_blocks_the_restart(tmp_path):
    script, marker, env = make_lab(tmp_path, "busy2")
    proc = run_script(script, env)
    assert proc.returncode != 0
    assert "Preview work is active or queue state is unknown." in proc.stderr
    assert not marker.exists()


def test_unknown_probe_result_blocks_the_restart(tmp_path):
    script, marker, env = make_lab(tmp_path, "error")
    proc = run_script(script, env)
    assert proc.returncode != 0
    assert not marker.exists()


def test_junk_probe_output_blocks_the_restart(tmp_path):
    script, marker, env = make_lab(tmp_path, "junk")
    proc = run_script(script, env)
    assert proc.returncode != 0
    assert not marker.exists()


def test_foreign_process_is_rejected(tmp_path):
    script, marker, env = make_lab(tmp_path, "idle", foreign=True)
    proc = run_script(script, env)
    assert proc.returncode != 0
    assert "Unverified preview worker PID." in proc.stderr
    assert not marker.exists()


def test_pid_change_during_preflight_blocks_the_restart(tmp_path):
    script, marker, env = make_lab(tmp_path, "idle", drift=True)
    proc = run_script(script, env)
    assert proc.returncode != 0
    assert "Worker changed during preflight." in proc.stderr
    assert not marker.exists()


def test_database_override_in_environment_is_rejected(tmp_path):
    script, marker, env = make_lab(tmp_path, "idle")
    env["APP_DATABASE_URL"] = "override"
    proc = run_script(script, env)
    assert proc.returncode != 0
    assert "Database overrides prevent safe queue verification." in proc.stderr
    assert not marker.exists()
