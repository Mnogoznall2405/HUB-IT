"""Run paired cold-profile and same-profile launches of the assistant on Windows."""

import argparse
from collections import Counter
from contextlib import closing, ExitStack
import ctypes
from ctypes import wintypes
from hashlib import sha256
import json
import os
from pathlib import Path
import socket
import sqlite3
from statistics import median
import subprocess
import sys
from threading import Event, Thread
import time
import urllib.request
from uuid import uuid4
from xml.etree import ElementTree
from zipfile import ZipFile

import psutil


HERE = Path(__file__).resolve().parent
PORTS = (18081, 15181, 18199, 19447)
ORIGINS = ("http://127.0.0.1:18081", "http://127.0.0.1:15181")
SAFE_ENV = ("SystemRoot", "windir", "SystemDrive", "COMSPEC", "PATH", "TEMP", "TMP",
            "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
            "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "OS")


def require_free(port):
    with socket.socket() as probe:
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        probe.bind(("127.0.0.1", port))


def port_free(port):
    try:
        require_free(port)
        return True
    except OSError:
        return False


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


def get_json(url):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    with opener.open(url, timeout=2) as response:
        return json.load(response)


def eventually(predicate, seconds, label):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            value = predicate()
            if value:
                return value
        except (OSError, ValueError):
            pass
        time.sleep(0.15)
    raise RuntimeError(f"Timed out: {label}")


def start(args, cwd, env, log):
    with log.open("xb") as fd:
        return subprocess.Popen(args, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                                stdout=fd, stderr=subprocess.STDOUT)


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


def stop(proc):
    if proc.poll() is not None:
        return
    children = descendants(proc)
    proc.terminate()
    proc.wait(timeout=10)
    for child in reversed(children):
        try:
            if child.is_running():
                child.terminate()
        except psutil.NoSuchProcess:
            pass
    _, alive = psutil.wait_procs(children, timeout=8)
    if alive:
        raise RuntimeError("Owned fixture descendants did not exit")


def request_window_close(pid):
    user32 = ctypes.windll.user32
    callback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user32.GetWindowThreadProcessId.argtypes = (wintypes.HWND, ctypes.POINTER(wintypes.DWORD))
    user32.PostMessageW.argtypes = (wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)
    windows = []

    @callback
    def visit(hwnd, _):
        owner = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value == pid:
            title = ctypes.create_unicode_buffer(256)
            user32.GetWindowTextW(hwnd, title, len(title))
            if title.value == "HUB Desktop":
                windows.append(hwnd)
        return True

    user32.EnumWindows(visit, 0)
    return len(windows) == 1 and user32.PostMessageW(windows[0], 0x0010, 0, 0)


def sample_owned_tree(desktop, path, quit_sampling, interval):
    root = psutil.Process(desktop.pid)
    is_first = True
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
                        # A restricted child may allow commit/RSS but not a working-set query.
                        # Keep its other counters and mark USS missing rather than counting zero.
                        try:
                            uss = getattr(proc.memory_full_info(), "uss", None)
                        except (psutil.AccessDenied, NotImplementedError):
                            uss = None
                        sample.append({"pid": identity[0], "born": identity[1], "role": name,
                                       "private": memory.private, "rss": memory.rss, "uss": uss, "cpu": cpu.user + cpu.system,
                                       "read": io.read_bytes, "write": io.write_bytes, "handles": proc.num_handles()})
                except (psutil.NoSuchProcess, psutil.AccessDenied):
                    continue
            log.write(json.dumps({"utcMs": time.time_ns() // 1_000_000, "processes": sample}) + "\n")
            log.flush()
            if not sample and desktop.poll() is not None and not is_first:
                return
            is_first = False
            quit_sampling.wait(interval)


def check_navigation_cycles(attempt, cycles, expected):
    """Require the same shell to outlive each assistant process tree."""
    samples = [json.loads(line) for line in (attempt / "processes.jsonl").read_text(encoding="ascii").splitlines()]
    workers = {"bun.exe", "hub.agenttools.exe", "hub.documents.worker.exe"}
    checks = []
    shell = None
    for cycle in cycles:
        active = [s for s in samples if cycle["activeUtcMs"] <= s["utcMs"] < cycle["sampleEndUtcMs"]]
        idle = [s for s in samples if cycle["reopenUtcMs"] - 1500 <= s["utcMs"] < cycle["reopenUtcMs"]]
        running = bool(active)
        duplicate = False
        for sample in samples:
            if not cycle["leaveUtcMs"] <= sample["utcMs"] < cycle["sampleEndUtcMs"]:
                continue
            roles = Counter(p["role"] for p in sample["processes"])
            duplicate |= any(roles[role] > 1 for role in workers)
            if sample["utcMs"] >= cycle["activeUtcMs"]:
                running &= roles["bun.exe"] == roles["hub.agenttools.exe"] == 1
        leftover = {p["role"] for s in idle for p in s["processes"]} & workers
        same_shell = True
        for sample in active + idle:
            owners = [(p["pid"], p["born"]) for p in sample["processes"] if p["role"] == "hub.desktop.exe"]
            if shell is None and len(owners) == 1:
                shell = owners[0]
            same_shell &= owners == [shell]
        checks.append({"activeSamples": len(active), "idleSamples": len(idle), "remaining": sorted(leftover),
                       "sameDesktop": same_shell, "workersReady": running, "duplicateWorker": duplicate,
                       "ok": same_shell and len(active) >= 2 and len(idle) >= 2
                       and running and not leftover and not duplicate})
    return {"ok": len(checks) == expected and all(item["ok"] for item in checks), "checks": checks}


def launch(args, env, root, profile, mode, scenario, action, index, previous_nonce="", *, previous_timer=None):
    require_free(19447)
    resume_document = scenario == "documents" and mode == "resume"
    document_delivery = scenario == "documents" and args.document_delivery
    if resume_document or document_delivery:
        saved = profile / "desktop" / "QA-Documents" / "HUB Assistant" / "final-report.docx"
    if resume_document:
        original = (saved.stat().st_mtime_ns, sha256(saved.read_bytes()).digest())
    if resume_document or (scenario == "reminder" and action == "reopen"):
        requests = (root / "mock.jsonl").stat().st_size
    attempt = root / f"{index:02d}-{mode}-{scenario}"
    attempt.mkdir()
    evidence = attempt / "browser.json"
    run_env = dict(env, HUB_DESKTOP_PERF_BENCH="1", HUB_DESKTOP_BASE_URL=ORIGINS[1] + "/",
                   HUB_DESKTOP_INSTANCE_ID=f"assistant-qa-{root.name.split('-')[-1]}",
                   HUB_DESKTOP_WEBVIEW_CDP_PORT="19447", HUB_DESKTOP_ENABLE_OPENCODE_DEV="1",
                   HUB_DESKTOP_ISOLATED_ROOT=str(profile / "desktop"),
                   HUB_DESKTOP_USER_DATA_FOLDER=str(profile / "webview"),
                   HUB_OPENCODE_DATA_ROOT=str(profile / "workspace"),
                   HUB_OPENCODE_GUI_PUBLIC_ROOT=str(args.gui_public),
                   HUB_OPENCODE_ARTIFACT_ROOT=str(args.artifact_root),
                   HUB_DESKTOP_PERF_OUT=str(attempt / "desktop-timing.jsonl"),
                   HUB_DOCUMENTS_OCR_ENABLED="1")
    result = {"mode": mode, "scenario": scenario, "action": action, "index": index}
    started = time.monotonic()
    desktop = start([str(args.desktop)], args.desktop.parent, run_env, attempt / "desktop.log")
    quit_sampling = Event()
    sampler = None
    if args.sample_interval:
        sampler = Thread(target=sample_owned_tree, args=(desktop, attempt / "processes.jsonl",
                                                        quit_sampling, args.sample_interval), daemon=True)
        sampler.start()
    try:
        eventually(lambda: owns_cdp(desktop) and get_json("http://127.0.0.1:19447/json/version"),
                   35, "owned WebView2 CDP listener")
        result["cdpMs"] = round((time.monotonic() - started) * 1000)
        node_env = dict(env, HUB_QA_PLAYWRIGHT=str(args.playwright_module),
                        HUB_QA_MOCK_LOG=str(root / "mock.jsonl"),
                        HUB_QA_SYNTHETIC_ADMIN_PASSWORD=os.environ["HUB_QA_SYNTHETIC_ADMIN_PASSWORD"])
        if document_delivery:
            sink = args.repo / "WEB-itinvent/frontend/e2e/stack" / f".state-{root.name}"
            node_env["HUB_QA_DOCUMENT_RECIPIENT"] = args.document_recipient
            node_env["HUB_QA_MAIL_SINK"] = str(sink / "mail-sends.json")
            node_env["HUB_QA_CHAT_TARGET"] = (sink / "document-chat.txt").read_text(encoding="utf-8")
            node_env["HUB_QA_SAVED_DOCUMENT"] = str(saved)
        if os.environ.get("HUB_QA_SYNTHETIC_OPERATOR_PASSWORD"):
            node_env["HUB_QA_SYNTHETIC_OPERATOR_PASSWORD"] = os.environ["HUB_QA_SYNTHETIC_OPERATOR_PASSWORD"]
        timeout = 150
        if scenario == "cycles":
            node_env["HUB_QA_ASSISTANT_CYCLES"] = str(args.cycles)
            if args.cycles_gc:
                node_env["HUB_QA_CYCLES_GC"] = "1"
            timeout += 45 * args.cycles
        with (attempt / "browser.log").open("xb") as fd:
            result["browserExit"] = subprocess.run(
                [args.node, str(HERE / "assistant_readiness_probe.cjs"), mode, scenario, action,
                 uuid4().hex[:12], str(evidence), previous_nonce], env=node_env, cwd=root, timeout=timeout,
                stdin=subprocess.DEVNULL, stdout=fd, stderr=subprocess.STDOUT, check=False,
            ).returncode
        if evidence.is_file():
            result["browser"] = json.loads(evidence.read_text(encoding="utf-8"))
        if args.soak_seconds and result.get("browserExit") == 0 and desktop.poll() is None:
            # steady-state observation window: the probe is done, the assistant stays open
            # and idle, and the sampler keeps writing timestamped rows into processes.jsonl.
            # probeEndUtcMs lets the analysis side anchor t=0 of the idle period.
            result["probeEndUtcMs"] = time.time_ns() // 1_000_000
            deadline = time.monotonic() + args.soak_seconds
            while time.monotonic() < deadline and desktop.poll() is None:
                time.sleep(min(1.0, max(0.05, deadline - time.monotonic())))
            result["soakSeconds"] = round(args.soak_seconds - max(0.0, deadline - time.monotonic()), 1)
    except (RuntimeError, OSError, subprocess.TimeoutExpired) as error:
        result["launchError"] = type(error).__name__
    finally:
        seen = descendants(desktop)
        normal = desktop.poll() is None and request_window_close(desktop.pid)
        result["windowCloseRequested"] = bool(normal)
        try:
            result["desktopExit"] = desktop.wait(timeout=20) if normal else desktop.poll()
        except subprocess.TimeoutExpired:
            result["desktopExit"] = None
        finally:
            stop(desktop)
        _, alive = psutil.wait_procs(seen, timeout=8)
        result["ownedDescendantsAfterExit"] = len(alive)
        if alive:
            names = []
            for proc in alive:
                try:
                    names.append("{}:{}".format(proc.name(), proc.pid))
                except (psutil.Error, OSError):
                    names.append("unknown")
            result["ownedDescendantNames"] = names
        result["cdpPortFreeAfterExit"] = port_free(19447)
        if sampler:
            quit_sampling.set()
            sampler.join(timeout=5)
    result["ok"] = (result.get("browserExit") == 0 and result.get("browser", {}).get("ok") is True
                    and result["windowCloseRequested"] and result["desktopExit"] == 0
                    and not result["ownedDescendantsAfterExit"] and result["cdpPortFreeAfterExit"])
    if scenario == "cycles" and result["ok"]:
        result["teardown"] = check_navigation_cycles(attempt, result["browser"]["cycles"], args.cycles)
        result["ok"] = result["teardown"]["ok"]
    if scenario == "documents" and result["ok"]:
        result["verifiedCopy"] = verify_document(args.repo, profile)
        result["ok"] = result["verifiedCopy"]
        if document_delivery and result["ok"]:
            deliveries = json.loads((sink / "mail-sends.json").read_text(encoding="utf-8"))
            result["verifiedMail"] = (len(deliveries) == 1 and deliveries[0]["attachment"] == saved.name
                                      and (sink / "attachment-1.bin").read_bytes() == saved.read_bytes())
            result["ok"] = result["verifiedMail"] and result["browser"].get("verifiedChat") is True
        if resume_document and result["ok"]:
            result["noRewrite"] = original == (saved.stat().st_mtime_ns, sha256(saved.read_bytes()).digest())
            result["noNewModelRequests"] = requests == (root / "mock.jsonl").stat().st_size
            result["ok"] = result["noRewrite"] and result["noNewModelRequests"]
    if scenario == "reminder" and result["ok"]:
        result["timer"] = reminder_state(profile, previous_nonce or result["browser"]["nonce"], mode)
        result["ok"] = result["timer"]["ok"]
        if mode == "resume":
            result["sameDeadline"] = (result["browser"].get("scheduledTimeMs") == previous_timer["dueMs"]
                                      == result["timer"].get("dueMs"))
            result["sameOrigin"] = result["timer"].get("originHash") == previous_timer["originHash"]
            result["ok"] = result["ok"] and result["sameDeadline"] and result["sameOrigin"]
        if action == "reopen":
            result["noNewModelRequests"] = requests == (root / "mock.jsonl").stat().st_size
            result["sameDelivery"] = result["timer"].get("deliveryHash") == previous_timer["deliveryHash"]
            result["ok"] = result["ok"] and result["noNewModelRequests"] and result["sameDelivery"]
    with (root / "runs.jsonl").open("a", encoding="utf-8") as log:
        log.write(json.dumps(result) + "\n")
    print(json.dumps({k: v for k, v in result.items() if k != "browser"}), flush=True)
    return result


def verify_document(repo, profile):
    destination = profile / "desktop" / "QA-Documents" / "HUB Assistant"
    if not destination.is_dir() or [item.name for item in destination.iterdir()] != ["final-report.docx"]:
        return False
    projects = list((profile / "workspace").glob("*/project"))
    if len(projects) != 1:
        return False
    source = repo / "desktop/opencode-shim/acceptance/fixtures/template-order.docx"
    inputs = list((projects[0] / "input").glob("*.docx"))
    if len(inputs) != 1 or inputs[0].read_bytes() != source.read_bytes():
        return False
    generated = projects[0] / "output"
    saved = destination / "final-report.docx"
    if not (generated / "report.docx").is_file() or (generated / saved.name).read_bytes() != saved.read_bytes():
        return False
    with ZipFile(saved) as archive:
        document = ElementTree.fromstring(archive.read("word/document.xml"))
    text = "".join(document.itertext())
    return all(value in text for value in ("Мария Орлова", "Снабжение", "QA-38", "Монитор", "45000"))


def reminder_state(profile, nonce, mode):
    """Inspect only the disposable OpenCode database after the entire process tree has exited."""
    databases = list((profile / "workspace").rglob("opencode.sqlite"))
    if len(databases) != 1:
        return {"ok": False, "databaseCount": len(databases)}
    with closing(sqlite3.connect(databases[0].as_uri() + "?mode=ro", uri=True)) as db:
        timers = db.execute("SELECT id, session_id, tz, status, next_due_at, run_count, last_outcome, "
                            "last_message_id, time_created FROM automation").fetchall()
        users = db.execute("SELECT id, session_id, data FROM session_message WHERE type = ? ORDER BY seq",
                           ("user",)).fetchall()
        parts = db.execute("SELECT session_id, message_id, type, data FROM session_part "
                           "WHERE type IN ('tool', 'text')").fetchall()
        leader = db.execute("SELECT 1 FROM kv WHERE key = ?", ("automation:leader",)).fetchone()
    if len(timers) != 1 or not users:
        return {"ok": False, "timerCount": len(timers), "userMessages": len(users)}
    timer, session, tz, status, due, runs, outcome, last_message, created = timers[0]
    ok = (tz == "Europe/Moscow" and users[0][1] == session
          and json.loads(users[0][2])["text"] == f"Напомни через 20 секунд проверить заявку №{nonce}.")
    tools = [json.loads(data) for _, _, kind, data in parts if kind == "tool"]
    notices = [mid for _, mid, kind, data in parts if kind == "text"
               and json.loads(data)["text"] == f"Пора проверить заявку №{nonce}."]
    # Code Mode records nested calls separately from the outer execute tool.
    calls = [call for tool in tools for call in tool["state"].get("metadata", {}).get("toolCalls", [])]
    only_timer = (len(tools) == 1 and tools[0]["name"] == "execute" and tools[0]["state"]["status"] == "completed"
                  and [(call["tool"], call["status"]) for call in calls] == [
                      ("automation.list", "completed"), ("automation.create", "completed")])
    ok = (ok and only_timer and all(sid == session for sid, _, _, _ in parts)
          and len(notices) == (0 if mode == "fresh" else 1))
    state = {"status": status, "runs": runs, "outcome": outcome, "userMessages": len(users),
             "onlyTimerTools": only_timer, "notices": len(notices),
             "originHash": sha256(json.dumps([session, timer, users[0][0]]).encode()).hexdigest()}
    if mode == "fresh":
        state["dueMs"] = due
        ok = (ok and status == "active" and runs == 0 and len(users) == 1 and due is not None
              and time.time_ns() // 1_000_000 < due and 15_000 <= due - created <= 20_000)
    else:
        message = json.loads(users[-1][2])
        event = message.get("metadata", {}).get("automation", {})
        state["dueMs"] = event.get("dueAt")
        state["deliveryHash"] = sha256(json.dumps([last_message, *notices]).encode()).hexdigest()
        ok = (ok and status == "done" and runs == 1 and outcome in ("fired", "late")
              and len(users) == 2 and users[-1][:2] == (last_message, session)
              and event.get("id") == timer and event.get("run") == 1
              and message.get("text") == f"Напомни проверить заявку №{nonce}.")
    return {**state, "leaseReleased": leader is None, "ok": ok and leader is None}


def write_summary(root, results, requested_pairs, faults, documents=False, reminder=False, cycles=0):
    expected = Counter(fresh=requested_pairs, resume=requested_pairs, fault=len(faults))
    if documents:
        expected["documents"] = 2
    if reminder:
        expected["reminder"] = 3
    if cycles:
        expected["cycles"] = 1

    def phase_of(result):
        if result["scenario"] == "normal":
            return result["mode"]
        return "fault" if result["scenario"] in faults else result["scenario"]

    report = {"requested": dict(expected), "phases": {}}
    for phase, count in expected.items():
        group = [r for r in results if phase_of(r) == phase]
        passed = [r for r in group if r["ok"]]
        values = {}
        for key in ("openToComposerMs", "openToReadyMs", "sendToResponseMs", "sendToMockMs"):
            samples = sorted(r["browser"][key] for r in passed if key in r["browser"])
            if samples:
                values[key] = {"n": len(samples), "p50": median(samples),
                               "p95NearestRank": samples[(95 * len(samples) + 99) // 100 - 1]}
        report["phases"][phase] = {"expected": count, "executed": len(group), "passed": len(passed), "timings": values}
    report["ok"] = all(x["expected"] == x["executed"] == x["passed"] for x in report["phases"].values())
    (root / "summary.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return report["ok"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True, type=Path)
    for name in ("desktop", "artifact-root", "gui-public", "frontend-dist", "vite-entry", "playwright-module", "out"):
        parser.add_argument(f"--{name}", required=True, type=Path)
    parser.add_argument("--node", default="node")
    parser.add_argument("--pairs", type=int, default=30)
    parser.add_argument("--cycles", type=int, default=0,
                        help="leave and reopen the assistant 1-30 times inside one Desktop (use --pairs 0)")
    parser.add_argument("--cycles-gc", action="store_true",
                        help="diagnostic only: collect portal renderer garbage while away; not for latency comparisons")
    parser.add_argument("--faults", action="store_true")
    parser.add_argument("--documents", action="store_true",
                        help="also run the isolated KB picker, question, Word and manual save scenario")
    parser.add_argument("--document-delivery", action="store_true",
                        help="extend --documents with My Files upload and reviewed delivery to local mail and chat")
    parser.add_argument("--document-recipient", choices=("address", "surname", "namesakes"), default="address",
                        help="use an explicit mailbox, a unique directory hit or two namesakes in --document-delivery")
    parser.add_argument("--reminder", action="store_true",
                        help="close Desktop across a one-shot reminder deadline and check two restarts")
    parser.add_argument("--fault-only", default="",
                        help="comma-separated fault scenario subset (requires --faults); empty runs all seven")
    parser.add_argument("--stop-on-failure", action="store_true")
    parser.add_argument("--sample-interval", type=float, default=0,
                        help="optional PID-scoped resource sampling interval in seconds (0 disables)")
    parser.add_argument("--soak-seconds", type=float, default=0,
                        help="keep the assistant open and idle this long after a successful probe, "
                             "for steady-state memory sampling (0 disables; requires --sample-interval)")
    args = parser.parse_args()
    if args.document_recipient != "address" and not args.document_delivery:
        parser.error("--document-recipient requires --document-delivery")
    if args.document_delivery:
        args.documents = True
    if not 0 <= args.cycles <= 30:
        parser.error("Use 0-30 navigation cycles")
    if args.cycles_gc and not args.cycles:
        parser.error("--cycles-gc requires --cycles")
    if args.cycles:
        if args.pairs or args.faults or args.documents or args.reminder or args.soak_seconds:
            parser.error("Run navigation cycles separately with --pairs 0")
        if args.sample_interval not in (0, 0.5):
            parser.error("Navigation cycles require a 0.5 second sample interval")
        args.sample_interval = 0.5
    if sys.platform != "win32" or not 0 <= args.pairs <= 60 or not (args.pairs or args.faults or args.documents or args.reminder or args.cycles):
        parser.error("Windows and 0-60 pairs (or explicit fault/document/reminder/cycle cases) required")
    if args.reminder and args.soak_seconds:
        parser.error("The reminder scenario must close Desktop immediately, without an idle soak")
    if args.sample_interval != 0 and not 0.25 <= args.sample_interval <= 10:
        parser.error("Use a sample interval of 0 (off) or 0.25-10 seconds")
    if args.soak_seconds != 0 and not 5 <= args.soak_seconds <= 900:
        parser.error("Use a soak of 0 (off) or 5-900 seconds")
    if args.soak_seconds and not args.sample_interval:
        parser.error("--soak-seconds is meaningless without --sample-interval")
    for key, path in vars(args).items():
        if isinstance(path, Path):
            setattr(args, key, path.resolve(strict=True))
    if not os.environ.get("HUB_QA_SYNTHETIC_ADMIN_PASSWORD"):
        parser.error("Set the documented local fixture password in HUB_QA_SYNTHETIC_ADMIN_PASSWORD")
    if args.faults and not os.environ.get("HUB_QA_SYNTHETIC_OPERATOR_PASSWORD"):
        parser.error("Fault matrix requires both local fixture users")
    binary = args.desktop.with_name("HUB.Desktop.dll")
    if args.desktop.name.casefold() != "hub.desktop.exe" or "HUB_DESKTOP_PERF_BENCH".encode("utf-16le") not in binary.read_bytes():
        parser.error("Use a dedicated PerfBench build, never the installed Release client")
    if args.documents and "QA-Documents".encode("utf-16le") not in binary.read_bytes():
        parser.error("Rebuild PerfBench with isolated document export before running --documents")
    installed = Path(os.environ.get("ProgramFiles", r"C:\Program Files")).resolve()
    if any(path == installed or installed in path.parents for path in (
        args.desktop, args.artifact_root, args.gui_public, args.out,
    )):
        parser.error("Use a scratch client, runtime, GUI and output; never select Program Files")
    frontend = args.repo / "WEB-itinvent" / "frontend"
    if any((directory / ".env").is_file() and (directory / ".env").stat().st_size > 0 for directory in (
        args.repo, frontend.parent, frontend, frontend.parent / "backend", frontend.parent / "backend" / "api",
    )):
        parser.error("Use a QA-only checkout with no non-empty local .env files")
    if args.repo not in args.artifact_root.parents:
        parser.error("Artifact root must be below the specified repo's manifest")
    # Match the desktop resolver when a staged kit has its own manifest below the checkout.
    manifest = args.repo / "desktop" / "opencode-shim" / "artifact-manifest.json"
    for directory in (args.artifact_root, *args.artifact_root.parents):
        candidate = directory / "desktop" / "opencode-shim" / "artifact-manifest.json"
        if candidate.is_file():
            manifest = candidate
            break
        if directory == args.repo:
            break
    for path in (frontend / "e2e" / "stack" / "local_backend.py", args.frontend_dist / "index.html",
                 args.gui_public / "opencode-gui" / "index.html", args.artifact_root / "runtime" / "pipe-shim.js", manifest):
        if not path.is_file():
            parser.error(f"Missing required QA input: {path.name}")
    for port in PORTS:
        if not port_free(port):
            parser.error(f"QA port {port} is already owned; no process will be touched")
    name = f"readiness-{uuid4().hex[:10]}"
    root = args.out / name
    root.mkdir()
    print(f"QA evidence: {root}", flush=True)
    profiles = root / "profiles"
    profiles.mkdir()
    staged = root / "backend-data"
    staged.mkdir()
    env = {key: os.environ[key] for key in SAFE_ENV if key in os.environ}
    backend_env = dict(env, PYTHON_DOTENV_DISABLED="1", E2E_BACKEND_PORT="18081", E2E_FRONTEND_PORT="15181",
                       E2E_STATE_NAME=f".state-{name}", E2E_HUB_DATA_DIR=str(staged),
                       ROUTERAI_BASE_URL="http://127.0.0.1:18199", ROUTERAI_API_KEY="test-only-synthetic-qa-key",
                       HUB_ASSISTANT_UPSTREAM_BASE_URL="http://127.0.0.1:18199/api/v1",
                       HUB_ASSISTANT_VISION_EXTERNAL_ENABLED="1", HUB_ASSISTANT_MODEL_AUTO="deepseek-v4.1-flash",
                       HUB_ASSISTANT_MODEL_VISION="deepseek-v4.1-flash", PYTEST_USE_LIVE_APP_DATABASE="0",
                       PYTHONUNBUFFERED="1")
    if args.documents:
        backend_env["E2E_DESKTOP_TEMPLATE"] = "1"
    if args.document_delivery:
        backend_env.update(E2E_DESKTOP_DOCUMENT_DELIVERY="1", E2E_FILES_WORKER="1")
    config = root / "vite-qa.mjs"
    config.write_text("export default {envDir:false,preview:{proxy:{'/api':{"
                      "target:'http://127.0.0.1:18081',changeOrigin:true,ws:true}}}}\n", encoding="ascii")
    files = {"shell": binary, "shim": args.artifact_root / "runtime" / "pipe-shim.js",
             "manifest": manifest, "guiIndex": args.gui_public / "opencode-gui" / "index.html",
             "portalIndex": args.frontend_dist / "index.html"}
    (root / "input-hashes.json").write_text(json.dumps(
        {name: sha256(path.read_bytes()).hexdigest() for name, path in files.items()}, indent=2) + "\n", encoding="ascii")
    results = []
    faults = ("slow-doc", "slow-image", "transient", "missing", "cancel", "backend-down", "switch") if args.faults else ()
    if args.fault_only:
        selected = tuple(part.strip() for part in args.fault_only.split(",") if part.strip())
        unknown = [part for part in selected if part not in faults]
        if not args.faults or unknown or not selected:
            parser.error("--fault-only requires --faults and names from: " + ",".join(faults))
        faults = selected
    with ExitStack() as cleanup:
        for process_args, cwd, child_env, filename in (
            ([sys.executable, "-u", str(HERE / "assistant_readiness_mock.py"), "--report", str(root / "mock.jsonl")],
             root, env, "mock.log"),
            ([sys.executable, "-u", "e2e/stack/local_backend.py"], frontend, backend_env, "backend.log"),
            ([args.node, str(args.vite_entry), "preview", "--config", str(config), "--outDir", str(args.frontend_dist),
              "--host", "127.0.0.1", "--port", "15181", "--strictPort"], root, env, "frontend.log"),
        ):
            cleanup.callback(stop, start(process_args, cwd, child_env, root / filename))
        eventually(lambda: get_json("http://127.0.0.1:18199/health") == {"qa_mock": True}, 15, "local mock")
        for endpoint in ORIGINS:
            eventually(lambda: get_json(endpoint + "/api/v1/auth/login-mode").get("windows_sso_enabled") is False,
                       60, "password-only loopback QA backend")
        if args.cycles:
            profile = profiles / "cycles"
            profile.mkdir()
            results.append(launch(args, env, root, profile, "fresh", "cycles", "enter", 1))
        for index in range(1, args.pairs + 1):
            profile = profiles / str(index)
            profile.mkdir()
            fresh = launch(args, env, root, profile, "fresh", "normal", ("enter" if index % 2 else "button"), index)
            results.append(fresh)
            if not fresh["ok"]:
                if args.stop_on_failure:
                    break
                continue
            resume = launch(args, env, root, profile, "resume", "normal", ("button" if index % 2 else "enter"),
                            index, fresh["browser"]["nonce"])
            results.append(resume)
            if args.stop_on_failure and not resume["ok"]:
                break
        if not args.stop_on_failure or all(r["ok"] for r in results):
            for index, scenario in enumerate(faults, 1):
                profile = profiles / scenario
                profile.mkdir()
                result = launch(args, env, root, profile, "fresh", scenario, "enter", index)
                results.append(result)
                if args.stop_on_failure and not result["ok"]:
                    break
        if args.documents and (not args.stop_on_failure or all(r["ok"] for r in results)):
            profile = profiles / "documents"
            profile.mkdir()
            first = launch(args, env, root, profile, "fresh", "documents", "enter", 1)
            results.append(first)
            if first["ok"]:
                results.append(launch(args, env, root, profile, "resume", "documents", "save", 1,
                                      first["browser"]["nonce"]))
        if args.reminder and (not args.stop_on_failure or all(r["ok"] for r in results)):
            profile = profiles / "reminder"
            profile.mkdir()
            first = launch(args, env, root, profile, "fresh", "reminder", "enter", 1)
            results.append(first)
            if first["ok"]:
                time.sleep(max(0, first["timer"]["dueMs"] / 1000 - time.time() + 1))
                for index, action in enumerate(("deliver", "reopen"), 1):
                    restored = launch(args, env, root, profile, "resume", "reminder", action, index,
                                      first["browser"]["nonce"], previous_timer=results[-1]["timer"])
                    results.append(restored)
                    if not restored["ok"]:
                        break
    clean = all(port_free(port) for port in PORTS)
    if not clean:
        print("QA listeners remain; no unowned process was terminated", file=sys.stderr)
    return 0 if write_summary(root, results, args.pairs, faults, args.documents, args.reminder, args.cycles) and clean else 1


if __name__ == "__main__":
    raise SystemExit(main())
