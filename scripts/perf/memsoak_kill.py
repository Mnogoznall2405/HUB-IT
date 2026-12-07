import sys
import time
import socket
import psutil

# kill orphaned memsoak fixture processes. matches are on full command lines;
# this script must run as a file so its own cmdline does not contain the patterns.
patterns = ["mem" + "ory_soak", "mem" + "soak-out"]
killed = []
for p in psutil.process_iter(["name", "cmdline"]):
    try:
        cl = " ".join(p.cmdline() or [])
        if any(pat in cl for pat in patterns) and p.pid != psutil.Process().pid:
            p.kill()
            killed.append((p.pid, p.name()))
    except Exception:
        pass
time.sleep(2)
# second pass for tree leftovers (webview children etc.)
for p in psutil.process_iter(["name", "cmdline"]):
    try:
        cl = " ".join(p.cmdline() or [])
        if "memsoak-out" in cl:
            try:
                p.kill()
                killed.append((p.pid, p.name()))
            except Exception:
                pass
    except Exception:
        pass
time.sleep(2)
print("killed", killed)
for port in (18081, 15181, 18199, 19447):
    s = socket.socket()
    try:
        s.connect(("127.0.0.1", port))
        print(port, "BUSY")
    except OSError:
        print(port, "free")
    finally:
        s.close()
