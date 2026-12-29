"""Read task documents for an already authorized HUB task, without copying them into chat storage."""
from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from backend.services.hub_service import HubService

# Keep one response below the normal MCP limit, including double JSON escaping.
_PAGE_BYTES = 9500
_FILES_PER_PAGE = 3


def _excerpt(text: str, budget: int) -> tuple[str, int]:
    size = 0
    for index, char in enumerate(text):
        # Account for the inner tool payload and its outer JSON-RPC string.
        if char in '"\\':
            cost = 4
        elif ord(char) < 32:
            cost = 7
        else:
            cost = len(char.encode("utf-8"))
        if size + cost > budget:
            return text[:index], size
        size += cost
    return text, size


def _task_path(service: HubService, task_id: str, item: dict) -> Path:
    name = item["file_name"]
    record = service.get_task_attachment(task_id=task_id, attachment_id=item["id"])
    if not record or not record.get("file_abs_path"):
        raise LookupError
    # Only the service can resolve storage paths. Also reject links outside
    # this task and rows pointing to another file in the same directory.
    path = Path(record["file_abs_path"]).resolve(strict=True)
    if path.parent != service.task_attachments_root.resolve() / task_id or not path.is_file():
        raise LookupError
    # submit_task stores the report under its own UUID before creating
    # the attachment row. Verify both records, including older reports.
    storage_id = item["id"]
    if item.get("scope") == "report":
        storage_id = path.name.partition("_")[0]
        report = service.get_report(storage_id)
        if not report or report["task_id"] != task_id or report["file_abs_path"] != str(path):
            raise LookupError
    if path.name != f"{storage_id}_{name}":
        raise LookupError
    return path


def _read_file(resolve, item: dict, page: int, vision_context=None) -> dict:
    from backend.ai_chat.tools.task_ocr import IMAGE_SUFFIXES, read_page
    from backend.ai_chat.document_history import HISTORY_MAX_BYTES
    from backend.ai_chat.my_file_documents import extract_document_text

    name = item["file_name"]
    suffix = Path(name).suffix.lower()
    paged = suffix in IMAGE_SUFFIXES or suffix == ".pdf"
    if not paged and (page != 1 or suffix not in {".txt", ".csv", ".tsv", ".docx", ".xlsx", ".pptx"}):
        return {"status": "unsupported"}
    limit = 16 * 1024 * 1024 if suffix == ".gif" else HISTORY_MAX_BYTES
    if item["file_size"] > limit:
        return {"status": "too_large"}
    try:
        path = resolve(item)
        with path.open("rb") as stream:
            data = stream.read(limit + 1)
        if suffix == ".gif" and not data.startswith((b"GIF87a", b"GIF89a")):
            return {"status": "unreadable"}
        if len(data) > limit:
            return {"status": "too_large"}
        if len(data) != item["file_size"]:
            return {"status": "unavailable"}
        if paged:
            visual = vision_context is not None and suffix in IMAGE_SUFFIXES
            entry = read_page(data, pdf=suffix == ".pdf", page=page, visual=visual)
            preview = entry.pop("_preview", None)
            if visual:
                describe = vision_context.describe_task_image
                entry["vision_status"] = "unavailable"
                if preview and describe:
                    status, description = describe(vision_context, preview, entry)
                    entry["vision_status"] = status
                    if description:
                        entry["visual_description"] = _excerpt(description, 2400)[0]
            return entry
        text = extract_document_text({"file_name": name}, data)
    except LookupError:
        return {"status": "unavailable"}
    except Exception:
        # A missing file, encrypted PDF or malformed office document must not
        # hide its siblings or expose filesystem paths from parser exceptions.
        return {"status": "unreadable"}
    return {"status": "read" if text else "no_text", "text": text}


def task_document_page(service: HubService, task: dict, start_file_id: str | None, text_offset: int,
                       file_page: int = 1, vision_context=None) -> dict | None:
    items = task.get("attachments") or []
    description = str(task.get("description") or "")
    summary, _ = _excerpt(description, 3200)
    card = {key: task.get(key) for key in ("id", "title", "status", "due_at", "priority", "is_overdue")}
    card.update(description=summary, description_truncated=summary != description, attachments_count=len(items))
    result = document_page(
        items, lambda item: _task_path(service, task["id"], item), {"task_id": task["id"], "with_files": True},
        start_file_id, text_offset, file_page, vision_context,
    )
    return {"task": card, **result} if result is not None else None


def document_page(items, resolve, scope, start_file_id, text_offset, file_page, vision_context=None):
    start = 0
    if start_file_id:
        start = next((i for i, item in enumerate(items) if item["id"] == start_file_id), -1)
        if start < 0:
            return None
    elif text_offset or file_page != 1:
        return None

    result = {"files": [], "next": None}
    remaining = _PAGE_BYTES
    file_limit = _FILES_PER_PAGE
    if vision_context is not None:
        scope = {**scope, "with_images": True}
        remaining -= 2500
        file_limit = 1  # At most one visual inference per tool call.
    for item in items[start:]:
        cursor = {**scope, "start_file_id": item["id"]}
        if len(result["files"]) == file_limit or remaining < 512:
            result["next"] = cursor
            break
        entry = _read_file(resolve, item, file_page, None if text_offset else vision_context)
        if entry.get("status") == "ocr_busy":
            entry["retry"] = {**cursor, "file_page": file_page, "text_offset": text_offset}
        text = entry.pop("text", "")
        if text_offset and text and text_offset >= len(text) and not entry.get("partial"):
            return None
        chunk, used = _excerpt(text[text_offset:text_offset + remaining], remaining)
        result["files"].append({
            "id": item["id"], "file_name": item["file_name"], "file_size": item["file_size"],
            **entry, "text": chunk,
        })
        remaining -= used
        if text_offset + len(chunk) < len(text):
            result["next"] = {**cursor, "file_page": file_page, "text_offset": text_offset + len(chunk)}
            break
        last_page = entry.get("last_page", file_page)
        if last_page < entry.get("pages", 1):
            result["next"] = {**cursor, "file_page": last_page + 1}
            break
        text_offset = 0
        file_page = 1
    return result
