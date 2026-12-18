"""Isolated full-wire grouping lab. Standard libraries only, x64 Windows."""
import argparse
import ctypes as ct
import json
import math
import platform
import random
import subprocess
import sys
import tempfile
from array import array
from pathlib import Path
from time import perf_counter_ns as clock

HERE = Path(__file__).resolve().parent
PASSES, WARM, SAMPLES = 3, 5, 60
SIZES = (50, 200, 500, 1000)
PROFILES = ("shared", "mixed", "unique")


def wire(view):
    return json.dumps(view, ensure_ascii=False, separators=(",", ":"))


def baseline(ids, views):
    # publish_views in realtime_side_effects.py, stopping before any publish.
    groups = {}
    for uid in ids:
        view = views.get(uid)
        if isinstance(view, dict):
            groups.setdefault(wire(view), []).append(uid)
    return list(groups.values())


def prepare(ids, views):
    selected, keys = [], []
    for uid in ids:
        view = views.get(uid)
        if isinstance(view, dict):
            selected.append(uid)
            keys.append(wire(view).encode("utf-8"))
    return selected, keys


def python_bytes(ids, keys):
    groups = {}
    for uid, key in zip(ids, keys):
        groups.setdefault(key, []).append(uid)
    return list(groups.values())


def bridge(native, ids, keys):
    n = len(ids)
    if not n:
        return [], 0
    assert n == len(keys)
    recipients = array("Q", ids)
    pointers = (ct.c_char_p * n)(*keys)
    lengths = array("Q", map(len, keys))
    buf = array("Q", [0]) * (2 * n + 1)
    end = native(n, recipients.buffer_info()[0], pointers, lengths.buffer_info()[0], buf.buffer_info()[0])
    assert 1 < end <= len(buf)
    groups = []
    i = 1
    while i < end:
        stop = i + 1 + buf[i]
        assert i + 1 < stop <= end
        groups.append(buf[i + 1:stop].tolist())
        i = stop
    return groups, buf[0]


def fixture(n, profile):
    ids = [10003 + i * 13 for i in range(n)]
    random.Random(n).shuffle(ids)
    conversations, counts = {}, {}
    stamp = "2026-01-01T00:00:00Z"
    for i, uid in enumerate(ids):
        # Author and 1 / 12 / n-1 peer variants. Different partitions per event.
        k = i
        if profile == "shared" and i:
            k = 1
        elif profile == "mixed" and i:
            k = 1 + (i - 1) % 12
        unread = (1 + (i * 7 + i // 12) % 12) if profile == "mixed" and i else k
        view = dict(
            id="lab", kind="group", title="Обсуждение", avatar_url=None, created_at=stamp,
            updated_at=stamp, last_message_at=stamp, last_message_seq=1024, last_message_id="m",
            viewer_last_read_seq=1024-k, last_message_preview="Готово, проверяем сегодня ✅",
            last_message_is_own=not i, last_message_delivery_status=None,
            unread_count=k, unread_mention_count=k % 2, member_count=n, online_member_count=n,
            is_pinned=k % 4 == 2, is_muted=k % 3 == 2, muted_until=None, is_archived=False,
            pinned_message_id=None, pinned_at=None, viewer_member_role="moderator" if k == 3 else "member",
            member_preview=[dict(id=p, full_name=f"Участник {p}") for p in ids[:3]],
            direct_peer=None, is_support=False, ai_bot_id=None, slow_mode_seconds=0,
            members_send_files=True, viewer_restricted=k % 5 == 4, viewer_restricted_until=None,
        )
        conversations[uid] = dict(conversation=view, reason="message_created")
        counts[uid] = dict(messages_unread_total=unread, conversations_unread=int(unread > 0),
                           mentions_unread_total=unread % 2)
    return ids, (conversations, counts)


def verify(native, ids, views, expected=None):
    selected, keys = prepare(ids, views)
    # Independent oracle: partition by linear full-byte equality, not by hash/role.
    distinct, groups = [], []
    for uid, key in zip(selected, keys):
        if key not in distinct:
            distinct.append(key)
            groups.append([])
        groups[distinct.index(key)].append(uid)
    if expected is not None:
        assert groups == expected
    assert baseline(ids, views) == python_bytes(selected, keys) == bridge(native, selected, keys)[0] == groups
    for group in groups:
        representative = wire(views[group[0]])
        assert all(wire(views[uid]) == representative for uid in group)
    return groups, sum(map(len, keys))


def controls(native):
    ids, events = fixture(50, "shared")
    a, b, c = 2**40 + 17, 5, 810
    cases = 0
    for base, changes in (
        (events[0][ids[1]]["conversation"], dict(
            is_pinned=True, is_muted=True, muted_until="2026-01-02T00:00:00Z", is_archived=True,
            viewer_last_read_seq=17, viewer_member_role="owner", viewer_restricted=True,
            viewer_restricted_until="2026-01-03T00:00:00Z", unread_count=8, unread_mention_count=0,
            last_message_is_own=True, future_private={"nested": [False, "ё\x00"]})),
        (events[1][ids[1]], dict(messages_unread_total=9, conversations_unread=4, mentions_unread_total=2)),
        (dict(is_own=False, delivery_status=None, read_by_count=0),
         dict(is_own=True, delivery_status="read", read_by_count=2)),
        (dict(x=False, y="нейтрально"), dict(x=0, y="нейтрально\x00")),
    ):
        for key, value in changes.items():
            changed = {**base, key: value}
            # Missing view, non-dict and non-target are never implicitly delivered.
            verify(native, [a, 11, b, 13, c], {c: base, 12: base, a: base, b: changed, 13: None},
                   [[a, c], [b]])
            cases += 1
    verify(native, [b, c, b], {b: dict(x=1, y=2), c: dict(y=2, x=1)}, [[b, b], [c]])
    verify(native, [a, b], {c: {}}, [])
    return cases + 2


def sample(native, ids, events, expected, reverse):
    # Each full path starts with the same dicts. Make fresh, unhashed bytes
    # on both sides; never reuse Python bytes' cached hash between samples.
    times = dict(py_full=0, rust_full=0, py_bytes=0, rust_bytes=0, rust_bridge=0)
    for views, wanted in zip(events, expected):
        for path in (("rust", "bytes", "py") if reverse else ("py", "bytes", "rust")):
            if path == "py":
                start = clock()
                result = baseline(ids, views)
                times["py_full"] += clock() - start
            elif path == "bytes":
                selected, keys = prepare(ids, views)
                start = clock()
                result = python_bytes(selected, keys)
                times["py_bytes"] += clock() - start
                del selected, keys
            else:
                start = clock()
                selected, keys = prepare(ids, views)
                packed = clock()
                result, kernel = bridge(native, selected, keys)
                finish = clock()
                del selected, keys
                times["rust_full"] += clock() - start
                times["rust_bytes"] += kernel
                times["rust_bridge"] += finish - packed
            assert result == wanted
            del result
    times["boundary"] = times["rust_bridge"] - times["rust_bytes"]
    times["full_delta"] = times["rust_full"] - times["py_full"]
    return times


def quantiles(values):
    ordered = sorted(values)
    return [round(ordered[math.ceil(p * len(values)) - 1] / 1000, 2) for p in (.5, .95, .99)]


def run(dll):
    assert ct.sizeof(ct.c_size_t) == array("Q").itemsize == 8
    native = ct.CDLL(str(dll)).group_wire
    native.argtypes = [ct.c_size_t, ct.c_void_p, ct.POINTER(ct.c_char_p), ct.c_void_p, ct.c_void_p]
    native.restype = ct.c_size_t
    results = dict(python=platform.python_version(), controls=controls(native), passes=PASSES,
                   warmup=WARM, samples_per_pass=SAMPLES, cases={})
    cases = [(n, profile) for n in SIZES for profile in PROFILES]
    for step in range(PASSES):
        random.Random(step).shuffle(cases)
        for n, profile in cases:
            ids, events = fixture(n, profile)
            expected, sizes = zip(*(verify(native, ids, views) for views in events))
            counts = list(map(len, expected))
            assert counts == [{"shared": 2, "mixed": 13, "unique": n}[profile]] * 2
            case = results["cases"].setdefault(f"{n}:{profile}", dict(groups=counts, bytes=sizes, runs_ns=[]))
            rows = []
            for i in range(-WARM, SAMPLES):
                row = sample(native, ids, events, expected, (i + step) % 2)
                if i >= 0:
                    rows.append(row)
            case["runs_ns"].append({key: [row[key] for row in rows] for key in rows[0]})
    for case in results["cases"].values():
        runs = case["runs_ns"]
        case["p50_p95_p99_us"] = {key: quantiles([x for r in runs for x in r[key]]) for key in runs[0]}
    return results


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Checks require assertions")
    parser = argparse.ArgumentParser()
    arg = parser.add_mutually_exclusive_group(required=True)
    arg.add_argument("--rustc", type=Path, help="Absolute path to installed rustc.exe (not rustup)")
    arg.add_argument("--dll", type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.dll:
        print(json.dumps(run(args.dll)))
    else:
        compiler = subprocess.check_output([args.rustc, "-V"], text=True).strip()
        # Only the new build directory is temporary. The child releases its DLL on exit.
        with tempfile.TemporaryDirectory(prefix="p17_rust_build_", dir=HERE) as tmp:
            dll = Path(tmp) / "p17_rust.dll"
            subprocess.run([args.rustc, "--edition=2021", "--crate-type=cdylib", "-O", "-C", "panic=abort",
                            HERE / "p17_rust.rs", "-o", dll], cwd=tmp, check=True)
            build_bytes = sum(p.stat().st_size for p in Path(tmp).rglob("*") if p.is_file())
            data = json.loads(subprocess.check_output([sys.executable, "-I", "-B", __file__, "--dll", dll]))
        print(json.dumps(dict(compiler=compiler, build_bytes=build_bytes, **data), ensure_ascii=True))
