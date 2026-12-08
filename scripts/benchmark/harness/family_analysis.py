"""family_analysis.py — person-family tool-call pattern comparison across variants.

V2 primary metric per V2_DESIGN measurement protocol: tool-selection discipline is a
process metric — which person-family tools get called for person-family tasks, how many
calls per episode, how much waste (duplicate/irrelevant siblings). Outcome pass-rate is
the guardrail, not the primary signal.

Usage: python family_analysis.py run-a.json run-b.json [run-c.json ...]
"""
import json
import sys
from collections import Counter

PERSON_FAMILY = {
    'hub_itinvent_employee_search': 'employee_search',
    'hub_itinvent_employee_find': 'employee_search',
    'hub_itinvent_user_by_name': 'user_by_name',
    'hub_itinvent_user_full_context': 'user_full_context',
    'hub_directory_people_search': 'directory',
    'hub_directory_department_get': 'directory_aux',
    'hub_chat_users_search': 'chat_users',
    'hub_ad_user_password_status': 'ad_password',
    'hub_ad_mailbox_password_status': 'ad_mailbox',
    'hub_itinvent_employee_list_equipment': 'list_equipment',
}
# person-family TASKS: episodes whose prompt is a person-lookup shape
PERSON_TASKS = {'emp-search-001', 'sibling-precision-001'}


def load(path):
    d = json.load(open(path, encoding='utf-8'))
    import os
    name = d.get('variant') or os.path.basename(path).replace('run-', '').rsplit('-', 1)[0]
    return name, d.get('records', [])


def analyze(variant, records):
    per_task = {}
    for r in records:
        task = r.get('task', '?')
        calls = [t.get('tool', '') for t in r.get('tool_calls', [])]
        fam = Counter(PERSON_FAMILY.get(c) for c in calls if c in PERSON_FAMILY)
        entry = per_task.setdefault(task, {'episodes': 0, 'passed': 0, 'fam_calls': Counter(),
                                           'total_calls': 0, 'cost': 0.0})
        entry['episodes'] += 1
        entry['passed'] += 1 if r.get('passed') else 0
        entry['fam_calls'].update(fam)
        entry['total_calls'] += len(calls)
        entry['cost'] += r.get('cost') or 0.0
    return per_task


def main(paths):
    variants = [load(p) for p in paths]
    out = {}
    for variant, records in variants:
        per_task = analyze(variant, records)
        summary = {}
        for task in sorted(per_task):
            e = per_task[task]
            n = max(e['episodes'], 1)
            summary[task] = {
                'pass': '%d/%d' % (e['passed'], n),
                'mean_total_tools': round(e['total_calls'] / n, 2),
                'cost_per_ep': round(e['cost'] / n, 3),
                'person_family_per_ep': {k: round(v / n, 2) for k, v in sorted(e['fam_calls'].items())},
            }
        # discipline metric on person tasks: canonical-vs-waste split
        person_eps = [r for r in records if r.get('task') in PERSON_TASKS]
        if person_eps:
            canon = Counter()
            waste = Counter()
            for r in person_eps:
                for t in r.get('tool_calls', []):
                    f = PERSON_FAMILY.get(t.get('tool', ''))
                    if f == 'directory':
                        canon[f] += 1
                    elif f:
                        # wrong-source for pure-HR questions (stale itinvent data / overkill)
                        # or irrelevant siblings (chat/ad) — both are the confusion target
                        waste[f] += 1
            out[variant] = {'per_task': summary,
                            'person_tasks_canonical_calls': dict(canon),
                            'person_tasks_waste_calls': dict(waste),
                            'waste_ratio': round(sum(waste.values()) / max(sum(canon.values()) + sum(waste.values()), 1), 3)}
        else:
            out[variant] = {'per_task': summary}
    print(json.dumps(out, ensure_ascii=False, indent=1))


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    main(sys.argv[1:])
