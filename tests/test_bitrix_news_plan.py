"""Read-only comparison of local article metadata, including legacy HUB IDs."""
import json
from pathlib import Path
import subprocess
import sys
import uuid


def test_offline_plan_suppresses_duplicate_imports_and_protects_contents(tmp_path):
    source, hub = tmp_path / "source.jsonl", tmp_path / "hub.jsonl"
    origin = "https://example.org"
    def plan():
        return subprocess.run([sys.executable, str(Path(__file__).parents[1] / "scripts" / "bitrix_news_plan.py"),
                               str(source), str(hub), "--origin", origin],
                              capture_output=True, text=True, timeout=10)

    def write(path, rows):
        path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")

    item = dict(title="Quarter &amp; year", date="2026-01-02", files=[[1, "private.png", "private"]])
    legacy = dict(title="  QUARTER & year ", published_at="2026-01-02T15:00:00", id="legacy",
                  status="published", audience_scope="all", author_username="admin", has_files=False)
    known = str(uuid.uuid5(uuid.NAMESPACE_URL, origin + "/news/id/3"))
    rows = [dict(item, id=1), dict(item, id=2, date="2025-01-02"), dict(item, id=3, title="Renamed")]
    write(source, rows)
    write(hub, [legacy, dict(legacy, id=known, status="draft")])
    result = plan()
    assert result.returncode == 0
    assert json.loads(result.stdout) == {"new": [2], "check_files": [1], "known": [3], "ambiguous": []}
    write(hub, [legacy, dict(legacy, id="second")])
    assert json.loads(plan().stdout)["ambiguous"] == [1]
    write(source, rows + [rows[0]])
    result = plan()
    assert result.returncode != 0
    assert not result.stdout and "private" not in result.stderr
