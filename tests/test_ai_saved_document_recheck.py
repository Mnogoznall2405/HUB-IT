"""A card must not deliver a document superseded or withdrawn during its read."""

import hashlib
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from threading import Event

import pytest
from docx import Document

from test_assistant_mcp_act_draft import (
    SAVED_CHAT_URL,
    SAVED_DOC_URL,
    _chat_draft_body,
    _chat_portal_user,
    _draft_body,
    _portal_user,
    _saved_doc_client,
    _stage_saved_file,
    _target_attachments,
    _target_messages,
    act_runtime,
    saved_chat_runtime,
    saved_doc_runtime,
)

from backend.services.my_files_collab_service import MyFilesCollabService


def _document(text):
    document = Document()
    document.add_paragraph(text)
    stream = BytesIO()
    document.save(stream)
    return stream.getvalue()


@pytest.mark.parametrize("channel", ["mail", "chat"])
@pytest.mark.parametrize("change", ["replace", "trash"])
def test_saved_document_changed_during_confirm_is_not_delivered(saved_chat_runtime, monkeypatch, channel, change):
    runtime = saved_chat_runtime
    files = runtime.files
    original = _document("First version")
    file_id = _stage_saved_file(files, "report.docx", original)
    digest = hashlib.sha256(original).hexdigest()
    if channel == "mail":
        client = _saved_doc_client(_portal_user())
        draft = client.post(SAVED_DOC_URL, json=_draft_body(file_id, digest))
    else:
        client = _saved_doc_client(_chat_portal_user())
        draft = client.post(SAVED_CHAT_URL, json=_chat_draft_body(file_id, digest, runtime.direct_id))
    assert draft.status_code == 200, draft.text
    confirm = f"/api/v1/chat/ai/actions/{draft.json()['id']}/confirm"

    # Pause the real read after the owner lookup. Both trash and version history
    # retain the old blob, so its bytes and digest still pass verification.
    reading, resume, read_complete = Event(), Event(), Event()
    read = files.read_bounded_download

    def paused_read(payload, *, limit):
        reading.set()
        if not resume.wait(timeout=10):
            raise TimeoutError("Document change did not finish")
        content = read(payload, limit=limit)
        read_complete.set()
        return content

    monkeypatch.setattr(files, "read_bounded_download", paused_read)
    with ThreadPoolExecutor(max_workers=1) as pool:
        first = pool.submit(client.post, confirm)
        try:
            assert reading.wait(timeout=10)
            if change == "replace":
                collab = MyFilesCollabService(files)
                editor = collab.get_editor_session(file_id=file_id, user_id=99)
                path = files.new_spool_path("report.docx")
                path.write_bytes(_document("Second version"))
                assert collab.save_version(
                    file_id=file_id, document_key=editor["document_key"], spool_path=path, editor_user_ids=[99]
                ) == "saved"
            else:
                files.delete_file(file_id=file_id, user_id=99)
        finally:
            resume.set()
        response = first.result(timeout=10)

    assert read_complete.is_set()
    replay = client.post(confirm)
    assert runtime.sends == []
    assert _target_messages(runtime.direct_id) == []
    assert _target_attachments(runtime.direct_id) == []
    for result in (response, replay):
        assert result.status_code == 200, result.text
        assert result.json()["status"] == "failed"
