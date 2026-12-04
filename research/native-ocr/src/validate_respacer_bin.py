#!/usr/bin/env python3
"""Validation harness: binary respacer path must be behaviorally IDENTICAL to legacy text.
Builds two worker-side test programs? No — uses the compiled Ocr.dll directly via a small
C# script-style console executed with dotnet. Simpler: compares wordlist.bin contents
against text-derived expectations in python (format correctness), then the C# behavioral
comparison runs through the test suite."""
import sys, io, struct
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')

def fnv1a(data: bytes) -> int:
    h = 2166136261
    for b in data:
        h = ((h ^ b) * 16777619) & 0xFFFFFFFF
    return h

# 1. verify the binary format roundtrips: probe a sample of words from the txt source
data = open('C:/Project/ocr-research-artifacts/wordlists/wordlist.bin', 'rb').read()
assert data[:8] == b'HUBWLD01', 'bad magic'
version, wordCount, tableSize, charsBytes = struct.unpack('<IIII', data[8:24])
total = struct.unpack('<q', data[24:32])[0]
bucketsOff = 32
entriesOff = bucketsOff + tableSize * 4
charsOff = entriesOff + wordCount * 20
print(f'header: v{version} words {wordCount} table {tableSize} chars {charsBytes} total {total}')

def lookup(word):
    wb = word.encode('utf-16-le')
    h = fnv1a(wb)
    idx = h & (tableSize - 1)
    probes = 0
    while True:
        e = struct.unpack('<i', data[bucketsOff + idx*4: bucketsOff + idx*4+4])[0]
        if e < 0:
            return None, probes
        eoff = entriesOff + e * 20
        eh, echars, elen = struct.unpack('<IIH', data[eoff:eoff+10])
        cnt = struct.unpack('<q', data[eoff+12:eoff+20])[0]
        if eh == h and elen == len(word):
            stored = data[charsOff+echars: charsOff+echars+elen*2].decode('utf-16-le')
            if stored == word:
                return cnt, probes
        idx = (idx + 1) & (tableSize - 1)
        probes += 1
        if probes > tableSize:
            return None, probes

# sample words spanning frequency range + probe cost stats
import random
random.seed(42)
sample = []
counts_src = {}
for f in ['ru.txt', 'en.txt']:
    for line in open(f'C:/Project/ocr-research-artifacts/wordlists/{f}', encoding='utf-8', errors='replace'):
        sp = line.find(' ')
        if sp <= 0:
            continue
        w = line[:sp].strip().lower()
        try:
            c = int(line[sp+1:].strip())
        except ValueError:
            continue
        if w and (w not in counts_src or c > counts_src[w]):
            counts_src[w] = c
words = list(counts_src.keys())
sample = random.sample(words, 300) + ['the', 'и', 'в', 'не', 'document', 'исполнитель']
errors = 0
probe_sum = 0
for w in sample:
    cnt, probes = lookup(w)
    probe_sum += probes
    if cnt != counts_src[w]:
        errors += 1
        if errors < 5:
            print(f'MISMATCH {w}: bin {cnt} vs txt {counts_src[w]}')
# absent words must not be found
for w in ['zxqwkjh', 'несуществующееслово999', 'aaabbbccc']:
    cnt, _ = lookup(w)
    if cnt is not None:
        errors += 1
        print(f'FALSE POSITIVE: {w}')
print(f'roundtrip: {len(sample)+3-0} probes, errors {errors}, avg extra probes {probe_sum/max(1,len(sample)):.2f}')
print('FORMAT VALIDATION', 'PASS' if errors == 0 else 'FAIL')
