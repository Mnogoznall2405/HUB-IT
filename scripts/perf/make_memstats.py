"""Measurement-only shim memory instrumentation.

Inserts a tiny stats writer into pipe-shim.ts (right after the console reassignment block):
once per second, appends process.memoryUsage() + heap snapshot stats to
<temp>/hub-shim-memstats-<pid>.jsonl. Applied ONLY to measurement builds - never part
of any production patch chain. Cost: one small appendFile per second, unref'd timer.

Bun's process.memoryUsage() reports rss/heapTotal/heapUsed/external/arrayBuffers -
sufficient for the owner's JS-heap-vs-native decomposition:
  js heap ~= heapUsed (and heapTotal for committed arena)
  native-ish ~= private bytes - heapTotal (approximation, documented as such)
"""
import sys

path = sys.argv[1]
src = open(path, encoding='utf-8').read()

anchor = '''for (const method of ["log", "info", "warn", "debug", "error"] as const) {
  console[method] = (...args: unknown[]) => {
    stderrWrite(args.map(String).join(" ") + "\\n")
  }
}
'''
assert anchor in src, 'console reassignment anchor not found'

instrumentation = anchor + '''
// HUB-MEASUREMENT-ONLY memory stats writer. Present exclusively in measurement builds;
// never in production patch chains. Writes memoryUsage once per second so the soak
// driver can split JS heap from native memory without touching the pipe protocol.
{
  const memstatsTarget = "hub-shim-memstats-" + process.pid + ".jsonl"
  const bootMono = process.hrtime.bigint()
  const writeMemstats = () => {
    try {
      const mu = process.memoryUsage()
      const line = JSON.stringify({
        utc: Date.now(),
        monoMs: Number(process.hrtime.bigint() - bootMono) / 1e6,
        rss: mu.rss,
        heapTotal: mu.heapTotal,
        heapUsed: mu.heapUsed,
        external: (mu as { external?: number }).external ?? 0,
        arrayBuffers: (mu as { arrayBuffers?: number }).arrayBuffers ?? 0,
      }) + "\\n"
      fs.appendFile(memstatsTarget, line).catch(() => {})
    } catch {}
  }
  writeMemstats()
  setInterval(writeMemstats, 1000).unref()
}
'''

out = src.replace(anchor, instrumentation, 1)
assert out != src
open(path, 'w', encoding='utf-8', newline='').write(out)
print('memstats instrumentation inserted into', path)
