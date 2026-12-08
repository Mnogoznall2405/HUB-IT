"""analyze_baseline.py — behavioral profiling of a baseline/experiment run file.

Produces the per-task anatomy the program decisions need: cost distribution, tool-call
histograms, sibling/redundancy detection, failure taxonomy, stability across trials.
Usage: python analyze_baseline.py results/run-<variant>-<ts>.json
"""
from __future__ import annotations

import json
import sys
from collections import Counter


def analyze(path: str) -> dict:
    data = json.load(open(path, encoding='utf-8'))
    records = data['records']
    by_task: dict[str, list[dict]] = {}
    for r in records:
        by_task.setdefault(r['task'], []).append(r)

    out = {'variant': data.get('summary', {}).get('variant'), 'tasks': {}}
    all_tools = Counter()
    sibling_family = ('employee_search', 'user_by_name', 'directory_people', 'chat_users', 'user_full_context', 'ad_user')

    for task, rs in sorted(by_task.items()):
        trials = len(rs)
        passes = sum(1 for r in rs if r['passed'])
        costs = [float(r.get('cost') or 0) for r in rs]
        walls = [float(r.get('wall') or 0) for r in rs]
        tool_counts = [len(r.get('tool_calls') or []) for r in rs]
        llm_counts = [int(r.get('llm_requests') or 0) for r in rs]
        tool_hist = Counter()
        redundant = 0
        sibling_calls = 0
        for r in rs:
            seen_pairs = set()
            for c in (r.get('tool_calls') or []):
                name = c.get('tool') or ''
                tool_hist[name] += 1
                all_tools[name] += 1
                pair = (name, c.get('args_preview') or '')
                if pair in seen_pairs:
                    redundant += 1
                seen_pairs.add(pair)
                if any(s in name for s in sibling_family):
                    sibling_calls += 1
        failure_kinds = Counter()
        for r in rs:
            if r['passed']:
                continue
            if r.get('timed_out'):
                failure_kinds['timeout'] += 1
            elif r.get('outcome') not in (None, 'succeeded'):
                failure_kinds['outcome:' + str(r.get('outcome'))] += 1
            elif r.get('error'):
                failure_kinds['error'] += 1
            else:
                failed = [c['check'].get('check') for c in (r.get('grading') or {}).get('checks', []) if not c['ok']]
                failure_kinds['grading:' + '+'.join(failed[:2])] += 1
        out['tasks'][task] = {
            'pass': f'{passes}/{trials}',
            'cost_mean': round(sum(costs) / trials, 3),
            'cost_minmax': [round(min(costs), 3), round(max(costs), 3)],
            'wall_mean': round(sum(walls) / trials, 1),
            'tools_mean': round(sum(tool_counts) / trials, 1),
            'llm_mean': round(sum(llm_counts) / trials, 1),
            'redundant_identical_calls': redundant,
            'sibling_family_calls': sibling_calls,
            'tool_hist': dict(tool_hist.most_common(8)),
            'failures': dict(failure_kinds),
        }
    out['totals'] = {
        'cost': round(sum(float(r.get('cost') or 0) for r in records), 3),
        'episodes': len(records),
        'top_tools': dict(all_tools.most_common(15)),
    }
    return out


if __name__ == '__main__':
    result = analyze(sys.argv[1])
    print(json.dumps(result, ensure_ascii=False, indent=1))
    dest = sys.argv[1].replace('run-', 'analysis-').replace('.json', '') + '.analysis.json'
    json.dump(result, open(dest, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    print('saved:', dest, file=sys.stderr)
