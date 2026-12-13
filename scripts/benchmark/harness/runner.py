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
        # cost honesty invariant: missing cost fields are UNKNOWN, never zero consumption.
        # the production gateway chain projects usage without the upstream cost field,
        # so gateway-mode episodes report cost=None while token counts stay exact.
        cost_rows = [u.get('cost') for u in usage_rows] if usage_known else []
        cost = sum(float(c) for c in cost_rows) if cost_rows and all(c is not None for c in cost_rows) else None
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
        record['failure_class'] = classify_failure(record)
    except Exception as exc:
        record = {'task': task['id'], 'trial': trial, 'variant': variant,
                  'passed': False, 'error': f'harness: {exc}'[:300], 'failure_class': 'fail_harness'}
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




def classify_failure(record: dict) -> str:
    """Three-way failure attribution per program directive:
    fail_infra (upstream stall/transport — not the model), fail_model (completed but wrong,
    or active loop — the model), fail_harness (measurement pipeline itself).
    Evidence base: streaming investigation — upstream stalls show burst-then-silence;
    an episode that times out while chunks were still arriving shortly before the cutoff
    was ACTIVE (model still generating/looping), one silent before the cutoff was STALLED."""
    err = (record.get('error') or '').lower()
    if err.startswith('harness:'):
        return 'fail_harness'
    infra_markers = ('socket', 'read-timeout', 'read timeout', 'connection', 'econnreset',
                     '502', '503', '504', 'upstream', 'broken pipe', 'econnrefused')
    if any(mk in err for mk in infra_markers):
        return 'fail_infra'
    if record.get('passed'):
        return 'pass'
    if record.get('timed_out'):
        # capture inspection: was the stream silent before the cutoff (stall) or active?
        silence = _terminal_silence_seconds(record.get('capture'))
        if silence is not None and silence >= 30.0:
            return 'fail_infra'
        if silence is not None:
            return 'fail_model'
        return 'fail_infra'  # no capture evidence — timeout without completion is upstream-shaped; conservative
    # completed episodes that failed grading are model failures
    return 'fail_model'


def _terminal_silence_seconds(capture_path):
    """Seconds between the last llm chunk/stream activity and the episode end, from the capture.
    None when the capture cannot be interpreted."""
    import json as _json
    import os as _os
    if not capture_path or not _os.path.exists(capture_path):
        return None
    try:
        last_chunk_t = None
        last_event_t = None
        with open(capture_path, encoding='utf-8', errors='replace') as fh:
            for line in fh:
                try:
                    ev = _json.loads(line)
                except Exception:
                    continue
                t = ev.get('t')
                if not isinstance(t, (int, float)):
                    continue
                last_event_t = t
                kind = str(ev.get('kind') or '')
                if 'chunk' in kind or 'drain' in kind.lower():
                    last_chunk_t = t
        if last_chunk_t is None or last_event_t is None:
            return None
        return max(0.0, last_event_t - last_chunk_t)
    except Exception:
        return None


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
    # cost honesty: with zero cost-instrumented episodes the rate is unknown, not zero —
    # the gateway chain projects usage without upstream cost fields.
    cost_per_solved = (total_cost / total_pass) if (total_pass and cost_rows) else None
    cache_hit_rate = None
    tp = sum(int((r.get('tokens') or {}).get('prompt') or 0) for r in records)
    tc = sum(int((r.get('tokens') or {}).get('cached') or 0) for r in records)
    if tp:
        cache_hit_rate = round(tc / tp, 3)
    # failure attribution split — program directive: infra failures counted separately,
    # never silently discarded, never inflating success. pass_at1 keeps ALL runs in the
    # denominator (honest operational rate); model_pass_rate is a clearly-labelled
    # diagnostic excluding only infrastructure-attributed failures.
    cls_counts = {'pass': 0, 'fail_model': 0, 'fail_infra': 0, 'fail_harness': 0, 'unclassified': 0}
    for r in records:
        if r['passed']:
            cls_counts['pass'] += 1
            continue
        cls = r.get('failure_class') or classify_failure(r)
        cls_counts[cls if cls in cls_counts else 'unclassified'] += 1
    model_scope = total_runs - cls_counts['fail_infra'] - cls_counts['fail_harness']
    model_pass_rate = (total_pass / model_scope) if model_scope else None
    return {
        'variant': batch['variant'],
        'tasks': len(by_task),
        'runs': total_runs,
        'pass_at1': round(pass_at1, 3),
        'wilson95': [round(lo, 3), round(hi, 3)],
        f'pass^{k}': round(pass_k, 3),
        'failure_split': cls_counts,
        'model_pass_rate_excl_infra': round(model_pass_rate, 3) if model_pass_rate is not None else None,
        'infra_failure_rate': round(cls_counts['fail_infra'] / total_runs, 3) if total_runs else None,
        'attribution_note': 'pass_at1 denominator = ALL runs (honest). model_pass_rate_excl_infra is a diagnostic excluding infra/harness failures; both reported, nothing discarded.',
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
    ap.add_argument('--stand', action='store_true',
                    help='FU-1 production-chain mode: completions go through the stand HUB Gateway '
                         'with assistant-grant auth and the live MCP tool catalog is captured at '
                         'batch start. Tool execution stays fixture-backed — no production writes.')
    ap.add_argument('--stand-base', default='http://127.0.0.1:18081',
                    help='stand backend base URL (never production)')
    ap.add_argument('--stand-token-file', default=None,
                    help='file holding a stand session access token; env HUB_STAND_SESSION_TOKEN '
                         'is the alternative. Never committed, never logged. NOTE: harvested '
                         'browser tokens rotate silently — prefer the login flow for long batches.')
    ap.add_argument('--stand-user', default=None,
                    help='stand username for the login flow (durable auth for long batches)')
    ap.add_argument('--stand-password-env', default='HUB_STAND_PASSWORD',
                    help='name of the env var holding the stand password — never the password itself')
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
    elif args.stand:
        from gateway_llm import GatewayLlm
        from stand_client import StandSession, login as stand_login
        token = None
        token_factory = None
        if args.stand_user:
            password = os.environ.get(args.stand_password_env, '')
            if not password:
                print('stand login requires the password in env var %s' % args.stand_password_env)
                return 1

            def token_factory():  # noqa: E731 — re-login keeps re-minting alive for long batches
                return stand_login(args.stand_base, args.stand_user, password)

            token = token_factory()
        if not token and args.stand_token_file:
            with open(args.stand_token_file, encoding='utf-8') as fh:
                token = fh.read().strip()
        token = token or os.environ.get('HUB_STAND_SESSION_TOKEN', '').strip()
        if not token:
            print('stand mode requires --stand-user, --stand-token-file or HUB_STAND_SESSION_TOKEN')
            return 1
        stand_session = StandSession(args.stand_base, token, token_factory=token_factory)

        def llm_factory():  # noqa: E731 — one GatewayLlm per episode keeps usage attribution clean
            return GatewayLlm(stand_session.grant(), stand_base=args.stand_base)

    catalog_path = args.catalog
    if args.stand and not catalog_path:
        # FU-1: the catalog under test is the LIVE render, not the stale committed snapshot.
        # Captured once per batch (the catalog is static per server version) and stored with
        # the run artifacts for audit. Failure is fatal — silently falling back to the stale
        # snapshot would reproduce exactly the measurement defect this migration eliminates.
        from stand_client import fetch_live_catalog as _fetch_catalog
        live_catalog = _fetch_catalog(args.stand_base, stand_session.grant())
        os.makedirs(args.capture, exist_ok=True)
        catalog_path = os.path.join(args.capture, 'live-catalog-%d.json' % int(time.time()))
        with open(catalog_path, 'w', encoding='utf-8') as fh:
            json.dump(live_catalog, fh, ensure_ascii=False, indent=1)
        print('live catalog captured: %d tools -> %s' % (len(live_catalog), catalog_path))

    build_prompt = None
    if args.build_prompt_file:
        with open(args.build_prompt_file, encoding='utf-8') as fh:
            build_prompt = fh.read().strip()

    batch = run_batch(
        tasks, args.trials, args.variant, args.runtime, args.work, args.capture,
        args.gateway, llm_handler_factory=llm_factory,
        include_docs_mcp=not args.no_docs, timeout_seconds=args.timeout,
        build_prompt=build_prompt, catalog_path=catalog_path, parallel=args.parallel,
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
