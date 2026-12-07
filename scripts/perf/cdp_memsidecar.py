"""CDP memory sidecar: samples per-renderer metrics from the live WebView2 CDP port
during a memsoak run. Independent of the driver - run after desktop boot.

Usage: python cdp_memsidecar.py <outfile.jsonl> [duration_s] [port]
Writes one json line per sample: t, target url fragment, performance metrics.
"""
import json
import sys
import time
import urllib.request

import websocket  # websocket-client; bundled with python envs that have playwright deps? fallback below

def get_targets(port):
    with urllib.request.urlopen('http://127.0.0.1:%d/json/list' % port, timeout=5) as r:
        return json.loads(r.read().decode('utf-8'))

def main():
    out = sys.argv[1]
    duration = float(sys.argv[2]) if len(sys.argv) > 2 else 900
    port = int(sys.argv[3]) if len(sys.argv) > 3 else 19447
    t0 = time.time()
    fh = open(out, 'w', encoding='utf-8')
    # targetId -> ws connection cache
    conns = {}
    while time.time() - t0 < duration:
        now = time.time() - t0
        try:
            targets = get_targets(port)
        except Exception:
            time.sleep(5)
            continue
        pages = [t for t in targets if t.get('type') == 'page']
        for t in pages:
            tid = t['id']
            url = t.get('url', '')[:110]
            if tid not in conns:
                try:
                    ws = websocket.create_connection(t['webSocketDebuggerUrl'], timeout=5)
                    ws.send(json.dumps({'id': 1, 'method': 'Performance.enable'}))
                    ws.recv()
                    conns[tid] = ws
                except Exception:
                    continue
            ws = conns[tid]
            try:
                ws.send(json.dumps({'id': 2, 'method': 'Performance.getMetrics'}))
                while True:
                    msg = json.loads(ws.recv())
                    if msg.get('id') == 2:
                        break
                metrics = {m['name']: m['value'] for m in msg['result']['metrics']}
                rec = {
                    't': round(now, 1),
                    'target': tid,
                    'url': url,
                    'jsHeapUsed': round(metrics.get('JSHeapUsedSize', 0) / 1048576, 1),
                    'jsHeapTotal': round(metrics.get('JSHeapTotalSize', 0) / 1048576, 1),
                    'documents': metrics.get('Documents', 0),
                    'nodes': metrics.get('Nodes', 0),
                    'jsListeners': metrics.get('JSEventListeners', 0),
                    'layouts': metrics.get('LayoutCount', 0),
                    'taskDuration': round(metrics.get('TaskDuration', 0), 2),
                    'frames': metrics.get('Frames', 0),
                }
                fh.write(json.dumps(rec) + '\n')
            except Exception:
                try:
                    conns.pop(tid).close()
                except Exception:
                    conns.pop(tid, None)
        fh.flush()
        time.sleep(5)
    fh.close()

if __name__ == '__main__':
    main()
