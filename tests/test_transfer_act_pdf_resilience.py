"""Regression tests for transfer act PDF conversion resilience.

Covers the 2026-12-09 production incident: the converter returned byte streams
starting with %PDF that failed the strict structural validation, and the
artifact was neither preserved nor retried.
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from backend.services import transfer_service
from backend.services.transfer_service import (
    TransferActGenerationError,
    _try_convert_to_pdf,
)


def _valid_pdf_bytes() -> bytes:
    from pypdf import PdfWriter

    import io as _io

    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    buffer = _io.BytesIO()
    writer.write(buffer)
    return buffer.getvalue()


CORRUPT_PDF = b"%PDF-2.0\r\n% garbage-truncated-mid-stream-no-xref-no-trailer"


def _install_fake_converter(monkeypatch, outcomes):
    """Patch the conversion step to emit scripted artifact contents."""
    calls = []

    def fake_convert(*, source_path, output_dir, timeout_sec):
        calls.append(1)
        payload = outcomes[min(len(calls) - 1, len(outcomes) - 1)]
        target = Path(output_dir) / (source_path.stem + ".pdf")
        target.write_bytes(payload)
        return target

    monkeypatch.setattr(transfer_service, "_convert_act_source_to_pdf", fake_convert)
    return calls


@pytest.fixture()
def act_docx(tmp_path):
    docx = tmp_path / "transfer_act_test.docx"
    docx.write_bytes(b"docx-placeholder")
    return docx


def test_retry_recovers_after_rejected_artifact(monkeypatch, act_docx):
    calls = _install_fake_converter(monkeypatch, [CORRUPT_PDF, _valid_pdf_bytes()])

    pdf_path, file_type = _try_convert_to_pdf(act_docx)

    assert file_type == "pdf"
    assert pdf_path.is_file()
    assert len(calls) == 2
    quarantine = act_docx.parent / ".pdf-quarantine"
    assert quarantine.is_dir()
    preserved = list(quarantine.glob("*.pdf"))
    assert len(preserved) == 1
    assert preserved[0].read_bytes() == CORRUPT_PDF


def test_all_attempts_rejected_raises_and_quarantines_each(monkeypatch, act_docx):
    calls = _install_fake_converter(monkeypatch, [CORRUPT_PDF, CORRUPT_PDF])

    with pytest.raises(TransferActGenerationError):
        _try_convert_to_pdf(act_docx)

    assert len(calls) == 2  # default: one retry after the initial failure
    quarantine = act_docx.parent / ".pdf-quarantine"
    preserved = list(quarantine.glob("*.pdf"))
    assert len(preserved) == 2
    assert not act_docx.with_suffix(".pdf").exists()


def test_valid_first_attempt_does_not_retry(monkeypatch, act_docx):
    calls = _install_fake_converter(monkeypatch, [_valid_pdf_bytes()])

    pdf_path, file_type = _try_convert_to_pdf(act_docx)

    assert file_type == "pdf"
    assert len(calls) == 1
    assert not (act_docx.parent / ".pdf-quarantine").exists()


def test_existing_valid_pdf_short_circuits(monkeypatch, act_docx):
    act_docx.with_suffix(".pdf").write_bytes(_valid_pdf_bytes())
    calls = _install_fake_converter(monkeypatch, [CORRUPT_PDF])

    pdf_path, _ = _try_convert_to_pdf(act_docx)

    assert len(calls) == 0
    assert pdf_path == act_docx.with_suffix(".pdf")
