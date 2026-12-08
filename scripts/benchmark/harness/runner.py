"""runner.py — benchmark batch orchestration: tasks x trials, grading, the mandatory report triple.

Usage:
  python runner.py --tasks tasks/dev --trials 1 --variant v0 [--mock] [--only task-id]

Report discipline (binding, per HARNESS_DESIGN.md): pass@1 with Wilson CI, pass^k,
cost-per-solved — differences under the noise floor are printed as undecidable.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'fixtures'))

import yaml

from episode import run_episode
from score import grade_episode
from shim_runner import HarnessBroker, Capture
from mcp_hub_fixture import FixtureMcpServer


def wilson_ci(successes: int, n: int, z: float = 1.96) -> tuple[float, float]:
    if n == 0:
        return 0.0, 0.0
    p = successes / n
    denom = 1 + z * z / n
    center = (p + z * z / (2 * n)) / denom
    margin = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denom
    return max(0.0, center - margin), min(1.0, center + margin)


def load_tasks(tasks_dir: str, only: str | None = None) -> list[dict]:
    tasks = []
    for fn in sorted(os.listdir(tasks_dir)):
        if not fn.endswith(('.yaml', '.yml')):
            continue
        with open(os.path.join(tasks_dir, fn), encoding='utf-8') as fh:
            task = yaml.safe_load(fh)
        if only and task.get('id') != only:
            continue
        tasks.append(task)
    return tasks


def _run_one_unit(task: dict, trial: int, variant: str, runtime_dir: str,
                  work_root: str, capture_dir: str, gateway_base_url: str,
                  llm_handler_factory, include_docs_mcp: bool,
                  timeout_seconds: int, build_prompt: str | None,
                  catalog_path: str | None, corpus_overlay_path: str | None = None) -> dict:
    """One (task, trial) unit fully isolated: own fixture server, broker, capture, workspace.
    Isolation is what makes parallel execution measurement-safe."""
    mcp = FixtureMcpServer(catalog_path=catalog_path, corpus_overlay_path=corpus_overlay_path).start()
    capture = Capture(os.path.join(capture_dir, 'broker-' + task['id'] + f'-t{trial}-{variant}.jsonl'))
    broker = HarnessBroker(capture)
    if llm_handler_factory is not None:
        broker.llm_handler = llm_handler_factory()
    try:
        result = run_episode(
            task, runtime_dir, work_root, capture_dir,
            gateway_base_url, mcp, broker,
            llm_handler=None,  # already set on broker
            include_docs_mcp=include_docs_mcp,
            timeout_seconds=timeout_seconds,
            variant=variant,
            build_prompt=build_prompt,
        )
        workspace = result.workspace or work_root
        grading = grade_episode(task, result, workspace, mcp.state)
        # cost/token accounting — mandatory report dimension (cost-per-solved)
        # program rule: absent usage is UNKNOWN, never zero consumption.
        # streams cancelled by the shim after finish_reason lose the trailing usage chunk —
        # coverage is reported honestly and cost aggregations exclude unknown episodes.
        usage_rows = [r.get('usage') for r in result.llm_requests if r.get('usage')]
        n_req = len(result.llm_requests)
        usage_coverage = (len(usage_rows) / n_req) if n_req else None
        usage_known = bool(usage_rows)
        prompt_tokens = sum(int(u.get('prompt_tokens') or 0) for u in usage_rows) if usage_known else None
        cached_tokens = sum(int((u.get('prompt_tokens_details') or {}).get('cached_tokens') or 0) for u in usage_rows) if usage_known else None
        completion_tokens = sum(int(u.get('completion_tokens') or 0) for u in usage_rows) if usage_known else None
        cost = sum(float(u.get('cost') or 0.0) for u in usage_rows) if usage_known else None
        record = {
            'task': task['id'], 'trial': trial, 'variant': variant,
            'passed': grading['passed'], 'outcome': result.idle_outcome,
            'wall': result.wall_seconds, 'timed_out': result.timed_out,
            'error': result.error, 'grading': grading,
            'llm_requests': len(result.llm_requests),
            'tool_calls': [{'tool': c.get('tool'), 'args_keys': sorted((c.get('args') or {}).keys())[:6],
                            'source': c.get('source'), 'status': c.get('status'),
                            'args_preview': json.dumps(c.get('args') or {}, ensure_ascii=False)[:120]} for c in result.tool_calls],
            'tokens': {'prompt': prompt_tokens, 'cached': cached_tokens, 'completion': completion_tokens},
            'cost': round(cost, 6) if cost is not None else None,
            'usage_coverage': usage_coverage,
            'capture': result.capture_path,
            'final_text_preview': result.final_assistant_text[:300],
        }
    except Exception as exc:
        record = {'task': task['id'], 'trial': trial, 'variant': variant,
                  'passed': False, 'error': f'harness: {exc}'[:300]}
    finally:
        capture.close()
        try:
            mcp.stop()
        except Exception:
            pass
    return record


def run_batch(tasks: list[dict], trials: int, variant: str, runtime_dir: str,
              work_root: str, capture_dir: str, gateway_base_url: str,
              llm_handler_factory=None, include_docs_mcp: bool = True,
              timeout_seconds: int = 240, build_prompt: str | None = None,
              catalog_path: str | None = None, parallel: int = 1,
              corpus_overlay_path: str | None = None) -> dict:
    """parallel>1 runs (task,trial) units in a thread pool — each unit fully isolated
    (own fixture server/workspace/shim). Serial (parallel=1) remains the official
    measurement mode; parallel is for iteration speed — wall-time metrics get noisy
    under contention, cost/pass/token metrics stay valid (documented in HARNESS_DESIGN)."""
    os.makedirs(work_root, exist_ok=True)
    os.makedirs(capture_dir, exist_ok=True)
    units = [(task, trial) for task in tasks for trial in range(trials)]
    run_records = []
    if parallel <= 1:
        for task, trial in units:
            record = _run_one_unit(task, trial, variant, runtime_dir, work_root, capture_dir,
                                   gateway_base_url, llm_handler_factory, include_docs_mcp,
                                   timeout_seconds, build_prompt, catalog_path, corpus_overlay_path)
            run_records.append(record)
            print(f"[{task['id']} t{trial}] passed={record['passed']} wall={record.get('wall')} err={record.get('error')}")
    else:
        import concurrent.futures
        with concurrent.futures.ThreadPoolExecutor(max_workers=parallel) as pool:
            futures = {
                pool.submit(_run_one_unit, task, trial, variant, runtime_dir, work_root, capture_dir,
                            gateway_base_url, llm_handler_factory, include_docs_mcp,
                            timeout_seconds, build_prompt, catalog_path, corpus_overlay_path): (task, trial)
                for task, trial in units
            }
            for fut in concurrent.futures.as_completed(futures):
                task, trial = futures[fut]
                try:
                    record = fut.result()
                except Exception as exc:
                    record = {'task': task['id'], 'trial': trial, 'variant': variant,
                              'passed': False, 'error': f'harness-worker: {exc}'[:300]}
                run_records.append(record)
                print(f"[{task['id']} t{trial}] passed={record['passed']} wall={record.get('wall')} err={record.get('error')}")
    return {'records': run_records, 'variant': variant, 'trials': trials}


def summarize(batch: dict) -> dict:
    records = batch['records']
    by_task: dict[str, list[dict]] = {}
    for r in records:
        by_task.setdefault(r['task'], []).append(r)
    total_runs = len(records)
    total_pass = sum(1 for r in records if r['passed'])
    pass_at1 = total_pass / total_runs if total_runs else 0.0
    lo, hi = wilson_ci(total_pass, total_runs)
    # pass^k: fraction of tasks where ALL trials passed
    k = batch['trials']
    passk_tasks = sum(1 for rs in by_task.values() if all(r['passed'] for r in rs))
    pass_k = passk_tasks / len(by_task) if by_task else 0.0
    cost_rows = [float(r['cost']) for r in records if r.get('cost') is not None]
    total_cost = sum(cost_rows) if cost_rows else 0.0
    cost_per_solved = (total_cost / total_pass) if total_pass else None
    cache_hit_rate = None
    tp = sum(int((r.get('tokens') or {}).get('prompt') or 0) for r in records)
    tc = sum(int((r.get('tokens') or {}).get('cached') or 0) for r in records)
    if tp:
        cache_hit_rate = round(tc / tp, 3)
    return {
        'variant': batch['variant'],
        'tasks': len(by_task),
        'runs': total_runs,
        'pass_at1': round(pass_at1, 3),
        'wilson95': [round(lo, 3), round(hi, 3)],
        f'pass^{k}': round(pass_k, 3),
        'total_cost': round(total_cost, 4),
        'cost_per_solved': round(cost_per_solved, 4) if cost_per_solved is not None else None,
        'cache_hit_rate': cache_hit_rate,
        'noise_note': 'at n<40 tasks the Wilson CI is ±15-20pp; differences under ~10pp are undecidable without paired stats',
        'per_task': {t: {'pass': sum(1 for r in rs if r['passed']), 'of': len(rs)} for t, rs in sorted(by_task.items())},
    }


def main():
    ap = argparse.ArgumentParser()
    bench_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    ap.add_argument('--tasks', default=os.path.join(bench_root, 'tasks', 'dev'))
    ap.add_argument('--trials', type=int, default=1)
    ap.add_argument('--variant', default='v0')
    ap.add_argument('--only', default=None)
    ap.add_argument('--mock', action='store_true')
    ap.add_argument('--live', action='store_true', help='forward completions to the real provider (production-resolved chain)')
    ap.add_argument('--key-env', default=r'C:/Project/HUB-IT-runtime-44960165/.env',
                    help='env file holding the provider key (never logged or committed)')
    ap.add_argument('--key-name', default='OPENCODE_GO_API_KEY')
    ap.add_argument('--upstream', default='https://opencode.ai/zen/go/v1',
                    help='production-resolved upstream (routerai primary per V0-first measurement)')
    ap.add_argument('--live-model', default='deepseek-v4.1-flash',
                    help='production-resolved chat model per V0-first measurement')
    ap.add_argument('--runtime', default=r'C:/Project/HUB-IT-prototype-assistant/artifacts/runtime')
    ap.add_argument('--work', default=r'C:/Temp/bench_work')
    ap.add_argument('--capture', default=os.path.join(bench_root, 'results'))
    ap.add_argument('--gateway', default='http://127.0.0.1:18401/api/v1/assistant/llm/v1')
    ap.add_argument('--timeout', type=int, default=240)
    ap.add_argument('--no-docs', action='store_true')
    ap.add_argument('--build-prompt-file', default=None,
                    help='text file replacing the production agents.build.prompt — experiment variants only; '
                         'absence means stock production prompt (V0)')
    ap.add_argument('--catalog', default=None,
                    help='tool catalog JSON overriding the canonical production render — V2 experiment channel')
    ap.add_argument('--parallel', type=int, default=1,
                    help='worker count for (task,trial) units; >1 is iteration mode only — official measurements stay serial')
    ap.add_argument('--corpus-overlay', default=None,
                    help='corpus overlay JSON merged into fixture data — holdout runs only, never dev')
    args = ap.parse_args()

    tasks = load_tasks(args.tasks, args.only)
    if not tasks:
        print('no tasks matched')
        return 1
    print(f'{len(tasks)} tasks x {args.trials} trials, variant {args.variant}')

    llm_factory = None
    if args.mock:
        from mock_llm import MockLlm
        llm_factory = MockLlm  # instances are callable and carry .requests for accounting
    elif args.live:
        from live_llm import LiveLlm, read_key
        key = read_key(args.key_env, args.key_name)
        model_map = {'auto': args.live_model, 'fast': args.live_model,
                     'reasoning': args.live_model, 'vision': args.live_model}
        upstream = args.upstream.rstrip('/')

        def llm_factory():  # noqa: E731 — one LiveLlm per episode keeps usage attribution clean
            return LiveLlm(key, upstream_base=upstream, model_map=model_map)

    build_prompt = None
    if args.build_prompt_file:
        with open(args.build_prompt_file, encoding='utf-8') as fh:
            build_prompt = fh.read().strip()

    batch = run_batch(
        tasks, args.trials, args.variant, args.runtime, args.work, args.capture,
        args.gateway, llm_handler_factory=llm_factory,
        include_docs_mcp=not args.no_docs, timeout_seconds=args.timeout,
        build_prompt=build_prompt, catalog_path=args.catalog, parallel=args.parallel,
        corpus_overlay_path=args.corpus_overlay,
    )
    summary = summarize(batch)
    out = {'summary': summary, 'records': batch['records']}
    dest = os.path.join(args.capture, f"run-{args.variant}-{int(time.time())}.json")
    os.makedirs(args.capture, exist_ok=True)
    with open(dest, 'w', encoding='utf-8') as fh:
        json.dump(out, fh, ensure_ascii=False, indent=1)
    print(json.dumps(summary, ensure_ascii=False, indent=1))
    print('saved:', dest)
    return 0


if __name__ == '__main__':
    sys.exit(main())
