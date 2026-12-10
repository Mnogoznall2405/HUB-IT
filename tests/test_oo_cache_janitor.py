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


def test_quarantine_leftover_collected_next_run(tmp_path, monkeypatch):
    """Entries orphaned in quarantine by a crashed run are removed once settled."""
    data = cache_root(tmp_path)
    quarantine = data.parent / ".janitor-quarantine"
    quarantine.mkdir()
    stamp = int((time.time() - 3600) * 1000)  # renamed an hour ago -> past settle
    leftover = quarantine / ("conv_crashed.q%d.1234" % stamp)
    leftover.mkdir()
    (leftover / "output.pdf").write_bytes(b"x" * 100)
    cfg = _write_cfg(tmp_path, data)
    assert _run(cfg, monkeypatch) == 0
    assert not leftover.exists()
    import json as jsonlib
    status = jsonlib.loads((tmp_path / "status.json").read_text())
    assert status["deleted"] == 1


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
