"""Offline checks for DB/file divergence that HTTP downloads cannot distinguish."""
import os

import pytest

from scripts.audit_portal_media import compare, compare_tree


def test_missing_report_counted_once_and_unattached_report_ignored(tmp_path):
    root = tmp_path / "hub_task_attachments"
    root.mkdir()
    key = "hub_task_attachments/task/report.pdf"
    result = compare(tmp_path, [
        ("tasks", "task", key, 100, True),
        ("reports", "task", key, 100, True),
        ("reports", "task", None, None, False),
        ("reports", "task", "", 0, True),
    ])
    assert result["missing_paths"] == 1
    assert result["references"]["tasks"]["missing"] == 1
    assert result["references"]["reports"] == {"missing": 1, "without_file": 1, "invalid_path": 1}
    assert "report.pdf" not in repr(result)


def test_invalid_paths_and_unexpected_file_types_are_not_followed(tmp_path):
    folder = tmp_path / "hub_announcement_attachments" / "post"
    folder.mkdir(parents=True)
    (folder / "test.jpg").write_bytes(b"jpeg")
    (folder / "directory").mkdir()
    keys = ["../outside", "other/test.jpg", "post/test.jpg:stream",
            "post/../post/test.jpg", "post/test.jpg.", "post/NUL", "post//test.jpg"]
    rows = [("feed", "post", f"hub_announcement_attachments/{key}", 4) for key in keys]
    rows.extend([
        ("feed", "post", "hub_announcement_attachments/post/directory", 1),
        ("feed", "post", "hub_announcement_attachments/post/test.jpg", 5),
        ("feed", "post", "hub_announcement_attachments/post/test.jpg", 4),
        ("tasks", "post", "hub_announcement_attachments/post/test.jpg", 4),
    ])
    result = compare(tmp_path, [(*row, True) for row in rows])
    assert result["references"]["feed"] == {
        "invalid_path": len(keys), "invalid_file": 1, "size_mismatch": 1, "ok": 1,
    }
    assert result["references"]["tasks"]["invalid_path"] == 1


def test_same_size_corruption_and_newer_destination_files(tmp_path):
    source, target = tmp_path / "old", tmp_path / "new"
    for root in (source, target):
        root.mkdir()
        (root / "same").write_bytes(b"abc")
    (target / "new_upload").write_bytes(b"new")
    (source / "not_copied").write_bytes(b"only local")
    (source / "changed").write_bytes(b"abc")
    (target / "changed").write_bytes(b"def")
    assert compare_tree(source, target) == {"ok": 1, "missing": 1, "digest_mismatch": 1}
    assert (target / "new_upload").read_bytes() == b"new"


def test_reparse_ancestor_is_rejected(tmp_path):
    folder = tmp_path / "hub_task_attachments"
    outside = tmp_path / "elsewhere"
    folder.mkdir()
    outside.mkdir()
    (outside / "file").write_bytes(b"private")
    try:
        os.symlink(outside, folder / "redirect", target_is_directory=True)
    except OSError:
        pytest.skip("symlink creation unavailable")
    result = compare(tmp_path, [("tasks", "redirect", "hub_task_attachments/redirect/file", 7, True)])
    assert result["references"]["tasks"] == {"invalid_file": 1}
