"""Unit tests for scan agent self_update verify marker lifecycle."""

from __future__ import annotations

from pathlib import Path

import pytest

from scan_agent.agent import classify_msi_exit, evaluate_pending_update


def test_classify_msi_exit_codes():
    assert classify_msi_exit(None) == "pending"
    assert classify_msi_exit(0) == "success"
    assert classify_msi_exit(3010) == "success_reboot_required"
    assert classify_msi_exit(1603) == "fatal_install_error"
    assert classify_msi_exit(1618) == "another_install_in_progress"


def test_evaluate_pending_while_msiexec_running(tmp_path: Path):
    marker = {
        "task_id": "t1",
        "expected_version": "1.4.7",
        "previous_version": "1.4.6",
        "launched_at": 1000,
        "exit_code_path": str(tmp_path / "msiexec.exitcode"),
        "log_path": str(tmp_path / "msiexec.log"),
    }
    decision = evaluate_pending_update(marker, current_version="1.4.6", now_ts=1100)
    assert decision["status"] == "acknowledged"
    assert decision["phase"] == "verifying"
    assert decision["terminal"] is False
    assert decision["pending_update"] is True


def test_evaluate_pending_timeout(tmp_path: Path):
    marker = {
        "expected_version": "1.4.7",
        "previous_version": "1.4.6",
        "launched_at": 1000,
        "exit_code_path": str(tmp_path / "missing.exitcode"),
        "log_path": str(tmp_path / "missing.log"),
    }
    decision = evaluate_pending_update(
        marker,
        current_version="1.4.6",
        now_ts=1000 + 46 * 60,
        verify_timeout_sec=45 * 60,
    )
    assert decision["status"] == "failed"
    assert decision["terminal"] is True
    assert decision["msi_exit_class"] == "timeout"


def test_evaluate_verified_after_success_exit(tmp_path: Path):
    exit_path = tmp_path / "msiexec.exitcode"
    log_path = tmp_path / "msiexec.log"
    exit_path.write_text("0\n", encoding="utf-8")
    log_path.write_text("Product: HUB-IT Agent -- Installation completed successfully.\n", encoding="utf-8")
    marker = {
        "expected_version": "1.4.7",
        "previous_version": "1.4.6",
        "launched_at": 1000,
        "exit_code_path": str(exit_path),
        "log_path": str(log_path),
        "exit_recorded_at": 1200,
    }
    decision = evaluate_pending_update(marker, current_version="1.4.7", now_ts=1300)
    assert decision["status"] == "completed"
    assert decision["phase"] == "verified"
    assert decision["verified"] is True
    assert decision["msi_exit_code"] == 0
    assert "Installation completed" in decision["log_tail"]


def test_evaluate_failed_exit_1603(tmp_path: Path):
    exit_path = tmp_path / "msiexec.exitcode"
    exit_path.write_text("1603", encoding="utf-8")
    marker = {
        "expected_version": "1.4.7",
        "previous_version": "1.4.6",
        "launched_at": 1000,
        "exit_code_path": str(exit_path),
        "log_path": str(tmp_path / "msiexec.log"),
        "exit_recorded_at": 1100,
    }
    decision = evaluate_pending_update(marker, current_version="1.4.6", now_ts=1200)
    assert decision["status"] == "failed"
    assert decision["verified"] is False
    assert decision["msi_exit_code"] == 1603
    assert "fatal_install_error" in str(decision.get("error") or "")


def test_evaluate_version_mismatch_after_grace(tmp_path: Path):
    exit_path = tmp_path / "msiexec.exitcode"
    exit_path.write_text("0", encoding="utf-8")
    marker = {
        "expected_version": "1.4.7",
        "previous_version": "1.4.6",
        "launched_at": 1000,
        "exit_code_path": str(exit_path),
        "log_path": str(tmp_path / "msiexec.log"),
        "exit_recorded_at": 1100,
    }
    still_waiting = evaluate_pending_update(
        marker,
        current_version="1.4.6",
        now_ts=1100 + 60,
        post_exit_grace_sec=180,
    )
    assert still_waiting["status"] == "acknowledged"
    assert still_waiting["phase"] == "verifying"

    failed = evaluate_pending_update(
        marker,
        current_version="1.4.6",
        now_ts=1100 + 200,
        post_exit_grace_sec=180,
    )
    assert failed["status"] == "failed"
    assert failed["terminal"] is True


def test_failed_msi_diagnosis_before_tail(tmp_path: Path):
    log = tmp_path / 'msiexec.log'
    exit_path = tmp_path / 'msiexec.exitcode'
    exit_path.write_text('1603', encoding='ascii')
    marker = {'exit_code_path': str(exit_path), 'log_path': str(log), 'expected_version': '1.4.37'}
    for encoding in ('utf-16', 'utf-8', 'cp1251'):
        log.write_text('Property(S): SAMPLE = private-value\n'
                       'MSI (s) (10:20) [08:30:00:000]: CustomAction CheckMigration returned actual error code 2 (note)\n'
                       'Action ended 08:30:00: CheckMigration. Return value 3.\n'
                       + 'Note: 1: 1402 2: private-value\n' * 70, encoding=encoding)
        result = evaluate_pending_update(marker, current_version='1.4.26', now_ts=1200)
        assert result['status'] == 'failed' and result['msi_exit_code'] == 1603
        assert result['msi_diagnostic'] == {'action': 'CheckMigration', 'custom_code': 2}
        assert 'private-value' not in str(result) and result['log_tail'] == ''


def test_msi_unknown_and_localized_action(tmp_path: Path):
    log = tmp_path / 'msiexec.log'
    code = tmp_path / 'msiexec.exitcode'
    code.write_text('1603', encoding='ascii')
    marker = {'exit_code_path': str(code), 'log_path': str(log)}
    for data, expected in [('Property(S): PRIVATE = confidential\nNote: 1: 1402 2: abc', {}),
                           ('Action ended 10:00:12: InstallFiles. Return value 3.', {'action': 'InstallFiles'}),
                           ('Действие закончено 10:00:12: InstallFinalize. Возвращенное значение 3.', {'action': 'InstallFinalize'}),
                           ('Action ended 10:00:12: PrivateData. Return value 3.', {})]:
        log.write_text(data, encoding='cp1251')
        result = evaluate_pending_update(marker, current_version='1.4.26', now_ts=1200)
        assert result['msi_diagnostic'] == expected and result['log_tail'] == ''


@pytest.mark.parametrize("encoding", ["utf-16", "utf-8", "cp1251"])
def test_migration_reports_first_action_not_properties_or_rollback(tmp_path, encoding):
    log = tmp_path / "msiexec.log"
    code = log.with_suffix(".exitcode")
    code.write_text("1603", encoding="ascii")
    log.write_text(
        "Property(S): TEST = CustomAction CheckMigration returned actual error code 2\n"
        "Property(S): TEST = private-value\n"
        "MSI (s) (6C:78) [14:48:06:495]: CustomAction StopForUpgrade returned actual error code 44 (note)\n"
        "Action ended 14:48:06: InstallFinalize. Return value 3.\n"
        + "Note: 1: 1402 2: private-value\n" * 70, encoding=encoding)
    result = evaluate_pending_update(
        {"exit_code_path": str(code), "log_path": str(log)}, current_version="1.4.26")
    assert result["msi_diagnostic"] == {"action": "StopForUpgrade", "custom_code": 44}
    assert result["status"] == "failed" and result["log_tail"] == ""
    assert "private-value" not in str(result)


@pytest.mark.parametrize(("record", "expected"), [
    ("StopForUpgrade:40 stage=operations_agent_target_q2",
     {"action": "StopForUpgrade", "custom_code": 40, "stage": "operations_agent_target_q2"}),
    ("StopForUpgrade:42 stage=operations_invalid_q1",
     {"action": "StopForUpgrade", "custom_code": 42, "stage": "operations_invalid_q1"}),
    ("StartUpdated:52 stage=operations_windows_target_q2", {}),
    ("StopForUpgrade:44 stage=operations_windows\nsensitive", {}),
    ("UnknownAction:42", {}),
    ("StartUpdated:52", {"action": "StartUpdated", "custom_code": 52}),
    ("StopForUpgrade:44 stage=operations_windows_delete_q1",
     {"action": "StopForUpgrade", "custom_code": 44, "stage": "operations_windows_delete_q1"}),
    ("StopForUpgrade:44 stage=operations_agent_target_q2", {}),
    ("StopForUpgrade:44 stage=operations_windows_delete_q3", {}),
    ("VerifyUpdate:51 stage=verify", {"action": "VerifyUpdate", "custom_code": 51, "stage": "verify"}),
    ("StartUpdated:52 stage=private-value", {}),
    ("CheckCleanSlate:88", {"action": "CheckCleanSlate", "custom_code": 88}),
    ("InstallValidate:3", {"action": "InstallValidate"}),
    ("InstallFiles:ReturnValue3", {"action": "InstallFiles"}),
    ("StopForUpgrade:ReturnValue3", {"action": "StopForUpgrade"}),
    ("CheckMigration:44", {"action": "CheckMigration", "custom_code": 44}),
    ("InstallFiles:44", {}),
    ("Unknown:ReturnValue3", {}),
    ("CheckMigration:44 stage=operations", {}),
    ("Property(S): TEST = Action ended 14:48:06: InstallFiles. Return value 3.", {}),
])
def test_closed_migration_gate_receipt(tmp_path, record, expected):
    log = tmp_path / "attempt.diagnostic.txt"
    code = tmp_path / "msiexec.exitcode"
    log.write_text(record, encoding="utf-8")
    code.write_text("1603", encoding="ascii")
    result = evaluate_pending_update(
        {"exit_code_path": str(code), "log_path": str(log)}, current_version="1.4.26")
    assert result["msi_diagnostic"] == expected
    assert not result["verified"] and not result["log_tail"]


def test_long_migration_log_does_not_hide_action(tmp_path):
    log = tmp_path / "msiexec.log"
    code = log.with_suffix(".exitcode")
    code.write_text("1603", encoding="ascii")
    log.write_text("x" * (9 * 1024 * 1024) + "\nAction ended 14:48:06: CheckCleanSlate. Return value 3.",
                   encoding="utf-8")
    result = evaluate_pending_update(
        {"exit_code_path": str(code), "log_path": str(log)}, current_version="1.4.26")
    assert result["msi_diagnostic"] == {"action": "CheckCleanSlate"}


@pytest.mark.parametrize("record", [
    "CustomAction VerifyUpdate returned actual error code 123456",
    "CustomAction Unknown returned actual error code 54",
    "x" * 4097 + "CustomAction CheckMigration returned actual error code 2",
])
def test_unrecognized_diagnostic_cannot_replace_installer_error(tmp_path, record):
    code = tmp_path / "msiexec.exitcode"
    code.write_text("1603", encoding="ascii")
    log = code.with_suffix(".log")
    log.write_text(record, encoding="utf-8")
    result = evaluate_pending_update(
        {"exit_code_path": str(code), "log_path": str(log)}, current_version="1.4.26")
    assert result["status"] == "failed" and result["msi_exit_code"] == 1603
    assert result["msi_diagnostic"] == {} and result["log_tail"] == ""
