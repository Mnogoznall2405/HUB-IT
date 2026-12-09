"""compare.py — paired statistical comparison of two benchmark runs (variant A vs B).

Methodology per R4 (ledger): end-state pass rates with Wilson CIs, McNemar exact test
on paired task-trial outcomes, cost-per-solved shift, noise-floor honesty. Verdicts are
stated as decidable/undecidable — differences under the noise floor are reported as such,
never as improvements.
"""
from __future__ import annotations

import json
import math
import os
import sys


def wilson_ci(successes: int, n: int, z: float = 1.96) -> tuple[float, float]:
    if n == 0:
        return 0.0, 0.0
    p = successes / n
    denom = 1 + z * z / n
    center = (p + z * z / (2 * n)) / denom
    margin = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denom
    return max(0.0, center - margin), min(1.0, center + margin)


def mcnemar_exact(b: int, c: int) -> float:
    """Exact binomial two-sided p-value for McNemar discordant pairs b/c."""
    n = b + c
    if n == 0:
        return 1.0
    k = min(b, c)
    prob = sum(math.comb(n, i) for i in range(0, k + 1)) / (2 ** (n - 1))
    return min(1.0, prob)


def load_run(path: str) -> dict:
    with open(path, encoding='utf-8') as fh:
        return json.load(fh)


def compare(run_a_path: str, run_b_path: str) -> dict:
    a = load_run(run_a_path)
    b = load_run(run_b_path)
    ra = {(r['task'], r['trial']): r for r in a['records']}
    rb = {(r['task'], r['trial']): r for r in b['records']}
    paired_keys = sorted(set(ra) & set(rb))
    both_pass = sum(1 for k in paired_keys if ra[k]['passed'] and rb[k]['passed'])
    only_a = sum(1 for k in paired_keys if ra[k]['passed'] and not rb[k]['passed'])
    only_b = sum(1 for k in paired_keys if not ra[k]['passed'] and rb[k]['passed'])
    neither = sum(1 for k in paired_keys if not ra[k]['passed'] and not rb[k]['passed'])
    p_mcnemar = mcnemar_exact(only_a, only_b)

    def agg(records):
        n = len(records)
        p = sum(1 for r in records if r['passed'])
        cost = sum(float(r.get('cost') or 0.0) for r in records)
        tools = sum(len(r.get('tool_calls') or []) for r in records)
        wall = sum(float(r.get('wall') or 0.0) for r in records)
        llm = sum(int(r.get('llm_requests') or 0) for r in records)
        return {'n': n, 'passed': p, 'pass_at1': round(p / n, 3) if n else 0.0,
                'wilson95': [round(x, 3) for x in wilson_ci(p, n)],
                'total_cost': round(cost, 4), 'cost_per_solved': round(cost / p, 4) if p else None,
                'total_tool_calls': tools, 'mean_tools_per_run': round(tools / n, 2) if n else 0.0,
                'mean_wall': round(wall / n, 1) if n else 0.0,
                'mean_llm_requests': round(llm / n, 2) if n else 0.0}

    recs_a = list(ra.values())
    recs_b = list(rb.values())
    sa, sb = agg(recs_a), agg(recs_b)

    # per-task cost/tool deltas (paired by task, summed over trials)
    per_task = {}
    tasks = sorted({k[0] for k in paired_keys})
    for t in tasks:
        ra_t = [ra[k] for k in paired_keys if k[0] == t]
        rb_t = [rb[k] for k in paired_keys if k[0] == t]
        per_task[t] = {
            'cost_a': round(sum(float(r.get('cost') or 0) for r in ra_t), 3),
            'cost_b': round(sum(float(r.get('cost') or 0) for r in rb_t), 3),
            'tools_a': sum(len(r.get('tool_calls') or []) for r in ra_t),
            'tools_b': sum(len(r.get('tool_calls') or []) for r in rb_t),
            'pass_a': sum(1 for r in ra_t if r['passed']),
            'pass_b': sum(1 for r in rb_t if r['passed']),
            'of': len(ra_t),
        }

    verdict = {
        'pass_rate_decidable': p_mcnemar < 0.05 and (only_a + only_b) >= 5,
        'mcnemar_p': round(p_mcnemar, 4),
        'discordant': {'only_a': only_a, 'only_b': only_b, 'both': both_pass, 'neither': neither},
        'noise_note': ('McNemar needs >=5 discordant pairs for any power; pass-rate differences '
                       'under ~10pp at this scale are undecidable. Cost/tool-count shifts are '
                       'decidable at smaller n when effect is large and consistent across tasks.'),
    }
    return {'variant_a': a.get('summary', {}).get('variant'), 'variant_b': b.get('summary', {}).get('variant'),
            'summary_a': sa, 'summary_b': sb, 'paired': len(paired_keys),
            'mcnemar': verdict, 'per_task': per_task}


def main():
    if len(sys.argv) < 3:
        print('usage: python compare.py run-a.json run-b.json')
        return 1
    out = compare(sys.argv[1], sys.argv[2])
    print(json.dumps(out, ensure_ascii=False, indent=1))
    dest = os.path.join(os.path.dirname(sys.argv[1]),
                        f"compare-{out['variant_a']}-vs-{out['variant_b']}-{int(os.path.getmtime(sys.argv[2]))}.json")
    with open(dest, 'w', encoding='utf-8') as fh:
        json.dump(out, fh, ensure_ascii=False, indent=1)
    print('saved:', dest)
    return 0


if __name__ == '__main__':
    sys.exit(main())
