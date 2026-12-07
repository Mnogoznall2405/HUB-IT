"""Classify a process's memory regions via VirtualQueryEx.
Usage: python memregions.py <pid>
Groups committed/reserved memory by (Type, State, Protect) and reports totals.
MEM_IMAGE = dll/exe mapped images, MEM_MAPPED = memory-mapped files, MEM_PRIVATE = committed private.
"""
import ctypes
import ctypes.wintypes as wt
import sys
from ctypes import wintypes

kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)

PROCESS_QUERY_INFORMATION = 0x0400
PROCESS_VM_READ = 0x0010

class MEMORY_BASIC_INFORMATION64(ctypes.Structure):
    _fields_ = [
        ('BaseAddress', ctypes.c_ulonglong),
        ('AllocationBase', ctypes.c_ulonglong),
        ('AllocationProtect', wt.DWORD),
        ('__alignment1', wt.DWORD),
        ('RegionSize', ctypes.c_ulonglong),
        ('State', wt.DWORD),
        ('Protect', wt.DWORD),
        ('Type', wt.DWORD),
        ('__alignment2', wt.DWORD),
    ]

MEM_COMMIT = 0x1000
MEM_RESERVE = 0x2000
MEM_FREE = 0x10000
TYPES = {0x1000000: 'IMAGE', 0x40000: 'MAPPED', 0x20000: 'PRIVATE'}
PROTECTS = {1: 'NOACCESS', 2: 'R', 4: 'RW', 8: 'WCOPY', 16: 'X', 32: 'RX', 64: 'RWX', 128: 'EXEC_WCOPY'}

def protect_str(p):
    base = p & 0xFF
    return PROTECTS.get(base, hex(p))

def main():
    pid = int(sys.argv[1])
    h = kernel32.OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, False, pid)
    if not h:
        print('cannot open process', pid, 'err', ctypes.get_last_error())
        sys.exit(1)
    MIB = 1048576.0
    groups = {}
    addr = 0
    mbi = MEMORY_BASIC_INFORMATION64()
    max_addr = 0x7FFFFFFFFFFF
    while addr < max_addr:
        r = kernel32.VirtualQueryEx(h, ctypes.c_ulonglong(addr), ctypes.byref(mbi), ctypes.sizeof(mbi))
        if r == 0:
            break
        if mbi.State in (MEM_COMMIT, MEM_RESERVE):
            tname = TYPES.get(mbi.Type, hex(mbi.Type))
            sname = 'commit' if mbi.State == MEM_COMMIT else 'reserve'
            key = (tname, sname, protect_str(mbi.Protect))
            g = groups.setdefault(key, [0, 0])
            g[0] += mbi.RegionSize
            g[1] += 1
        addr = mbi.BaseAddress + mbi.RegionSize
        if addr == 0:
            break
    kernel32.CloseHandle(h)

    print('%-8s %-8s %-12s %10s %6s' % ('type', 'state', 'protect', 'MiB', 'regions'))
    total_commit = 0.0
    rows = sorted(groups.items(), key=lambda kv: -kv[1][0])
    for (tname, sname, prot), (size, n) in rows:
        print('%-8s %-8s %-12s %10.1f %6d' % (tname, sname, prot, size / MIB, n))
        if sname == 'commit':
            total_commit += size / MIB
    print('total committed (all types): %.1f MiB' % total_commit)
    priv = sum(v[0] / MIB for k, v in groups.items() if k[0] == 'PRIVATE' and k[1] == 'commit')
    img = sum(v[0] / MIB for k, v in groups.items() if k[0] == 'IMAGE' and k[1] == 'commit')
    mp = sum(v[0] / MIB for k, v in groups.items() if k[0] == 'MAPPED' and k[1] == 'commit')
    print('PRIVATE committed: %.1f | IMAGE committed: %.1f | MAPPED committed: %.1f' % (priv, img, mp))

if __name__ == '__main__':
    main()
