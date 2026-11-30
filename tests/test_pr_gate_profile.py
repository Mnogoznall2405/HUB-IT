"""Regression tests for PR gate diff profile classification."""
from __future__ import annotations

import importlib.util
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("pr_gate_profile", ROOT / "scripts" / "ci" / "pr_gate_profile.py")
assert SPEC is not None and SPEC.loader is not None
pr_gate_profile = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(pr_gate_profile)


def test_constraints_txt_triggers_backend_profile() -> None:
    result = pr_gate_profile.classify(["constraints.txt"])
    assert result["backend"] == "true"
    assert result["docs_only"] == "false"
    assert result["runtime_affected"] == "true"


def test_requirements_txt_triggers_backend_profile() -> None:
    result = pr_gate_profile.classify(["requirements.txt"])
    assert result["backend"] == "true"
    assert result["docs_only"] == "false"


def test_root_documentation_remains_docs_only() -> None:
    result = pr_gate_profile.classify(["README.md"])
    assert result["backend"] == "false"
    assert result["docs_only"] == "true"
