# Selection simulator — measures principled candidate-selection rules over rowstrip data.
# Rules are evidence-driven and corpus-agnostic: agreement, script consistency,
# charset validity, digit purity by column-type inference. No string-specific fitting.
import json, sys, io, re
from collections import Counter

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")

results_path = sys.argv[1] if len(sys.argv) > 1 else "C:/Project/ocr-research-artifacts/rowstrip-full.jsonl"
manifest_path = "C:/Project/ocr-research-artifacts/corpus-main-v3/manifest.jsonl"

truth = {}
for line in open(manifest_path, encoding="utf-8"):
    m = json.loads(line)
    rows = m.get("expected", {}).get("tableRows")
    if rows:
        truth[m["id"]] = rows

norm = lambda s: " ".join(str(s).split())

# homoglyph normalization FOR COMPARISON ONLY (never emitted): map lookalikes to a canonical
# fold so that "CF252A" and "СF252А" compare equal — the goal is agreement detection,
# not text rewriting
HOMO = str.maketrans({
    "А": "A", "В": "B", "С": "C", "Е": "E", "К": "K", "М": "M", "Н": "H", "О": "O",
    "Р": "P", "Т": "T", "Х": "X", "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "х": "x", "у": "y", "м": "m", "н": "h", "в": "b", "к": "k", "т": "t",
})
def fold(s):
    return norm(s).translate(HOMO).lower()

def script_consistent(word):
    """letters within one word should be single-script; digits/punct neutral"""
    cyr = lat = 0
    for ch in word:
        if "а" <= ch.lower() <= "я" or ch.lower() in "ё":
            cyr += 1
        elif "a" <= ch.lower() <= "z":
            lat += 1
    return not (cyr > 0 and lat > 0)

def validity(text):
    """principled validity score — higher is more trustworthy"""
    t = norm(text)
    if not t:
        return 0.0
    score = 1.0
    # ruling-line artifacts: brackets/pipes at token edges are geometry noise from table rules
    if re.search(r"(^|[\s])[\[\]|{}]", t) or re.search(r"[\[\]|{}]($|[\s])", t) or t.startswith("[") or t.endswith("]"):
        score -= 0.45
    # mixed-script alphabetic words are a strong OCR error signature
    words = [w for w in re.split(r"[\s/]+", t) if re.search(r"[a-zA-Zа-яА-ЯёЁ]", w)]
    if words:
        inconsistent = sum(1 for w in words if not script_consistent(w))
        score -= 0.35 * inconsistent / len(words)
    return score

def is_numericish(t):
    return bool(re.fullmatch(r"[\d\s]+[.,]?\d*", norm(t).replace(" ", ""))) and any(ch.isdigit() for ch in t)

def typefit(text, coltype):
    # does the candidate fit the inferred column type — principled prior, not instance fitting
    t = norm(text)
    if not t:
        return 0.5  # empty is neutral — could be a legitimately empty cell
    if coltype == "numeric":
        return 1.0 if is_numericish(t) else 0.0
    return 0.5  # no prior for non-numeric columns

pages = 0
cells_total = 0
base_right = 0

# selection strategies to compare
stats = {
    "corrected": [0, 0],
    "tb6-raw": [0, 0],
    "oracle": [0, 0],
    "agree2": [0, 0],       # any 2+ engine variants agree (folded) → pick consensus; else upstream
    "validity": [0, 0],     # pick max-validity among {corrected, tb6}; tie → corrected
    "validity+agree": [0, 0]  # agreement first, validity tiebreak
}
residual = []

for line in open(results_path, encoding="utf-8-sig"):
    line = line.strip()
    if not line:
        continue
    try:
        d = json.loads(line)
    except json.JSONDecodeError:
        print("corrupt line skipped:", line[:60])
        continue
    if d.get("error"):
        continue
    exp = truth.get(d["imageId"])
    if not exp:
        continue
    pages += 1
    # infer column types from upstream values across the table (majority numericish -> numeric)
    colstats = {}
    for cc in d.get("cells", []):
        v = norm(cc.get("corrected") or "")
        if not v:
            continue
        st = colstats.setdefault(cc["col"], [0, 0])
        st[0] += 1
        if is_numericish(v):
            st[1] += 1
    coltypes = {c: ("numeric" if n >= 4 and num / n >= 0.6 else "other") for c, (n, num) in colstats.items()}

    for c in d.get("cells", []):
        r, j = c["row"], c["col"]
        t = norm(exp[r][j]) if r < len(exp) and j < len(exp[r]) else None
        if t is None:
            continue
        cells_total += 1
        corr = norm(c.get("corrected") or "")
        cands = {k: norm(c.get(k) or "") for k in ("tf6", "tf7", "tb6", "tb7", "lite")}
        base_ok = corr == t
        base_right += base_ok

        def score(key, picked):
            stats[key][1] += 1
            if norm(picked) == t:
                stats[key][0] += 1

        score("corrected", corr)
        score("tb6-raw", cands["tb6"])
        # oracle ceiling
        oracle_ok = base_ok or any(v == t for v in cands.values())
        stats["oracle"][1] += 1
        stats["oracle"][0] += oracle_ok

        # agree2: fold-normalized consensus among the 5 variants
        folds = Counter(fold(v) for v in cands.values() if v)
        pick = corr
        if folds:
            top_fold, top_n = folds.most_common(1)[0]
            if top_n >= 2 and fold(corr) != top_fold:
                # consensus disagrees with upstream — pick the raw variant with highest validity among consensus members
                members = [v for v in cands.values() if fold(v) == top_fold]
                consensus = max(members, key=validity)
                # only override when the consensus is not worse-validity than upstream
                if validity(consensus) >= validity(corr) - 0.01:
                    pick = consensus
        score("agree2", pick)

        # validity: straight max-validity of corrected vs tb6
        pick_v = corr if validity(corr) >= validity(cands["tb6"]) - 0.01 else cands["tb6"]
        score("validity", pick_v)

        # validity+agree: if upstream and tb6 fold-agree → upstream (confirmed); else validity pick
        if fold(corr) == fold(cands["tb6"]):
            pick_va = corr
        else:
            pick_va = pick_v
        score("validity+agree", pick_va)

        # type-aware selection:
        # 1. fold-agreement upstream<->any variant -> upstream confirmed
        # 2. consensus (>=3 variants fold-agree) overrides only when it type-fits at least
        #    as well as upstream AND validity is not worse; never override toward type-misfit
        # 3. otherwise upstream (conservative)
        ct = coltypes.get(j, "other")
        if fold(corr) in [fold(v) for v in cands.values() if v]:
            # fold-agreement confirms IDENTITY, not spelling: emit the max-validity form among
            # the agreeing candidates (mixed-script corruption like Cyмma loses to clean Сумма;
            # article CF252A ties with cyrillic-folded forms -> upstream spelling wins the tie)
            agreeing = [corr] + [v for v in cands.values() if v and fold(v) == fold(corr)]
            best_val = max(validity(a) for a in agreeing)
            pick_ta = corr if validity(corr) >= best_val - 0.01 else max(agreeing, key=validity)
        else:
            fcnt = Counter(fold(v) for v in cands.values() if v)
            top_fold, top_n = fcnt.most_common(1)[0] if fcnt else (None, 0)
            pick_ta = corr
            if top_fold and top_n >= 3:
                members = [v for v in cands.values() if fold(v) == top_fold]
                consensus = max(members, key=validity)
                if typefit(consensus, ct) >= typefit(corr, ct) and validity(consensus) >= validity(corr) - 0.01:
                    if typefit(consensus, ct) > 0:
                        pick_ta = consensus
        stats.setdefault("type-aware", [0, 0])
        score("type-aware", pick_ta)

        # type-aware + unanimity: unanimous cross-engine consensus (every non-empty variant
        # fold-agrees, >=3 voices) overrides even type-ties — tf/tb are one family but lite
        # is independent; wrong unanimous consensus is the measured risk
        nonempty = [v for v in cands.values() if v]
        pick_un = pick_ta
        if len(nonempty) >= 3:
            fset = {fold(v) for v in nonempty}
            if len(fset) == 1 and fold(corr) not in fset:
                consensus = max(nonempty, key=validity)
                if validity(consensus) >= validity(corr) - 0.01:
                    pick_un = consensus
        stats.setdefault("type+unanimous", [0, 0])
        score("type+unanimous", pick_un)

        if norm(pick_un) != t and len(residual) < 400:
            residual.append((d["imageId"], r, j, t, corr, cands["tb6"], round(validity(corr), 2), round(validity(cands["tb6"]), 2)))

print(f"pages: {pages}, cells: {cells_total}, upstream-corrected exact: {base_right} ({base_right/max(1,cells_total):.3f})")
print(f"{'strategy':<16} {'exact':>16} {'delta vs base':>14}")
for k, (n, tot) in stats.items():
    print(f"{k:<16} {n}/{tot} = {n/max(1,tot):.3f}  {n - base_right:+d}")

print("--- residual errors under validity+agree ---")
for row in residual[:15]:
    print(f"r{row[1]}c{row[2]}: truth={row[3]!r} corr={row[4]!r} tb6={row[5]!r} val={row[6]}/{row[7]}")
print(f"residual total: {len(residual)}")
