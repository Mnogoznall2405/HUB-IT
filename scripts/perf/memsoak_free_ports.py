import time
import socket
import psutil

# kill whatever listens on the memsoak ports, plus their process trees.
ports = (18081, 15181, 18199, 19447)
victims = set()
for conn in psutil.net_connections(kind="tcp"):
    if conn.status == "LISTEN" and conn.laddr and conn.laddr.port in ports and conn.laddr.ip == "127.0.0.1":
        if conn.pid:
            victims.add(conn.pid)

for pid in sorted(victims):
    try:
        p = psutil.Process(pid)
        print("port owner:", pid, p.name(), " ".join((p.cmdline() or []))[:110])
    except Exception as e:
        print("port owner:", pid, "gone")

for pid in sorted(victims):
    try:
        p = psutil.Process(pid)
        tree = [p] + p.children(recursive=True)
        for node in tree:
            try:
                node.kill()
            except Exception:
                pass
    except Exception:
        pass

time.sleep(2)
for port in ports:
    s = socket.socket()
    try:
        s.connect(("127.0.0.1", port))
        print(port, "BUSY")
    except OSError:
        print(port, "free")
    finally:
        s.close()

# also check for leftover hub desktop instances with memsoak isolated roots
for p in psutil.process_iter(["name", "cmdline"]):
    try:
        if p.name().lower() in ("hub.desktop.exe", "bun.exe", "hub.agenttools.exe"):
            print("leftover:", p.pid, p.name())
    except Exception:
        pass
