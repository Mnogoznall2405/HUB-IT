"""Exercise the self-update boundary without executing an installer or contacting Scan."""

from types import SimpleNamespace

import pytest

from scan_agent import agent as scan


@pytest.fixture
def pending(monkeypatch, tmp_path):
    monkeypatch.setattr(scan, "SELF_UPDATE_MARKER_PATH", tmp_path / "pending_update.json")
    monkeypatch.setattr(scan, "SELF_UPDATE_STAGING_DIR", tmp_path / "package")
    marker = {
        "task_id": "a" * 32,
        "expected_version": scan.AGENT_VERSION,
        "previous_version": "1.4.23",
        "launched_at": 1000,
        "msi_sha256": "b" * 64,
        "msi_path": str(tmp_path / "update.msi"),
        "log_path": str(tmp_path / "update.log"),
        "exit_code_path": str(tmp_path / "update.exitcode"),
    }
    scan._write_update_marker(marker)
    return marker


def client(send):
    agent = scan.ScanAgent.__new__(scan.ScanAgent)
    agent.config = {"server_base": "https://scan.invalid"}
    agent.agent_id = "fixture"
    agent._send = send
    return agent


def response(status_code, body):
    return SimpleNamespace(status_code=status_code, content=b"json", json=lambda: body)


@pytest.mark.parametrize("exit_code,status", [(0, "completed"), (1603, "failed")])
def test_result_survives_restart_and_wrong_ack(pending, tmp_path, exit_code, status):
    (tmp_path / "update.exitcode").write_text(str(exit_code))
    (tmp_path / "update.log").write_text(
        "CustomAction CheckMigration returned actual error code 44 (note)\n"
        + "Property(S): PRIVATE = private-value\n" * 80, encoding="utf-16"
    )
    ack = {"success": True, "task_id": pending["task_id"], "status": status}
    replies = iter([response(502, {}), response(200, {}),
                    response(200, dict(ack, task_id="other")), response(200, dict(ack, status="acknowledged")),
                    response(200, ack)])
    sent = []

    def send(method, url, **options):
        sent.append(options["json"])
        return next(replies)

    client(send)._process_pending_update()
    assert scan._read_update_marker() is not None
    (tmp_path / "update.log").unlink()
    (tmp_path / "update.exitcode").unlink()
    for _ in range(3):
        client(send)._process_pending_update()
        assert scan._read_update_marker() is not None
    client(send)._process_pending_update()
    assert scan._read_update_marker() is None
    assert len(sent) == 5 and all(item == sent[0] for item in sent)
    assert sent[0]["status"] == status and "private-value" not in str(sent)
    if exit_code:
        assert sent[0]["result"]["msi_diagnostic"] == {"action": "CheckMigration", "custom_code": 44}


def test_ack_cannot_clear_a_replacement_marker(pending, tmp_path):
    (tmp_path / "update.exitcode").write_text("1603")
    replacement = dict(pending, task_id="c" * 32)

    def send(*args, **kwargs):
        scan._write_update_marker(replacement)
        return response(200, {"success": True, "task_id": pending["task_id"], "status": "failed"})

    client(send)._process_pending_update()
    assert scan._read_update_marker() == replacement


def test_stale_receipt_cannot_be_replayed_for_a_different_task(pending, tmp_path):
    (tmp_path / "update.exitcode").write_text("0")
    client(lambda *a, **k: response(502, {}))._process_pending_update()
    saved = scan._read_update_marker()
    saved["task_id"] = "c" * 32
    scan._write_update_marker(saved)
    client(lambda *a, **k: pytest.fail("mismatched receipt"))._process_pending_update()
    assert scan._read_update_marker() == saved


def test_poll_does_not_launch_again_while_a_receipt_is_pending(pending):
    tasks = [{"task_id": task_id, "command": "self_update", "payload": {}}
             for task_id in (pending["task_id"], "c" * 32)]
    reports = []

    def send(method, url, **options):
        if method == "GET":
            return response(200, {"tasks": tasks})
        reports.append((url.rsplit("/", 2)[1], options["json"]["status"]))
        return response(502, {})

    agent = client(send)
    agent.run_self_update = lambda *a, **k: pytest.fail("duplicate launch")
    agent.poll_tasks()
    assert scan._read_update_marker() == pending
    assert reports == [("c" * 32, "failed")]


@pytest.mark.parametrize("final", ["expired", "failed"])
def test_disputed_terminal_receipt_preserved_without_relaunch(pending, tmp_path, final):
    (tmp_path / "update.exitcode").write_text("0")
    previous = pending["task_id"]
    next_id = "d" * 32
    attempts = []

    def send(method, url, **options):
        if method == "GET":
            return response(200, {"tasks": [
                {"task_id": key, "command": "self_update"} for key in (previous, next_id)
            ]})
        return response(200, {"success": True, "task_id": previous, "status": final})

    client(send)._process_pending_update()
    assert scan._read_update_marker() is None
    archived = scan._read_json_file(scan._disputed_update_path(previous))
    assert archived["server_status"] == final
    assert archived["local_status"] == "completed"
    assert archived["task_id"] == previous
    assert archived["msi_sha256"] == pending["msi_sha256"]
    agent = client(send)
    agent.run_self_update = lambda payload, task_id: attempts.append(task_id) or {}
    agent.poll_tasks()
    assert attempts == [next_id]


@pytest.mark.parametrize("code,success,other", [(404, True, False), (200, False, False), (200, True, True)])
def test_unconfirmed_expiry_keeps_pending_marker(pending, tmp_path, code, success, other):
    (tmp_path / "update.exitcode").write_text("0")
    ack = {"success": success, "task_id": "other" if other else pending["task_id"], "status": "expired"}
    client(lambda *a, **k: response(code, ack))._process_pending_update()
    assert scan._read_update_marker()["task_id"] == pending["task_id"]


def test_disputed_receipt_write_failure_keeps_marker(pending, tmp_path, monkeypatch):
    (tmp_path / "update.exitcode").write_text("0")
    original = scan._atomic_write_text

    def write(path, *args, **kwargs):
        if path != scan.SELF_UPDATE_MARKER_PATH:
            raise OSError("no space")
        original(path, *args, **kwargs)

    monkeypatch.setattr(scan, "_atomic_write_text", write)
    ack = {"success": True, "task_id": pending["task_id"], "status": "expired"}
    client(lambda *a, **k: response(200, ack))._process_pending_update()
    assert scan._read_update_marker()["terminal_result"]["status"] == "completed"


def test_recorded_success_survives_exit_file_rotation_and_lost_ack(pending, tmp_path, monkeypatch):
    expected = pending["expected_version"]
    monkeypatch.setattr(scan, "AGENT_VERSION", pending["previous_version"])
    exit_path = tmp_path / "update.exitcode"
    exit_path.write_text("0")
    client(lambda *a, **k: response(200, {}))._process_pending_update()
    assert scan._read_update_marker()["msi_exit_code"] == 0
    exit_path.unlink()
    monkeypatch.setattr(scan, "AGENT_VERSION", expected)
    sent = []

    def send(method, url, **options):
        sent.append(options["json"])
        if len(sent) == 1:
            return response(502, {})
        return response(200, {"success": True, "task_id": pending["task_id"], "status": "completed"})

    client(send)._process_pending_update()
    assert scan._read_update_marker() is not None
    client(send)._process_pending_update()
    assert scan._read_update_marker() is None
    assert len(sent) == 2 and sent[0] == sent[1]
    assert sent[0]["status"] == "completed" and sent[0]["result"]["msi_exit_code"] == 0
