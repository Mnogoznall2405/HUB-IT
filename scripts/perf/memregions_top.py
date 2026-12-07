"""Top-N largest committed PRIVATE regions of a process, with per-region detail."""
import ctypes
import ctypes.wintypes as wt
import sys

kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)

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
TYPES = {0x1000000: 'IMAGE', 0x40000: 'MAPPED', 0x20000: 'PRIVATE'}
MIB = 1048576.0

pid = int(sys.argv[1])
h = kernel32.OpenProcess(0x0400 | 0x0010, False, pid)
if not h:
    print('cannot open', ctypes.get_last_error())
    sys.exit(1)

regions = []
addr = 0
mbi = MEMORY_BASIC_INFORMATION64()
while addr < 0x7FFFFFFFFFFF:
    r = kernel32.VirtualQueryEx(h, ctypes.c_ulonglong(addr), ctypes.byref(mbi), ctypes.sizeof(mbi))
    if r == 0:
        break
    if mbi.State == MEM_COMMIT and mbi.Type == 0x20000:  # PRIVATE committed
        regions.append((mbi.RegionSize, mbi.BaseAddress, mbi.AllocationBase, mbi.Protect))
    addr = mbi.BaseAddress + mbi.RegionSize
    if addr == 0:
        break
kernel32.CloseHandle(h)

regions.sort(reverse=True)
print('top committed PRIVATE regions (MiB):')
total = sum(r[0] for r in regions) / MIB
for size, base, abase, prot in regions[:15]:
    own_alloc = 'self' if base == abase else 'part'
    print('  %8.1f MiB  prot %3d  %s' % (size / MIB, prot, own_alloc))
print('count:', len(regions), '| total private committed: %.1f MiB' % total)
big5 = sum(r[0] for r in regions[:5]) / MIB
big10 = sum(r[0] for r in regions[:10]) / MIB
print('top5: %.1f | top10: %.1f' % (big5, big10))
small = sum(r[0] for r in regions if r[0] < 4 * 1048576) / MIB
print('in regions < 4 MiB: %.1f MiB across %d regions' % (small, sum(1 for r in regions if r[0] < 4 * 1048576)))
