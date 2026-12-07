"""Measure bun runtime memory floor: trivial idle script vs hello-world vs nothing.
Cheap reference points for decomposing the shim's 290 MiB idle floor."""
import subprocess
import time
import psutil
import sys

BUN = 'C:/Project/HUB-IT-assistant-readiness/artifacts/opencode/build/bun-1.4.4/bun-windows-x64/bun.exe'

MIB = 1048576.0


def measure(label, args, wait=4.0):
    proc = subprocess.Popen([BUN] + args, stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(wait)
    try:
        p = psutil.Process(proc.pid)
        mem = p.memory_info()
        print(f"{label:34s} private {mem.private / MIB:7.1f} MiB rss {mem.rss / MIB:7.1f} MiB")
    except psutil.NoSuchProcess:
        print(f"{label:34s} exited")
    finally:
        try:
            proc.kill()
        except Exception:
            pass
    time.sleep(0.5)


measure("empty eval idle loop", ["-e", "setInterval(()=>{},1000)"])
measure("empty eval nothing", ["-e", "0"])
measure("console.log hello", ["-e", "console.log(1);setInterval(()=>{},1000)"])
# a trivial http server - closer to a real service baseline
measure("trivial serve", ["-e", "Bun.serve({fetch(){return new Response('x')},port:0});setInterval(()=>{},1000)"])
