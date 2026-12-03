#!/usr/bin/env python3
"""Binary wordlist generator — kit-build-time tool (research-side).
Format v1 "HUBWLD01" little-endian:
  0:  magic 8 bytes
  8:  u32 version = 1
  12: u32 wordCount
  16: u32 tableSize (power of two)
  20: u32 charsBytes (UTF-16LE chars region byte length)
  24: i64 totalCount (raw, incl duplicates — semantic anchor)
  32: buckets tableSize x i32 (entry index or -1)
  then entries wordCount x 16 bytes: u32 fnv1aHash, u32 charByteOffset, u16 charLen, u16 pad0, u32 count, u32 pad0
  then chars: UTF-16LE concatenated lowercase words
Semantics: cost is NOT stored — runtime recomputes -Math.Log(count/total) with the same
C# Math.Log as the legacy loader, bit-exact behavior preservation. Hash is FNV-1a-32
over the UTF-16LE bytes of the word, identical implementation in C#.
"""
import sys, io, os, struct, hashlib
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')

def fnv1a(data: bytes) -> int:
    h = 2166136261
    for b in data:
        h = ((h ^ b) * 16777619) & 0xFFFFFFFF
    return h

def build(wordlist_dir, out_path):
    counts = {}
    total = 0
    for f in sorted(os.listdir(wordlist_dir)):
        if not f.endswith('.txt'):
            continue
        for line in open(os.path.join(wordlist_dir, f), encoding='utf-8', errors='replace'):
            sp = line.find(' ')
            if sp <= 0:
                continue
            w = line[:sp].strip().lower()
            try:
                c = int(line[sp+1:].strip())
            except ValueError:
                continue
            if not w:
                continue
            total += c
            if w not in counts or c > counts[w]:
                counts[w] = c

    words = sorted(counts.keys())
    n = len(words)
    table_size = 1
    while table_size < n * 2:
        table_size *= 2

    # chars region
    chars = bytearray()
    entries = []
    for w in words:
        wb = w.encode('utf-16-le')
        off = len(chars)
        chars.extend(wb)
        entries.append((fnv1a(wb), off, len(w), counts[w]))

    # open addressing linear probe insert
    buckets = [-1] * table_size
    mask = table_size - 1
    collisions = 0
    maxprobe = 0
    for ei, (h, off, ln, c) in enumerate(entries):
        idx = h & mask
        probe = 0
        while buckets[idx] != -1:
            idx = (idx + 1) & mask
            probe += 1
        buckets[idx] = ei
        collisions += probe
        maxprobe = max(maxprobe, probe)

    with open(out_path, 'wb') as f:
        f.write(b'HUBWLD01')
        f.write(struct.pack('<IIII', 1, n, table_size, len(chars)))
        f.write(struct.pack('<q', total))
        for b in buckets:
            f.write(struct.pack('<i', b))
        for h, off, ln, c in entries:
            if ln > 65535:
                raise ValueError('word too long')
            f.write(struct.pack('<IIHHq', h, off, ln, 0, c))
        f.write(chars)

    size = os.path.getsize(out_path)
    sha = hashlib.sha256(open(out_path, 'rb').read()).hexdigest()
    print(f'words {n} total {total} table {table_size} charsBytes {len(chars)}')
    print(f'collisions {collisions} maxprobe {maxprobe}')
    print(f'size {size} bytes ({size/1048576:.1f} MiB)')
    print(f'sha256 {sha}')
    return n, total

if __name__ == '__main__':
    build('C:/Project/ocr-research-artifacts/wordlists',
          'C:/Project/ocr-research-artifacts/wordlists/wordlist.bin')
