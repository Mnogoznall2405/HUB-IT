import glob
import json
import sys

run = sys.argv[1] if len(sys.argv) > 1 else 'C:/Temp/memsoak-out/memsoak-V0-instr-099aa052'
hits = glob.glob(run + '/profile/**/hub-shim-memstats-*.jsonl', recursive=True)
if not hits:
    hits = glob.glob(run + '/memstats-hub-shim-memstats-*.jsonl')
if not hits:
    print('no memstats found in', run)
    sys.exit(1)

rows = [json.loads(l) for l in open(hits[0], encoding='ascii')]
MIB = 1048576.0
print('rows:', len(rows))
print('   t  heapUsed heapTotal     rss external  arrBuf')
step = max(1, len(rows) // 14)
for r in rows[::step]:
    print('%5.0fs %8.1f %8.1f %7.1f %7.1f %7.1f' % (
        r['monoMs'] / 1000, r['heapUsed'] / MIB, r['heapTotal'] / MIB,
        r['rss'] / MIB, r['external'] / MIB, r['arrayBuffers'] / MIB))
r = rows[-1]
print('last:')
print('%5.0fs %8.1f %8.1f %7.1f %7.1f %7.1f' % (
    r['monoMs'] / 1000, r['heapUsed'] / MIB, r['heapTotal'] / MIB,
    r['rss'] / MIB, r['external'] / MIB, r['arrayBuffers'] / MIB))
peak = max(rows, key=lambda x: x['heapUsed'])
print('peak heapUsed: %.1f MiB at %.0fs' % (peak['heapUsed'] / MIB, peak['monoMs'] / 1000))
peakt = max(rows, key=lambda x: x['heapTotal'])
print('peak heapTotal: %.1f MiB at %.0fs' % (peakt['heapTotal'] / MIB, peakt['monoMs'] / 1000))
