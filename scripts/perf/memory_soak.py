"""Memory soak measurement driver for the HUB Assistant memory optimization program.

Launches the full QA stack (mock LLM, backend fixture, vite preview) plus the scratch
desktop with the REAL OpenCode/bun shim, drives one standardized scenario through the
readiness probe, then keeps the assistant session alive and idle while sampling the
whole process tree at a fixed interval for the requested soak duration.

Output per run directory:
  processes.jsonl  - one JSON array element per sample tick, per-process rows:
                     pid, born, role, private, rss, cpu, read, write, handles
  timeline.json    - phase marks (boot, probe-start, probe-end, milestones)
  summary.json     - per-role aggregates at milestones 30s/1m/5m/15m post-probe + peaks

Designed for A/B/C/D comparison: identical scenario, identical environment, only the
measured binaries differ. No measurement is ever fitted to targets - the ledger records
what is measured.
"""

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time
import urllib.request
from uuid import uuid4

import psutil

PORTS = (18081, 15181, 18199, 19447)
ORIGINS = ("http://127.0.0.1:18081", "http://127.0.0.1:15181")
SAFE_ENV = ("SystemRoot", "windir", "SystemDrive", "COMSPEC", "PATH", "TEMP", "TMP",
            "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
            "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "ComSpec")
SCRIPTS = Path(r"C:\Project\HUB-IT-assistant-readiness\scripts\perf")


def port_free(port):
    import socket
    s = socket.socket()
    try:
        s.connect(("127.0.0.1", port))
        return False
    except OSError:
        return True
    finally:
        s.close()


def get_json(url, timeout=5):
    with urllib.request.urlopen(url, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def start(args, cwd, env, log):
    with log.open("xb") as fd:
        return subprocess.Popen(args, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                                stdout=fd, stderr=subprocess.STDOUT)


def stop(proc):
    if proc.poll() is not None:
        return
    try:
        proc.terminate()
        proc.wait(timeout=10)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


def descendants(proc):
    try:
        return psutil.Process(proc.pid).children(recursive=True) if proc.poll() is None else []
    except psutil.NoSuchProcess:
        return []


def owns_cdp(proc):
    for child in descendants(proc):
        try:
            if any(c.status == psutil.CONN_LISTEN and c.laddr == ("127.0.0.1", 19447)
                   for c in child.net_connections(kind="tcp")):
                return True
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            pass
    return False


def eventually(predicate, timeout, label):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            if predicate():
                return
        except Exception:
            pass
        time.sleep(0.4)
    raise RuntimeError(f"timed out waiting for {label}")



_WMI = None


def private_working_sets(pids):
    """Map pid -> private working set bytes via WMI perf counters (locale-independent).

    One batch query for all processes; the caller passes the tree pids and we filter.
    Empty dict off-Windows or on any failure — sampling is best-effort enrichment.
    """
    global _WMI
    try:
        if _WMI is None:
            import win32com.client
            _WMI = win32com.client.GetObject("winmgmts:")
        wanted = set(pids)
        out = {}
        rows = _WMI.ExecQuery("SELECT IDProcess, WorkingSetPrivate FROM Win32_PerfFormattedData_PerfProc_Process")
        for row in rows:
            pid = int(row.IDProcess)
            if pid in wanted:
                out[pid] = int(row.WorkingSetPrivate or 0)
        return out
    except Exception:
        return {}

def sample_owned_tree(desktop, path, quit_sampling, interval, marks):
    """Sample the desktop process tree. Identical role decomposition to the readiness harness."""
    root = psutil.Process(desktop.pid)
    t0 = time.monotonic()
    seen = {}
    with path.open("x", encoding="ascii") as log:
        while not quit_sampling.is_set():
            if desktop.poll() is None:
                for proc in [root, *descendants(desktop)]:
                    try:
                        seen[(proc.pid, proc.create_time())] = proc
                    except (psutil.NoSuchProcess, psutil.AccessDenied):
                        pass
            sample = []
            pws = private_working_sets([proc.pid for proc in seen.values()])
            for identity, proc in tuple(seen.items()):
                try:
                    if not proc.is_running():
                        del seen[identity]
                        continue
                    with proc.oneshot():
                        name = proc.name().casefold()
                        if name == "msedgewebview2.exe":
                            args = proc.cmdline()
                            name = next((arg[7:] for arg in args if arg in (
                                "--type=renderer", "--type=gpu-process", "--type=utility", "--type=crashpad-handler"
                            )), "browser")
                        elif name not in {"hub.desktop.exe", "bun.exe", "hub.agenttools.exe", "hub.documents.worker.exe"}:
                            name = "other"
                        memory, cpu, io = proc.memory_info(), proc.cpu_times(), proc.io_counters()
                        sample.append({"pid": identity[0], "born": identity[1], "role": name,
                                       "private": memory.private, "rss": memory.rss, "pws": pws.get(identity[0], 0), "cpu": cpu.user + cpu.system,
                                       "read": io.read_bytes, "write": io.write_bytes, "handles": proc.num_handles()})
                except (psutil.NoSuchProcess, psutil.AccessDenied):
                    del seen[identity]
            log.write(json.dumps({"t": round(time.monotonic() - t0, 2), "rows": sample}) + "\n")
            log.flush()
            quit_sampling.wait(interval)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True, type=Path)
    for name in ("desktop", "artifact-root", "gui-public", "frontend-dist", "vite-entry", "playwright-module", "out"):
        parser.add_argument(f"--{name}", required=True, type=Path)
    parser.add_argument("--node", default="node")
    parser.add_argument("--label", required=True, help="measurement label recorded in summary (e.g. B-post131)")
    parser.add_argument("--soak-minutes", type=float, default=15.0)
    parser.add_argument("--sample-interval", type=float, default=1.0)
    parser.add_argument("--keep-minutes", type=float, default=0.0,
                        help="optional extra soak beyond --soak-minutes (0 = none)")
    args = parser.parse_args()

    for key, path in vars(args).items():
        if isinstance(path, Path):
            setattr(args, key, path.resolve(strict=True))

    for port in PORTS:
        if not port_free(port):
            print(f"FATAL: port {port} busy", file=sys.stderr)
            return 2
    if not os.environ.get("HUB_QA_SYNTHETIC_ADMIN_PASSWORD"):
        print("FATAL: set HUB_QA_SYNTHETIC_ADMIN_PASSWORD", file=sys.stderr)
        return 2

    name = f"memsoak-{args.label}-{uuid4().hex[:8]}"
    root = args.out / name
    root.mkdir(parents=True)
    print(f"evidence: {root}", flush=True)

    profile = root / "profile"
    profile.mkdir()
    staged = root / "backend-data"
    staged.mkdir()

    env = {key: os.environ[key] for key in SAFE_ENV if key in os.environ}
    backend_env = dict(env, PYTHON_DOTENV_DISABLED="1", E2E_BACKEND_PORT="18081", E2E_FRONTEND_PORT="15181",
                       E2E_STATE_NAME=f".state-{name}", E2E_HUB_DATA_DIR=str(staged),
                       ROUTERAI_BASE_URL="http://127.0.0.1:18199", ROUTERAI_API_KEY="test-only-synthetic-qa-key",
                       HUB_ASSISTANT_VISION_EXTERNAL_ENABLED="1", HUB_ASSISTANT_MODEL_AUTO="deepseek-v4.1-flash",
                       HUB_ASSISTANT_MODEL_VISION="deepseek-v4.1-flash", PYTEST_USE_LIVE_APP_DATABASE="0",
                       PYTHONUNBUFFERED="1")
    frontend = args.repo / "WEB-itinvent" / "frontend"
    config = root / "vite-qa.mjs"
    config.write_text("export default {envDir:false,preview:{proxy:{'/api':{"
                      "target:'http://127.0.0.1:18081',changeOrigin:true,ws:true}}}}", encoding="ascii")

    timeline = {"label": args.label, "startedUtc": time.time(), "marks": {}}
    procs = []
    try:
        procs.append(start([sys.executable, "-u", str(os.environ.get("HUB_MEMSOAK_MOCK") or (SCRIPTS / "assistant_readiness_mock.py")),
                            "--report", str(root / "mock.jsonl")], root, env, root / "mock.log"))
        procs.append(start([sys.executable, "-u", "e2e/stack/local_backend.py"], frontend, backend_env, root / "backend.log"))
        procs.append(start([args.node, str(args.vite_entry), "preview", "--config", str(config),
                            "--outDir", str(args.frontend_dist), "--host", "127.0.0.1", "--port", "15181", "--strictPort"],
                           root, env, root / "frontend.log"))
        eventually(lambda: get_json("http://127.0.0.1:18199/health") == {"qa_mock": True}, 15, "local mock")
        for endpoint in ORIGINS:
            eventually(lambda ep=endpoint: get_json(ep + "/api/v1/auth/login-mode").get("windows_sso_enabled") is False,
                       60, "qa backend")
        timeline["marks"]["fixturesReady"] = time.time()

        attempt = root / "run"
        attempt.mkdir()
        run_env = dict(env, HUB_DESKTOP_PERF_BENCH="1", HUB_DESKTOP_BASE_URL=ORIGINS[1] + "/",
                       HUB_DESKTOP_INSTANCE_ID=f"memsoak-{args.label}",
                       HUB_DESKTOP_WEBVIEW_CDP_PORT="19447", HUB_DESKTOP_ENABLE_OPENCODE_DEV="1",
                       HUB_DESKTOP_ISOLATED_ROOT=str(profile / "desktop"),
                       HUB_DESKTOP_USER_DATA_FOLDER=str(profile / "webview"),
                       HUB_OPENCODE_DATA_ROOT=str(profile / "workspace"),
                       HUB_OPENCODE_GUI_PUBLIC_ROOT=str(args.gui_public),
                       HUB_OPENCODE_ARTIFACT_ROOT=str(args.artifact_root),
                       HUB_DESKTOP_PERF_OUT=str(attempt / "desktop-timing.jsonl"),
                       HUB_DOCUMENTS_OCR_ENABLED="1")
        desktop = start([str(args.desktop)], args.desktop.parent, run_env, attempt / "desktop.log")
        quit_sampling = threading.Event()
        sampler = threading.Thread(target=sample_owned_tree,
                                   args=(desktop, root / "processes.jsonl", quit_sampling, args.sample_interval, timeline),
                                   daemon=True)
        sampler.start()
        timeline["marks"]["desktopLaunched"] = time.time()

        eventually(lambda: owns_cdp(desktop) and get_json("http://127.0.0.1:19447/json/version"),
                   35, "owned WebView2 CDP listener")
        timeline["marks"]["cdpReady"] = time.time()

        # standardized scenario via the unmodified readiness probe
        node_env = dict(env, HUB_QA_PLAYWRIGHT=str(args.playwright_module),
                        HUB_QA_MOCK_LOG=str(root / "mock.jsonl"),
                        HUB_QA_SYNTHETIC_ADMIN_PASSWORD=os.environ["HUB_QA_SYNTHETIC_ADMIN_PASSWORD"])
        if os.environ.get("HUB_QA_SYNTHETIC_OPERATOR_PASSWORD"):
            node_env["HUB_QA_SYNTHETIC_OPERATOR_PASSWORD"] = os.environ["HUB_QA_SYNTHETIC_OPERATOR_PASSWORD"]
        evidence = attempt / "browser.json"
        timeline["marks"]["probeStart"] = time.time()
        probe_script = os.environ.get("HUB_MEMSOAK_PROBE") or str(SCRIPTS / "assistant_readiness_probe.cjs")
        probe_rc = subprocess.run(
            [args.node, probe_script, "fresh", "normal", "enter",
             uuid4().hex[:12], str(evidence), ""],
            env=node_env, cwd=root, timeout=180,
            stdin=subprocess.DEVNULL, stdout=(attempt / "browser.log").open("xb"), stderr=subprocess.STDOUT,
            check=False).returncode
        timeline["marks"]["probeEnd"] = time.time()
        timeline["probeExitCode"] = probe_rc

        # idle soak: assistant stays open, sampled continuously
        soak_seconds = args.soak_minutes * 60 + args.keep_minutes * 60
        timeline["marks"]["soakStart"] = time.time()
        print(f"probe done (rc={probe_rc}); soaking {soak_seconds / 60:.1f} min...", flush=True)
        deadline = time.monotonic() + soak_seconds
        while time.monotonic() < deadline:
            if desktop.poll() is not None:
                timeline["desktopDiedEarly"] = time.time()
                break
            time.sleep(5)
        timeline["marks"]["soakEnd"] = time.time()

        # graceful close
        quit_sampling.set()
        stop(desktop)
        sampler.join(timeout=5)
        # collect shim memstats artifacts (measurement-only instrumentation writes them
        # into the container workspace cwd) into the run dir for heap analysis
        try:
            import glob as globmod
            import shutil as shutilmod
            for hit in globmod.glob(str(profile / "**" / "hub-shim-memstats-*.jsonl"), recursive=True):
                shutilmod.copy(hit, root / ("memstats-" + os.path.basename(hit)))
                timeline.setdefault("memstatsCollected", []).append(os.path.basename(hit))
        except Exception as exc:
            timeline["memstatsError"] = str(exc)
    finally:
        for proc in procs:
            stop(proc)

    (root / "timeline.json").write_text(json.dumps(timeline, indent=1), encoding="utf-8")
    print(f"done: {root}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
