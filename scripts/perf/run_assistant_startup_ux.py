"""Record and time HUB Assistant startup on an isolated loopback QA stand (fresh + same-profile pairs).

Reuses the guarded fixture stack of run_assistant_readiness.py: PerfBench client only, scratch
artifacts, synthetic users, loopback mock model. Writes per-launch startup.json, screencast frames,
an optional MP4 (when imageio-ffmpeg is importable) and summary.json with p50/p95 per milestone.
"""

import argparse
from contextlib import ExitStack
import json
import os
from pathlib import Path
from statistics import median
import subprocess
import sys
import time
from uuid import uuid4

import run_assistant_readiness as qa

MILESTONES = ("hostRoute", "hostShell", "hostComposer", "frameLoad", "guiRendered", "guiComposerMounted",
              "guiComposerEditable", "runtimeBound", "guiSendEnabled")


def encode_video(attempt):
    try:
        import imageio_ffmpeg
    except ImportError:
        return None
    evidence = json.loads((attempt / "startup.json").read_text(encoding="utf-8"))
    frames = evidence.get("frames") or []
    if len(frames) < 2:
        return None
    # Screencast frames arrive only on change; a concat list with real durations keeps wall time.
    listing = attempt / "frames.txt"
    lines = []
    for current, following in zip(frames, frames[1:] + [None]):
        duration = ((following["t"] if following else current["t"] + 500) - current["t"]) / 1000
        lines += [f"file 'frames/{current['file']}'", f"duration {max(duration, 0.001):.3f}"]
    lines.append(f"file 'frames/{frames[-1]['file']}'")
    listing.write_text("\n".join(lines) + "\n", encoding="ascii")
    video = attempt / "startup.mp4"
    subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), "-loglevel", "error", "-f", "concat", "-safe", "0",
                    "-i", str(listing), "-vf", "fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2", "-pix_fmt", "yuv420p",
                    str(video)], cwd=attempt, check=True, timeout=300)
    return video.name


def launch(args, env, root, profile, mode, index, nonce):
    qa.require_free(19447)
    attempt = root / f"{index:02d}-{mode}"
    attempt.mkdir()
    run_env = dict(env, HUB_DESKTOP_PERF_BENCH="1", HUB_DESKTOP_BASE_URL=qa.ORIGINS[1] + "/",
                   HUB_DESKTOP_INSTANCE_ID=f"assistant-ux-{root.name.split('-')[-1]}",
                   HUB_DESKTOP_WEBVIEW_CDP_PORT="19447", HUB_DESKTOP_ENABLE_OPENCODE_DEV="1",
                   HUB_DESKTOP_ISOLATED_ROOT=str(profile / "desktop"),
                   HUB_DESKTOP_USER_DATA_FOLDER=str(profile / "webview"),
                   HUB_OPENCODE_DATA_ROOT=str(profile / "workspace"),
                   HUB_OPENCODE_GUI_PUBLIC_ROOT=str(args.gui_public),
                   HUB_OPENCODE_ARTIFACT_ROOT=str(args.artifact_root),
                   HUB_DESKTOP_PERF_OUT=str(attempt / "desktop-timing.jsonl"))
    result = {"mode": mode, "index": index}
    desktop = qa.start([str(args.desktop)], args.desktop.parent, run_env, attempt / "desktop.log")
    try:
        qa.eventually(lambda: qa.owns_cdp(desktop) and qa.get_json("http://127.0.0.1:19447/json/version"),
                      35, "owned WebView2 CDP listener")
        node_env = dict(env, HUB_QA_PLAYWRIGHT=str(args.playwright_module),
                        HUB_QA_SYNTHETIC_ADMIN_PASSWORD=os.environ["HUB_QA_SYNTHETIC_ADMIN_PASSWORD"])
        with (attempt / "probe.log").open("xb") as fd:
            result["probeExit"] = subprocess.run(
                [args.node, str(qa.HERE / "assistant_startup_probe.cjs"), mode, nonce, str(attempt)],
                env=node_env, cwd=root, timeout=180, stdin=subprocess.DEVNULL, stdout=fd,
                stderr=subprocess.STDOUT, check=False).returncode
        startup = attempt / "startup.json"
        if startup.is_file():
            result["startup"] = {k: v for k, v in json.loads(startup.read_text(encoding="utf-8")).items() if k != "frames"}
    except (RuntimeError, OSError, subprocess.TimeoutExpired) as error:
        result["launchError"] = type(error).__name__
    finally:
        normal = desktop.poll() is None and qa.request_window_close(desktop.pid)
        try:
            result["desktopExit"] = desktop.wait(timeout=20) if normal else desktop.poll()
        except subprocess.TimeoutExpired:
            result["desktopExit"] = None
        finally:
            qa.stop(desktop)
    result["ok"] = result.get("probeExit") == 0 and result.get("startup", {}).get("ok") is True
    if result["ok"] and args.video:
        try:
            result["video"] = encode_video(attempt)
        except (OSError, subprocess.SubprocessError) as error:
            result["videoError"] = type(error).__name__
    with (root / "runs.jsonl").open("a", encoding="utf-8") as log:
        log.write(json.dumps(result) + "\n")
    print(json.dumps({k: v for k, v in result.items() if k != "startup"}), flush=True)
    return result


def summarize(root, label, results):
    report = {"label": label, "phases": {}}
    for mode in ("fresh", "resume"):
        group = [r for r in results if r["mode"] == mode]
        passed = [r for r in group if r["ok"]]
        timings = {}
        for key in MILESTONES + ("firstResponseMs",):
            samples = sorted(v for r in passed if (v := (r["startup"]["milestonesMs"].get(key)
                                                        if key != "firstResponseMs" else r["startup"]["firstResponseMs"])) is not None)
            if samples:
                timings[key] = {"n": len(samples), "p50": median(samples),
                                "p95NearestRank": samples[(95 * len(samples) + 99) // 100 - 1]}
        report["phases"][mode] = {"executed": len(group), "passed": len(passed), "timingsMs": timings}
    (root / "summary.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return all(p["executed"] == p["passed"] for p in report["phases"].values())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True, type=Path)
    for name in ("desktop", "artifact-root", "gui-public", "frontend-dist", "vite-entry", "playwright-module", "out"):
        parser.add_argument(f"--{name}", required=True, type=Path)
    parser.add_argument("--node", default="node")
    parser.add_argument("--label", required=True)
    parser.add_argument("--pairs", type=int, default=3)
    parser.add_argument("--video", action="store_true")
    args = parser.parse_args()
    for key, value in vars(args).items():
        if isinstance(value, Path):
            setattr(args, key, value.resolve(strict=True))
    if sys.platform != "win32" or not 1 <= args.pairs <= 30:
        parser.error("Windows and 1-30 pairs required")
    if not os.environ.get("HUB_QA_SYNTHETIC_ADMIN_PASSWORD"):
        parser.error("Set the documented local fixture password in HUB_QA_SYNTHETIC_ADMIN_PASSWORD")
    binary = args.desktop.with_name("HUB.Desktop.dll")
    if "HUB_DESKTOP_PERF_BENCH".encode("utf-16le") not in binary.read_bytes():
        parser.error("Use a dedicated PerfBench build, never the installed Release client")
    if args.repo not in args.artifact_root.parents:
        parser.error("Artifact root must be below the specified repo's manifest")
    for port in qa.PORTS:
        if not qa.port_free(port):
            parser.error(f"QA port {port} is already owned; no process will be touched")
    frontend = qa.HERE.parents[1] / "WEB-itinvent" / "frontend"
    root = args.out / f"startup-{args.label}-{uuid4().hex[:8]}"
    root.mkdir()
    print(f"QA evidence: {root}", flush=True)
    (root / "profiles").mkdir()
    staged = root / "backend-data"
    staged.mkdir()
    env = {key: os.environ[key] for key in qa.SAFE_ENV if key in os.environ}
    backend_env = dict(env, PYTHON_DOTENV_DISABLED="1", E2E_BACKEND_PORT="18081", E2E_FRONTEND_PORT="15181",
                       E2E_STATE_NAME=f".state-{root.name}", E2E_HUB_DATA_DIR=str(staged),
                       ROUTERAI_BASE_URL="http://127.0.0.1:18199", ROUTERAI_API_KEY="test-only-synthetic-qa-key",
                       HUB_ASSISTANT_UPSTREAM_BASE_URL="http://127.0.0.1:18199/api/v1",
                       HUB_ASSISTANT_MODEL_AUTO="deepseek-v4.1-flash", PYTEST_USE_LIVE_APP_DATABASE="0",
                       PYTHONUNBUFFERED="1")
    config = root / "vite-qa.mjs"
    config.write_text("export default {envDir:false,preview:{proxy:{'/api':{"
                      "target:'http://127.0.0.1:18081',changeOrigin:true,ws:true}}}}\n", encoding="ascii")
    results = []
    with ExitStack() as cleanup:
        for process_args, cwd, child_env, filename in (
            ([sys.executable, "-u", str(qa.HERE / "assistant_readiness_mock.py"), "--report", str(root / "mock.jsonl")],
             root, env, "mock.log"),
            ([sys.executable, "-u", "e2e/stack/local_backend.py"], frontend, backend_env, "backend.log"),
            ([args.node, str(args.vite_entry), "preview", "--config", str(config), "--outDir", str(args.frontend_dist),
              "--host", "127.0.0.1", "--port", "15181", "--strictPort"], root, env, "frontend.log"),
        ):
            cleanup.callback(qa.stop, qa.start(process_args, cwd, child_env, root / filename))
        qa.eventually(lambda: qa.get_json("http://127.0.0.1:18199/health") == {"qa_mock": True}, 15, "local mock")
        for endpoint in qa.ORIGINS:
            qa.eventually(lambda: qa.get_json(endpoint + "/api/v1/auth/login-mode").get("windows_sso_enabled") is False,
                          60, "password-only loopback QA backend")
        for index in range(1, args.pairs + 1):
            profile = root / "profiles" / str(index)
            profile.mkdir()
            for mode in ("fresh", "resume"):
                result = launch(args, env, root, profile, mode, index, uuid4().hex[:12])
                results.append(result)
                if not result["ok"]:
                    break
            time.sleep(1)
    return 0 if summarize(root, args.label, results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
