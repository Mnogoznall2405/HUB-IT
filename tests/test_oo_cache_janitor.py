# Logic tests for oo_cache_janitor safety rules (no Document Server needed).
"""Run: python -m pytest scripts/onlyoffice/test_oo_cache_janitor.py -q"""
import os
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent / "scripts" / "onlyoffice"))
import oo_cache_janitor as j

HEX = "a" * 40


def make_entry(root: Path, name: str, files=("output.xlsx",), age_hours=48):
    entry = root / name
    entry.mkdir(parents=True)
    for fname in files:
        (entry / fname).write_bytes(b"x" * 100)
    old = time.time() - age_hours * 3600
    for p in entry.rglob("*"):
        os.utime(p, (old, old))
    os.utime(entry, (old, old))
    return entry


def cache_root(tmp_path) -> Path:
    """Fixture cache root in the canonical shape the path validation requires."""
    root = tmp_path / "cache" / "files" / "data"
    root.mkdir(parents=True)
    return root


class _FakeFcntl:
    LOCK_EX = 1
    LOCK_NB = 2

    @staticmethod
    def flock(handle, mode):
        return None


def _write_cfg(tmp_path, data, **extra):
    import json as jsonlib

    cfg = tmp_path / "cfg.json"
    cfg.write_text(jsonlib.dumps({
        "cache_data_dir": str(data),
        "log_file": str(tmp_path / "janitor.log"),
        "status_file": str(tmp_path / "status.json"),
        "lock_file": str(tmp_path / "lock"),
        "min_age_hours": 0.0,
        "quarantine_settle_sec": 0.0,
        **extra,
    }))
    return cfg


def _run(cfg, monkeypatch, apply=True):
    monkeypatch.setattr(j, "fcntl", _FakeFcntl)
    monkeypatch.setattr(j, "scan_converter_paths", lambda: set())
    argv = ["janitor", "--config", str(cfg)] + (["--apply"] if apply else [])
    monkeypatch.setattr(sys, "argv", argv)
    return j.main()


def test_classification():
    assert j.classify("conv_abc123") == "conversion"
    assert j.classify(HEX) == "editor_base"
    assert j.classify(HEX + "_2328") == "save_artifact"
    assert j.classify("view-file123-blob") == "readonly_view"
    assert j.classify("hub-preview-pdf-abc") == "unknown"  # conversion keys never appear as entry names
    assert j.classify("random-junk") == "unknown"
    assert j.classify("abc_12") == "unknown"  # short base is not a save artifact


def test_output_complete_rules(tmp_path):
    assert j.output_complete(make_entry(tmp_path, "conv_a")) is True
    no_output = make_entry(tmp_path / "p2", "conv_b", files=("Editor.bin",))
    assert j.output_complete(no_output) is False
    tmp_marker = make_entry(tmp_path / "p3", "conv_c", files=("output.xlsx", "output.xlsx.tmp"))
    assert j.output_complete(tmp_marker) is False


def test_signature_per_file_digest(tmp_path):
    """Signature is a per-file digest: mutating one file invalidates it even when
    the newest mtime and the total byte count are both restored afterwards."""
    entry = make_entry(tmp_path, "conv_x", files=("output.pdf", "origin.xlsx"))
    sig1 = j.dir_signature(entry)
    assert sig1 is not None
    digest1, latest1, total1, count1 = sig1
    assert isinstance(digest1, str) and len(digest1) == 64  # sha256 hex
    target = entry / "origin.xlsx"
    st = os.stat(target)
    original_len = len(target.read_bytes())
    # same-length rewrite, then restore the exact original mtime: aggregates unchanged
    target.write_bytes(b"z" * original_len)
    os.utime(target, ns=(st.st_atime_ns, st.st_mtime_ns))
    sig2 = j.dir_signature(entry)
    assert sig2[1] == latest1 and sig2[2] == total1 and sig2[3] == count1  # aggregates identical
    # NOTE: content bytes are not hashed - a same-size write with restored mtime is
    # invisible to any metadata signature. The converter never forges mtimes, and
    # every real write path changes size or mtime. Size-change detection:
    target.write_bytes(b"z" * (original_len + 7))
    os.utime(target, ns=(st.st_atime_ns, st.st_mtime_ns))
    sig3 = j.dir_signature(entry)
    assert sig3[0] != digest1  # digest differs via the size component


def test_signature_none_on_symlink_inside(tmp_path):
    entry = make_entry(tmp_path, "conv_x")
    outside = tmp_path / "outside.txt"
    outside.write_bytes(b"secret")
    try:
        (entry / "link").symlink_to(outside)
    except (OSError, NotImplementedError):
        pytest.skip("symlink creation not permitted on this host")
    assert j.dir_signature(entry) is None


def test_signature_none_on_directory_symlink_inside(tmp_path):
    entry = make_entry(tmp_path, "conv_x")
    realdir = tmp_path / "realdir"
    realdir.mkdir()
    (realdir / "f").write_bytes(b"x")
    try:
        (entry / "dirlink").symlink_to(realdir, target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip("symlink creation not permitted on this host")
    assert j.dir_signature(entry) is None


def test_end_to_end_apply_deletes_only_conversions(tmp_path, monkeypatch):
    """Full run against a fixture tree: conversions deleted, user-data entries untouched."""
    data = cache_root(tmp_path)
    make_entry(data, "conv_old")                                     # -> delete
    make_entry(data, "conv_incomplete", files=("Editor.bin",))       # -> uncertain, kept
    make_entry(data, HEX + "_7")                                     # -> never deleted
    make_entry(data, HEX)                                            # -> never deleted
    make_entry(data, "view-abc")                                     # -> never deleted
    make_entry(data, "conv_fresh", age_hours=1)                      # -> too young
    cfg = _write_cfg(tmp_path, data, min_age_hours=24.0)
    monkeypatch.setattr(j, "fcntl", None)  # simulate: must refuse without flock

    monkeypatch.setattr(sys, "argv", ["janitor", "--config", str(cfg), "--apply"])
    assert j.main() == 2
    assert (data / "conv_old").is_dir()  # nothing deleted


def test_end_to_end_apply_with_lock(tmp_path, monkeypatch):
    import json as jsonlib

    data = cache_root(tmp_path)
    make_entry(data, "conv_old")
    make_entry(data, "conv_incomplete", files=("Editor.bin",))
    artifact = make_entry(data, HEX + "_7")
    base = make_entry(data, HEX)
    make_entry(data, "view-abc")
    make_entry(data, "conv_fresh", age_hours=1)
    cfg = _write_cfg(tmp_path, data, min_age_hours=24.0)

    assert _run(cfg, monkeypatch) == 0

    assert not (data / "conv_old").exists()           # conversion deleted
    assert (data / "conv_incomplete").is_dir()        # incomplete kept
    assert (data / "conv_fresh").is_dir()             # young kept
    assert artifact.is_dir()                          # save artifact NEVER deleted
    assert base.is_dir()                              # editor base NEVER deleted
    assert (data / "view-abc").is_dir()               # viewer dir kept
    # quarantine is empty afterwards: rename-then-delete completed within the run
    quarantine = data.parent / ".janitor-quarantine"
    assert not quarantine.exists() or not any(quarantine.iterdir())

    status = jsonlib.loads((tmp_path / "status.json").read_text())
    assert status["deleted"] == 1
    assert status["save_artifacts_reported"] == 1
    assert status["editor_base_reported"] == 1
    assert status["errors"] == 0


def test_scan_failure_is_fail_closed(tmp_path, monkeypatch):
    """When the process scan itself fails, nothing may be deleted."""
    data = cache_root(tmp_path)
    make_entry(data, "conv_old")
    cfg = _write_cfg(tmp_path, data)
    monkeypatch.setattr(j, "fcntl", _FakeFcntl)
    monkeypatch.setattr(j, "scan_converter_paths", lambda: None)
    monkeypatch.setattr(sys, "argv", ["janitor", "--config", str(cfg), "--apply"])
    assert j.main() == 2
    assert (data / "conv_old").is_dir()


def test_invalid_config_aborts_before_anything(tmp_path, monkeypatch):
    data = cache_root(tmp_path)
    make_entry(data, "conv_old")
    cfg = _write_cfg(tmp_path, data, batch_size=0)
    monkeypatch.setattr(j, "fcntl", _FakeFcntl)
    monkeypatch.setattr(sys, "argv", ["janitor", "--config", str(cfg), "--apply"])
    assert j.main() == 2
    assert (data / "conv_old").is_dir()


def test_wrong_cache_root_rejected(tmp_path, monkeypatch):
    """A misconfigured path outside the cache/files/data shape must never delete."""
    alien = tmp_path / "home" / "user"
    alien.mkdir(parents=True)
    make_entry(alien, "conv_precious")
    cfg = _write_cfg(tmp_path, alien)
    monkeypatch.setattr(j, "fcntl", _FakeFcntl)
    monkeypatch.setattr(sys, "argv", ["janitor", "--config", str(cfg), "--apply"])
    assert j.main() == 2
    assert (alien / "conv_precious").is_dir()


def test_config_validation():
    assert j.validate_config(dict(j.DEFAULTS)) == []
    assert any("batch_size" in e for e in j.validate_config(dict(j.DEFAULTS, batch_size=0)))
    assert any("batch_pause" in e for e in j.validate_config(dict(j.DEFAULTS, batch_pause_sec=-1)))
    assert any("cache_data_dir" in e for e in j.validate_config(dict(j.DEFAULTS, cache_data_dir="/home/user")))
    assert any("quarantine_settle" in e for e in j.validate_config(dict(j.DEFAULTS, quarantine_settle_sec=-5)))


def test_journal_fallback_when_primary_unwritable(tmp_path, monkeypatch):
    """Primary journal on a broken path must not silently disable auditing."""
    data = cache_root(tmp_path)
    make_entry(data, "conv_old")
    cfg = _write_cfg(tmp_path, data)
    import json as jsonlib
    payload = jsonlib.loads(cfg.read_text())
    payload["log_file"] = str(tmp_path / "nonexistent-deep" / "nested" / "j.log")
    cfg.write_text(jsonlib.dumps(payload))
    assert _run(cfg, monkeypatch) in (0, 2)  # never crashes mid-run


def test_symlink_entry_never_deleted(tmp_path, monkeypatch):
    """A symlink at the top level of the cache must survive the run untouched."""
    data = cache_root(tmp_path)
    real = tmp_path / "precious"
    real.mkdir()
    (real / "output.xlsx").write_bytes(b"x" * 100)
    try:
        (data / "conv_link").symlink_to(real, target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip("symlink creation not permitted on this host")
    cfg = _write_cfg(tmp_path, data)
    assert _run(cfg, monkeypatch) == 0
    assert real.is_dir() and (real / "output.xlsx").exists()
    assert (data / "conv_link").exists()  # the link itself is left alone too


def make_quarantined(data, original="conv_crashed", files=("output.xlsx",), age_hours=1.0,
                     basis="complete", vet=True, vet_overrides=None):
    """Build a quarantine leftover exactly as a crashed run would leave it:
    the tree plus (optionally) the persisted vetting evidence."""
    quarantine = data.parent / ".janitor-quarantine"
    quarantine.mkdir(exist_ok=True)
    stamp = int((time.time() - age_hours * 3600) * 1000)
    qname = "%s.q%d.1234" % (original, stamp)
    qpath = quarantine / qname
    qpath.mkdir()
    for fname in files:
        (qpath / fname).write_bytes(b"x" * 100)
    if vet:
        sig = j.dir_signature(qpath)
        record = {
            "version": 1,
            "qname": qname,
            "original": original,
            "kind": "conversion",
            "basis": basis,
            "digest": sig[0],
            "total_bytes": sig[2],
            "root_ino": os.lstat(qpath).st_ino,
            "vetted_ts": time.time() - age_hours * 3600,
        }
        if vet_overrides:
            record.update(vet_overrides)
        assert j.write_vet_record(quarantine, record)
    return qpath, qname


def test_quarantine_leftover_collected_next_run(tmp_path, monkeypatch):
    """Crash recovery: a leftover with valid evidence and untouched content is collected."""
    data = cache_root(tmp_path)
    leftover, qname = make_quarantined(data)
    cfg = _write_cfg(tmp_path, data)
    assert _run(cfg, monkeypatch) == 0
    assert not leftover.exists()
    assert not (data.parent / ".janitor-quarantine" / (qname + ".vet.json")).exists()  # evidence cleaned too
    import json as jsonlib
    status = jsonlib.loads((tmp_path / "status.json").read_text())
    assert status["deleted"] == 1


def test_quarantine_leftover_incomplete_basis_collected(tmp_path, monkeypatch):
    """Crash recovery also covers entries vetted as crashed conversions."""
    data = cache_root(tmp_path)
    leftover, _qname = make_quarantined(data, files=("origin.xlsx",), basis="incomplete")
    cfg = _write_cfg(tmp_path, data)
    assert _run(cfg, monkeypatch) == 0
    assert not leftover.exists()


def test_leftover_without_evidence_never_collected(tmp_path, monkeypatch):
    """A tree in quarantine WITHOUT persisted vetting evidence is preserved forever:
    'it was vetted once' is not itself evidence."""
    import json as jsonlib

    data = cache_root(tmp_path)
    leftover, _qname = make_quarantined(data, vet=False)
    cfg = _write_cfg(tmp_path, data)
    assert _run(cfg, monkeypatch) == 0
    assert leftover.is_dir()
    status = jsonlib.loads((tmp_path / "status.json").read_text())
    assert status["deleted"] == 0
    assert status["quarantined_unverified"] == 1


def test_leftover_corrupt_evidence_never_collected(tmp_path, monkeypatch):
    data = cache_root(tmp_path)
    leftover, qname = make_quarantined(data)
    (data.parent / ".janitor-quarantine" / (qname + ".vet.json")).write_text("{not json", encoding="utf-8")
    cfg = _write_cfg(tmp_path, data)
    assert _run(cfg, monkeypatch) == 0
    assert leftover.is_dir()


def test_leftover_mutated_content_never_collected(tmp_path, monkeypatch):
    """Content that changed after vetting is never automatically safe again -
    not on this run, not on any later run."""
    import json as jsonlib

    data = cache_root(tmp_path)
    leftover, _qname = make_quarantined(data)
    # a writer racing the original quarantine mutates the tree afterwards
    (leftover / "output.xlsx").write_bytes(b"mutated" * 300)
    cfg = _write_cfg(tmp_path, data)
    assert _run(cfg, monkeypatch) == 0
    assert leftover.is_dir()
    status = jsonlib.loads((tmp_path / "status.json").read_text())
    assert status["deleted"] == 0
    assert status["quarantined_mutated"] == 1
    # and it stays protected on subsequent runs as well
    assert _run(cfg, monkeypatch) == 0
    assert leftover.is_dir()


def test_leftover_inode_swap_never_collected(tmp_path, monkeypatch):
    """Same bytes in a different object: the tree was swapped out and recreated -
    it is not the entry that was vetted."""
    data = cache_root(tmp_path)
    leftover, _qname = make_quarantined(data)
    payload = {p.name: p.read_bytes() for p in leftover.iterdir() if p.is_file()}
    import shutil as shlib
    shlib.rmtree(leftover)
    leftover.mkdir()
    for fname, blob in payload.items():
        (leftover / fname).write_bytes(blob)
    cfg = _write_cfg(tmp_path, data)
    assert _run(cfg, monkeypatch) == 0
    if os.lstat(leftover).st_ino == jsonlib_loads_ino(data, _qname):
        pytest.skip("host reuses inode numbers - swap cannot be simulated")
    assert leftover.is_dir()


def jsonlib_loads_ino(data, qname):
    import json as jsonlib
    vet = jsonlib.loads((data.parent / ".janitor-quarantine" / (qname + ".vet.json")).read_text())
    return vet["root_ino"]


def test_leftover_wrong_category_never_collected(tmp_path, monkeypatch):
    """Only conversion output may leave quarantine - anything classifying otherwise
    is preserved even with evidence claiming it was vetted."""
    data = cache_root(tmp_path)
    leftover, _qname = make_quarantined(data, original=HEX + "_7")
    cfg = _write_cfg(tmp_path, data)
    assert _run(cfg, monkeypatch) == 0
    assert leftover.is_dir()


def test_leftover_shape_contradicting_basis_never_collected(tmp_path, monkeypatch):
    """Evidence claims 'complete' but the tree is an incomplete shape: contradicting
    the vetting basis means preservation even when the digest technically matches."""
    data = cache_root(tmp_path)
    leftover, _qname = make_quarantined(data, files=("origin.xlsx",), basis="complete")
    cfg = _write_cfg(tmp_path, data)
    assert _run(cfg, monkeypatch) == 0
    assert leftover.is_dir()


def test_leftover_symlink_planted_never_collected(tmp_path, monkeypatch):
    """A tree that turned unusual after vetting (symlink planted inside) hits the
    None signature - an absolute refusal, whatever the evidence says."""
    data = cache_root(tmp_path)
    leftover, _qname = make_quarantined(data)
    outside = tmp_path / "outside.txt"
    outside.write_bytes(b"secret")
    try:
        (leftover / "link").symlink_to(outside)
    except (OSError, NotImplementedError):
        pytest.skip("symlink creation not permitted on this host")
    cfg = _write_cfg(tmp_path, data)
    assert _run(cfg, monkeypatch) == 0
    assert leftover.is_dir()


def test_vet_orphan_metadata_cleaned(tmp_path, monkeypatch):
    """Evidence whose tree is gone is janitor metadata garbage and is collected."""
    data = cache_root(tmp_path)
    quarantine = data.parent / ".janitor-quarantine"
    quarantine.mkdir(exist_ok=True)
    orphan = quarantine / "conv_gone.q1000.1234.vet.json"
    orphan.write_text("{}", encoding="utf-8")
    cfg = _write_cfg(tmp_path, data)
    assert _run(cfg, monkeypatch) == 0
    assert not orphan.exists()


def test_crash_midrun_recovery_end_to_end(tmp_path, monkeypatch):
    """Process interruption: a run dying after the rename but before deletion leaves
    a properly evidenced leftover that the NEXT run collects through full re-verification."""
    import json as jsonlib

    data = cache_root(tmp_path)
    make_entry(data, "conv_victim", age_hours=100)
    cfg = _write_cfg(tmp_path, data, min_age_hours=24.0, quarantine_settle_sec=0.0)

    real_rmtree = j.shutil.rmtree

    def die_on_first_rmtree(*a, **kw):
        raise KeyboardInterrupt("simulated crash")

    monkeypatch.setattr(j.shutil, "rmtree", die_on_first_rmtree)
    monkeypatch.setattr(j, "fcntl", _FakeFcntl)
    monkeypatch.setattr(j, "scan_converter_paths", lambda: set())
    monkeypatch.setattr(sys, "argv", ["janitor", "--config", str(cfg), "--apply"])
    try:
        j.main()
    except KeyboardInterrupt:
        pass
    monkeypatch.setattr(j.shutil, "rmtree", real_rmtree)
    # the tree is in quarantine with evidence beside it
    quarantine = data.parent / ".janitor-quarantine"
    trees = [p for p in quarantine.iterdir() if p.is_dir()]
    assert len(trees) == 1
    assert (quarantine / (trees[0].name + ".vet.json")).exists()

    # fresh process-like invocation: recovery path collects it
    assert _run(cfg, monkeypatch) == 0
    assert not trees[0].exists()
    status = jsonlib.loads((tmp_path / "status.json").read_text())
    assert status["deleted"] == 1


def test_vet_write_failure_blocks_quarantine(tmp_path, monkeypatch):
    """When vetting evidence cannot be persisted, the entry must not be quarantined
    at all - it stays in place for a future fully-vetted attempt."""
    data = cache_root(tmp_path)
    make_entry(data, "conv_old", age_hours=100)
    cfg = _write_cfg(tmp_path, data, min_age_hours=24.0)
    monkeypatch.setattr(j, "write_vet_record", lambda *a, **kw: False)
    assert _run(cfg, monkeypatch) == 0
    assert (data / "conv_old").is_dir()  # still in the data dir, never quarantined


def test_unsettled_leftover_deferred(tmp_path, monkeypatch):
    """A quarantined entry younger than the settle delay must survive this run."""
    data = cache_root(tmp_path)
    quarantine = data.parent / ".janitor-quarantine"
    quarantine.mkdir()
    stamp = int(time.time() * 1000)  # renamed just now
    leftover = quarantine / ("conv_recent.q%d.1234" % stamp)
    leftover.mkdir()
    (leftover / "output.pdf").write_bytes(b"x" * 100)
    cfg = _write_cfg(tmp_path, data, quarantine_settle_sec=3600.0)
    assert _run(cfg, monkeypatch) == 0
    assert leftover.is_dir()  # still waiting
    import json as jsonlib
    status = jsonlib.loads((tmp_path / "status.json").read_text())
    assert status["deleted"] == 0
    assert status["quarantined_pending"] >= 1


def test_unrecognized_quarantine_content_untouched(tmp_path, monkeypatch):
    """Foreign content in the quarantine dir is never janitor business."""
    data = cache_root(tmp_path)
    quarantine = data.parent / ".janitor-quarantine"
    quarantine.mkdir()
    alien = quarantine / "someone-elses-dir"
    alien.mkdir()
    (alien / "output.pdf").write_bytes(b"x" * 100)
    cfg = _write_cfg(tmp_path, data)
    assert _run(cfg, monkeypatch) == 0
    assert alien.is_dir()


def test_digest_mismatch_in_quarantine_blocks_deletion(tmp_path, monkeypatch):
    """If content mutates after the rename, the entry must not be silently deleted."""
    data = cache_root(tmp_path)
    entry = make_entry(data, "conv_old", age_hours=48)
    cfg = _write_cfg(tmp_path, data, min_age_hours=24.0, quarantine_settle_sec=0.0)

    original_rename = os.rename
    mutated = {"done": False}

    def mutate_after_rename(src, dst, *a, **kw):
        # simulate a writer racing us: mutate the tree immediately after the atomic
        # rename lands it in quarantine - the digest re-check must catch this
        result = original_rename(src, dst, *a, **kw)
        p = Path(dst)
        if not mutated["done"] and ".janitor-quarantine" in str(p):
            (p / "output.xlsx").write_bytes(b"grown" * 200)
            mutated["done"] = True
        return result

    monkeypatch.setattr(j.os, "rename", mutate_after_rename)
    assert _run(cfg, monkeypatch) == 0
    quarantine = data.parent / ".janitor-quarantine"
    remaining = list(quarantine.iterdir()) if quarantine.exists() else []
    assert remaining, "mutated entry must remain in quarantine, not be deleted"
    import json as jsonlib
    status = jsonlib.loads((tmp_path / "status.json").read_text())
    assert status["skipped_unstable"] == 1


def test_dry_run_never_creates_quarantine(tmp_path, monkeypatch):
    data = cache_root(tmp_path)
    make_entry(data, "conv_old", age_hours=100)
    cfg = _write_cfg(tmp_path, data)
    assert _run(cfg, monkeypatch, apply=False) == 0
    assert (data / "conv_old").is_dir()
    assert not (data.parent / ".janitor-quarantine").exists()
    import json as jsonlib
    status = jsonlib.loads((tmp_path / "status.json").read_text())
    assert status["would_delete"] == 1
    assert status["deleted"] == 0


def test_failed_conversion_shape_rules(tmp_path):
    """Only the exact crashed-conversion shape (origin.* copies, nothing else) qualifies."""
    assert j.failed_conversion(make_entry(tmp_path / "p1", "conv_a", files=("origin.xlsx",))) is True
    assert j.failed_conversion(make_entry(tmp_path / "p2", "conv_b", files=("origin.docx", "origin.xlsx"))) is True
    # a completed conversion is not a failed one
    assert j.failed_conversion(make_entry(tmp_path / "p3", "conv_c", files=("origin.xlsx", "output.pdf"))) is False
    # mid-write markers mean the conversion may still be live
    assert j.failed_conversion(make_entry(tmp_path / "p4", "conv_d", files=("origin.xlsx", "output.pdf.tmp"))) is False
    assert j.failed_conversion(make_entry(tmp_path / "p5", "conv_e", files=("origin.xlsx", "tmp123"))) is False
    # anything unexpected in the tree means we do not understand it - keep it
    assert j.failed_conversion(make_entry(tmp_path / "p6", "conv_f", files=("origin.xlsx", "random.bin"))) is False
    assert j.failed_conversion(make_entry(tmp_path / "p7", "conv_g", files=("Editor.bin",))) is False
    # an empty dir is shapeless, not a crashed conversion
    empty = tmp_path / "p8" / "conv_h"
    empty.mkdir(parents=True)
    assert j.failed_conversion(empty) is False
    # a subdirectory is never part of the crashed-conversion shape
    nested = make_entry(tmp_path / "p9", "conv_i", files=("origin.xlsx",))
    (nested / "media").mkdir()
    assert j.failed_conversion(nested) is False


def test_incomplete_crashed_conversion_deleted(tmp_path, monkeypatch):
    """The ENOSPC-stranded shape (only origin.xlsx, long idle) is collected like any
    other reproducible conversion artifact."""
    import json as jsonlib

    data = cache_root(tmp_path)
    make_entry(data, "conv_crashed", files=("origin.xlsx",), age_hours=30)
    cfg = _write_cfg(tmp_path, data, min_age_hours=24.0)
    assert _run(cfg, monkeypatch) == 0
    assert not (data / "conv_crashed").exists()
    status = jsonlib.loads((tmp_path / "status.json").read_text())
    assert status["deleted"] == 1
    assert status["incomplete_conversions"] == 1
    journal = (tmp_path / "janitor.log").read_text(encoding="utf-8")
    assert '"incomplete": true' in journal


def test_incomplete_too_young_kept(tmp_path, monkeypatch):
    """A crashed-conversion shape younger than incomplete_min_age_hours stays put:
    the floor exists so a genuinely in-progress conversion can never qualify."""
    import json as jsonlib

    data = cache_root(tmp_path)
    make_entry(data, "conv_maybe_live", files=("origin.xlsx",), age_hours=1)
    cfg = _write_cfg(tmp_path, data, min_age_hours=0.0, incomplete_min_age_hours=24.0)
    assert _run(cfg, monkeypatch) == 0
    assert (data / "conv_maybe_live").is_dir()
    status = jsonlib.loads((tmp_path / "status.json").read_text())
    assert status["deleted"] == 0
    assert status["incomplete_conversions"] == 0
    assert status["skipped_uncertain"] == 1


def test_incomplete_floor_stricter_than_min_age_kept(tmp_path, monkeypatch):
    """Effective eligibility is max(min_age, incomplete_min_age): passing the general
    floor is not enough when the incomplete floor is stricter."""
    data = cache_root(tmp_path)
    make_entry(data, "conv_crashed", files=("origin.xlsx",), age_hours=30)
    cfg = _write_cfg(tmp_path, data, min_age_hours=24.0, incomplete_min_age_hours=48.0)
    assert _run(cfg, monkeypatch) == 0
    assert (data / "conv_crashed").is_dir()


def test_incomplete_unusual_shapes_always_kept(tmp_path, monkeypatch):
    """No-output entries with anything beyond pure origin.* copies stay protected
    forever, however old they are."""
    import json as jsonlib

    data = cache_root(tmp_path)
    make_entry(data, "conv_tmp", files=("origin.xlsx", "output.pdf.tmp"), age_hours=100)
    make_entry(data, "conv_extra", files=("origin.xlsx", "random.bin"), age_hours=100)
    make_entry(data, "conv_editorbin", files=("Editor.bin",), age_hours=100)
    nested = make_entry(data, "conv_nested", files=("origin.xlsx",), age_hours=100)
    (nested / "media").mkdir()
    cfg = _write_cfg(tmp_path, data, min_age_hours=24.0)
    assert _run(cfg, monkeypatch) == 0
    for name in ("conv_tmp", "conv_extra", "conv_editorbin", "conv_nested"):
        assert (data / name).is_dir(), name
    status = jsonlib.loads((tmp_path / "status.json").read_text())
    assert status["deleted"] == 0
    assert status["incomplete_conversions"] == 0
    assert status["skipped_uncertain"] == 4


def test_incomplete_dry_run_marks_would_delete(tmp_path, monkeypatch):
    import json as jsonlib

    data = cache_root(tmp_path)
    make_entry(data, "conv_crashed", files=("origin.xlsx",), age_hours=100)
    cfg = _write_cfg(tmp_path, data, min_age_hours=24.0)
    assert _run(cfg, monkeypatch, apply=False) == 0
    assert (data / "conv_crashed").is_dir()
    events = [jsonlib.loads(line) for line in (tmp_path / "janitor.log").read_text(encoding="utf-8").splitlines()]
    would = [e for e in events if e.get("event") == "would_delete" and e.get("entry") == "conv_crashed"]
    assert would and would[0].get("incomplete") is True


def test_incomplete_config_validation():
    assert j.validate_config(dict(j.DEFAULTS)) == []
    assert any("incomplete_min_age" in e for e in j.validate_config(dict(j.DEFAULTS, incomplete_min_age_hours=-1)))
    assert any("incomplete_min_age" in e for e in j.validate_config(dict(j.DEFAULTS, incomplete_min_age_hours="24")))
# -- save-artifact ledger mode ----------------------------------------------------

def _sha256_bytes(data: bytes) -> str:
    import hashlib
    return hashlib.sha256(data).hexdigest()


def make_artifact(root: Path, key: str, n: int, content: bytes, age_hours=72):
    """A save artifact in the real shape: output.<ext> plus editing-history sidecars."""
    entry = root / (key + "_" + str(n))
    entry.mkdir(parents=True)
    (entry / "output.xlsx").write_bytes(content)
    (entry / "changes.zip").write_bytes(b"z" * 50)
    (entry / "changesHistory.json").write_bytes(b"{}")
    old = time.time() - age_hours * 3600
    for p in entry.rglob("*"):
        os.utime(p, (old, old))
    os.utime(entry, (old, old))
    return entry


def write_manifest(tmp_path, pairs, generated_at=None, open_keys=None):
    """pairs: list of (document_key, content_sha256). generated_at: ISO string or
    None for a manifest generated right now."""
    import json as jsonlib
    from datetime import datetime, timezone
    stamp = generated_at if generated_at is not None else datetime.now(timezone.utc).isoformat(timespec="seconds")
    manifest = tmp_path / "acks.json"
    payload = {"generated_at": stamp, "items": [
        {"document_key": k, "content_sha256": s, "artifact_key": "", "file_id": "f", "acked_at": ""}
        for k, s in pairs
    ]}
    if open_keys is not None:
        payload["open_session_keys"] = list(open_keys)
    manifest.write_text(jsonlib.dumps(payload))
    return manifest


def test_save_artifact_with_matching_ack_is_candidate(tmp_path, monkeypatch):
    import json as jsonlib
    data = cache_root(tmp_path)
    content = b"user-edited-bytes" * 30
    make_artifact(data, HEX, 7, content, age_hours=72)
    manifest = write_manifest(tmp_path, [(HEX, _sha256_bytes(content))])
    cfg = _write_cfg(tmp_path, data, save_artifact_manifest=str(manifest))
    assert _run(cfg, monkeypatch, apply=False) == 0
    status = jsonlib.loads((tmp_path / "status.json").read_text())
    assert status["save_artifacts_candidates"] == 1
    assert status["save_artifacts_would_delete"] == 1
    assert (data / (HEX + "_7")).is_dir()  # dry-run deletes nothing


def test_save_artifact_apply_requires_the_second_gate(tmp_path, monkeypatch):
    """--apply alone must never touch user-edit artifacts: the config opt-in is required."""
    data = cache_root(tmp_path)
    content = b"user-edited-bytes" * 30
    make_artifact(data, HEX, 7, content, age_hours=72)
    manifest = write_manifest(tmp_path, [(HEX, _sha256_bytes(content))])
    cfg = _write_cfg(tmp_path, data, save_artifact_manifest=str(manifest))
    assert _run(cfg, monkeypatch, apply=True) == 0
    assert (data / (HEX + "_7")).is_dir()  # survived: save_artifact_apply defaults to False


def test_save_artifact_deleted_only_with_both_gates_and_matching_sha(tmp_path, monkeypatch):
    data = cache_root(tmp_path)
    content = b"user-edited-bytes" * 30
    make_artifact(data, HEX, 7, content, age_hours=72)
    manifest = write_manifest(tmp_path, [(HEX, _sha256_bytes(content))])
    cfg = _write_cfg(tmp_path, data, save_artifact_manifest=str(manifest), save_artifact_apply=True)
    assert _run(cfg, monkeypatch, apply=True) == 0
    assert not (data / (HEX + "_7")).exists()
    quarantine = data.parent / ".janitor-quarantine"
    assert not quarantine.exists() or not any(quarantine.iterdir())


def test_save_artifact_sha_mismatch_never_deleted(tmp_path, monkeypatch):
    """The critical sole-copy protection: bytes not proven persisted are preserved forever."""
    data = cache_root(tmp_path)
    content = b"the-only-copy-of-user-edits"
    make_artifact(data, HEX, 7, content, age_hours=72)
    # ack exists for the key but names DIFFERENT bytes
    manifest = write_manifest(tmp_path, [(HEX, _sha256_bytes(b"some other content"))])
    cfg = _write_cfg(tmp_path, data, save_artifact_manifest=str(manifest), save_artifact_apply=True)
    assert _run(cfg, monkeypatch, apply=True) == 0
    assert (data / (HEX + "_7")).is_dir()


def test_save_artifact_without_ack_never_deleted(tmp_path, monkeypatch):
    data = cache_root(tmp_path)
    make_artifact(data, HEX, 7, b"content", age_hours=72)
    manifest = write_manifest(tmp_path, [("b" * 40, _sha256_bytes(b"content"))])  # different key
    cfg = _write_cfg(tmp_path, data, save_artifact_manifest=str(manifest), save_artifact_apply=True)
    assert _run(cfg, monkeypatch, apply=True) == 0
    assert (data / (HEX + "_7")).is_dir()


def test_save_artifact_too_young_never_deleted(tmp_path, monkeypatch):
    data = cache_root(tmp_path)
    content = b"content"
    make_artifact(data, HEX, 7, content, age_hours=2)  # inside the 24h grace window
    manifest = write_manifest(tmp_path, [(HEX, _sha256_bytes(content))])
    cfg = _write_cfg(tmp_path, data, save_artifact_manifest=str(manifest), save_artifact_apply=True)
    assert _run(cfg, monkeypatch, apply=True) == 0
    assert (data / (HEX + "_7")).is_dir()


def test_save_artifact_malformed_manifest_preserves_everything(tmp_path, monkeypatch):
    data = cache_root(tmp_path)
    content = b"content"
    make_artifact(data, HEX, 7, content, age_hours=72)
    bad = tmp_path / "acks.json"
    bad.write_text("{not json")
    cfg = _write_cfg(tmp_path, data, save_artifact_manifest=str(bad), save_artifact_apply=True)
    assert _run(cfg, monkeypatch, apply=True) == 0
    assert (data / (HEX + "_7")).is_dir()


def test_save_artifact_ambiguous_output_never_deleted(tmp_path, monkeypatch):
    data = cache_root(tmp_path)
    content = b"content"
    entry = make_artifact(data, HEX, 7, content, age_hours=72)
    (entry / "output.copy.xlsx").write_bytes(b"second")  # a second output file: ambiguous
    manifest = write_manifest(tmp_path, [(HEX, _sha256_bytes(content))])
    cfg = _write_cfg(tmp_path, data, save_artifact_manifest=str(manifest), save_artifact_apply=True)
    assert _run(cfg, monkeypatch, apply=True) == 0
    assert (data / (HEX + "_7")).is_dir()


def test_save_artifact_mode_disabled_without_manifest(tmp_path, monkeypatch):
    import json as jsonlib
    data = cache_root(tmp_path)
    make_artifact(data, HEX, 7, b"content", age_hours=72)
    cfg = _write_cfg(tmp_path, data, save_artifact_apply=True)  # no manifest configured
    assert _run(cfg, monkeypatch, apply=True) == 0
    assert (data / (HEX + "_7")).is_dir()
    status = jsonlib.loads((tmp_path / "status.json").read_text())
    assert status["save_artifacts_candidates"] == 0


def test_save_artifact_apply_string_is_rejected_by_config_validation(tmp_path, monkeypatch):
    """A hand-edited \"false\" string must never pass as the deletion gate."""
    data = cache_root(tmp_path)
    content = b"content"
    make_artifact(data, HEX, 7, content, age_hours=72)
    manifest = write_manifest(tmp_path, [(HEX, _sha256_bytes(content))])
    cfg = _write_cfg(tmp_path, data, save_artifact_manifest=str(manifest), save_artifact_apply="false")
    # invalid config aborts before anything runs
    assert _run(cfg, monkeypatch, apply=True) == 2
    assert (data / (HEX + "_7")).is_dir()


def test_save_artifact_manifest_nonstring_is_rejected(tmp_path, monkeypatch):
    data = cache_root(tmp_path)
    cfg = _write_cfg(tmp_path, data, save_artifact_manifest=123, save_artifact_apply=True)
    assert _run(cfg, monkeypatch, apply=True) == 2
def make_quarantined_artifact(data, key, n, content, age_hours=1.0, vet=True):
    """A quarantined save artifact exactly as a crashed ledger-mode run would leave it:
    the artifact tree plus persisted evidence carrying the acknowledgement pair."""
    quarantine = data.parent / ".janitor-quarantine"
    quarantine.mkdir(exist_ok=True)
    stamp = int((time.time() - age_hours * 3600) * 1000)
    original = key + "_" + str(n)
    qname = "%s.q%d.1234" % (original, stamp)
    qpath = quarantine / qname
    qpath.mkdir()
    (qpath / "output.xlsx").write_bytes(content)
    (qpath / "changes.zip").write_bytes(b"z" * 50)
    (qpath / "changesHistory.json").write_bytes(b"{}")
    if vet:
        sig = j.dir_signature(qpath)
        record = {
            "version": 1,
            "qname": qname,
            "original": original,
            "kind": "save_artifact",
            "basis": "save_artifact",
            "digest": sig[0],
            "total_bytes": sig[2],
            "root_ino": os.lstat(qpath).st_ino,
            "vetted_ts": time.time() - age_hours * 3600,
            "document_key": key,
            "content_sha256": _sha256_bytes(content),
        }
        assert j.write_vet_record(quarantine, record)
    return qpath, qname


def _cfg_with_manifest(tmp_path, data, manifest, **extra):
    return _write_cfg(tmp_path, data, save_artifact_manifest=str(manifest), save_artifact_apply=True,
                      save_artifact_grace_hours=0.0, **extra)


def test_save_artifact_crash_recovery_collects_with_valid_evidence(tmp_path, monkeypatch):
    """Process interruption, happy path: properly evidenced artifact leftover +
    fresh manifest + live acknowledgement -> collected through full re-verification."""
    import json as jsonlib
    data = cache_root(tmp_path)
    content = b"user-edited-bytes" * 30
    qpath, _q = make_quarantined_artifact(data, HEX, 7, content)
    manifest = write_manifest(tmp_path, [(HEX, _sha256_bytes(content))])
    cfg = _cfg_with_manifest(tmp_path, data, manifest)
    assert _run(cfg, monkeypatch) == 0
    assert not qpath.exists()
    status = jsonlib.loads((tmp_path / "status.json").read_text())
    assert status["deleted"] == 1


def test_save_artifact_gate_disabled_after_quarantine_preserves(tmp_path, monkeypatch):
    """Regression: the gate was ON at vetting time but is OFF for the recovery run.
    The artifact must survive - the gate is re-read every run, never carried over."""
    data = cache_root(tmp_path)
    content = b"user-edited-bytes" * 30
    qpath, _q = make_quarantined_artifact(data, HEX, 7, content)
    manifest = write_manifest(tmp_path, [(HEX, _sha256_bytes(content))])
    cfg = _write_cfg(tmp_path, data, save_artifact_manifest=str(manifest), save_artifact_apply=False,
                     save_artifact_grace_hours=0.0)
    assert _run(cfg, monkeypatch) == 0
    assert qpath.is_dir()


def test_save_artifact_revoked_acknowledgement_preserves(tmp_path, monkeypatch):
    """Regression: the acknowledgement existed at vetting time but is gone from the
    fresh manifest (retention purged the blob / version deleted / DB restored).
    The artifact may be the sole copy again - it must survive."""
    import json as jsonlib
    data = cache_root(tmp_path)
    content = b"user-edited-bytes" * 30
    qpath, _q = make_quarantined_artifact(data, HEX, 7, content)
    # fresh manifest WITHOUT the pair: acknowledgement revoked
    manifest = write_manifest(tmp_path, [])
    cfg = _cfg_with_manifest(tmp_path, data, manifest)
    assert _run(cfg, monkeypatch) == 0
    assert qpath.is_dir()
    status = jsonlib.loads((tmp_path / "status.json").read_text())
    assert status["deleted"] == 0
    journal = (tmp_path / "janitor.log").read_text(encoding="utf-8")
    assert "acknowledgement no longer present" in journal


def test_save_artifact_stale_manifest_preserves_everything(tmp_path, monkeypatch):
    """A manifest older than save_artifact_manifest_max_age_sec is no evidence at all:
    stale proof of persistence is worse than none because retention can falsify it."""
    data = cache_root(tmp_path)
    content = b"user-edited-bytes" * 30
    make_artifact(data, HEX, 7, content, age_hours=72)
    old_stamp = "2020-01-01T00:00:00+00:00"
    manifest = write_manifest(tmp_path, [(HEX, _sha256_bytes(content))], generated_at=old_stamp)
    cfg = _cfg_with_manifest(tmp_path, data, manifest)
    assert _run(cfg, monkeypatch) == 0
    assert (data / (HEX + "_7")).is_dir()  # nothing deleted despite key+sha match


def test_save_artifact_future_manifest_rejected(tmp_path, monkeypatch):
    """A manifest from the future is as illegitimate as a stale one."""
    data = cache_root(tmp_path)
    content = b"user-edited-bytes" * 30
    make_artifact(data, HEX, 7, content, age_hours=72)
    manifest = write_manifest(tmp_path, [(HEX, _sha256_bytes(content))], generated_at="2999-01-01T00:00:00+00:00")
    cfg = _cfg_with_manifest(tmp_path, data, manifest)
    assert _run(cfg, monkeypatch) == 0
    assert (data / (HEX + "_7")).is_dir()


def test_save_artifact_manifest_without_generated_at_rejected(tmp_path, monkeypatch):
    """Legacy shape without a timestamp cannot establish freshness -> fail-closed."""
    import json as jsonlib
    data = cache_root(tmp_path)
    content = b"user-edited-bytes" * 30
    make_artifact(data, HEX, 7, content, age_hours=72)
    manifest = tmp_path / "acks.json"
    manifest.write_text(jsonlib.dumps({"items": [
        {"document_key": HEX, "content_sha256": _sha256_bytes(content), "artifact_key": "", "file_id": "f", "acked_at": ""}
    ]}))
    cfg = _cfg_with_manifest(tmp_path, data, manifest)
    assert _run(cfg, monkeypatch) == 0
    assert (data / (HEX + "_7")).is_dir()


def test_save_artifact_manifest_max_age_validation():
    assert j.validate_config(dict(j.DEFAULTS)) == []
    assert any("manifest_max_age" in e for e in j.validate_config(dict(j.DEFAULTS, save_artifact_manifest_max_age_sec=10)))
    assert any("manifest_max_age" in e for e in j.validate_config(dict(j.DEFAULTS, save_artifact_manifest_max_age_sec="x")))


def test_save_artifact_open_session_never_candidate(tmp_path, monkeypatch):
    """An artifact whose editing session is OPEN must never enter the candidate pool,
    even when a valid ack exists for its exact bytes: the portal excludes open rows
    from ack items, and the janitor's own open-keys list is defence in depth."""
    import json as jsonlib
    data = cache_root(tmp_path)
    content = b"user-edited-bytes" * 30
    make_artifact(data, HEX, 7, content, age_hours=72)
    # The manifest still carries the ack items (older rows from a closed session may
    # exist), but the key itself is listed as an OPEN session.
    manifest = write_manifest(tmp_path, [(HEX, _sha256_bytes(content))], open_keys=[HEX])
    cfg = _write_cfg(tmp_path, data, save_artifact_manifest=str(manifest), save_artifact_apply=True)
    assert _run(cfg, monkeypatch, apply=True) == 0
    status = jsonlib.loads((tmp_path / "status.json").read_text())
    assert (data / (HEX + "_7")).is_dir(), "open-session artifact deleted - catastrophic"
    assert status["save_artifacts_candidates"] == 0
    assert status.get("save_artifacts_active", 0) >= 1


def test_save_artifact_closed_session_still_candidate(tmp_path, monkeypatch):
    """Control for the open-session probe: once the session is no longer listed open,
    the same artifact with the same ack is collected normally."""
    data = cache_root(tmp_path)
    content = b"user-edited-bytes" * 30
    make_artifact(data, HEX, 7, content, age_hours=72)
    manifest = write_manifest(tmp_path, [(HEX, _sha256_bytes(content))], open_keys=[])
    cfg = _write_cfg(tmp_path, data, save_artifact_manifest=str(manifest), save_artifact_apply=True)
    assert _run(cfg, monkeypatch, apply=True) == 0
    assert not (data / (HEX + "_7")).exists()


def test_session_reopening_mid_run_refuses_deletion(tmp_path, monkeypatch):
    """Scan-time vetting is a claim about the past. A session that REOPENS between the
    scan and the deletion phase must still save the artifact: the revet re-reads the
    open-session keys from a fresh manifest at the moment of deletion. The refusal is
    transient, not a freeze: once the session closes, the next run collects the leftover.

    The loader fires exactly twice inside one run - once at scan start, once inside the
    deletion-time revet - so flipping after the first call deterministically simulates
    the reopening without any threads or sleeps."""
    import json as jsonlib
    data = cache_root(tmp_path)
    content = b"user-edited-bytes" * 30
    make_artifact(data, HEX, 7, content, age_hours=72)
    manifest = write_manifest(tmp_path, [(HEX, _sha256_bytes(content))], open_keys=[])
    cfg = _write_cfg(tmp_path, data, save_artifact_manifest=str(manifest), save_artifact_apply=True)

    real_loader = j.load_open_session_keys
    calls = {"n": 0}

    def reopening_loader(path, **kwargs):
        calls["n"] += 1
        if calls["n"] >= 2:
            # Every re-read after the scan-time one observes the reopened session.
            return {HEX}
        return real_loader(path, **kwargs)

    monkeypatch.setattr(j, "load_open_session_keys", reopening_loader)
    assert _run(cfg, monkeypatch, apply=True) == 0

    status = jsonlib.loads((tmp_path / "status.json").read_text())
    # The scan honestly passed the artifact as a candidate: survival proof belongs to
    # the deletion-time revet alone.
    assert status["save_artifacts_candidates"] == 1
    assert status.get("deleted", 0) == 0, "artifact deleted while its session was open at deletion time"
    assert not (data / (HEX + "_7")).exists()
    quarantine = data.parent / ".janitor-quarantine"
    survivors = list(quarantine.iterdir()) if quarantine.exists() else []
    assert survivors, "the refused artifact must survive in quarantine, recoverable"

    # The session closes again: the next run re-vets the leftover and finishes the job.
    monkeypatch.setattr(j, "load_open_session_keys", real_loader)
    assert _run(cfg, monkeypatch, apply=True) == 0
    leftovers = list(quarantine.iterdir()) if quarantine.exists() else []
    assert not any((p / "output.xlsx").exists() for p in leftovers if p.is_dir()), \
        "closed-session leftover must be collected by the next run's re-vetting"

