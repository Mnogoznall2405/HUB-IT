"""ONLYOFFICE Document Server integration primitives (settings, JWT, editor config, callback checks)."""
from __future__ import annotations

import hashlib
import json
import os
import time
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import quote, urlsplit

import httpx
from jose import JWTError, jwt


EDITABLE_DOCUMENT_TYPES = {".docx": "word", ".xlsx": "cell", ".pptx": "slide"}

# Types Document Server can *view* (read-only) on top of the editable set:
# legacy Office and ODF formats the viewer renders directly. Plain-text
# formats (txt/md/csv/log/…) are served by the native text viewers instead.
VIEWABLE_DOCUMENT_TYPES = {
    **EDITABLE_DOCUMENT_TYPES,
    ".doc": "word", ".docm": "word", ".dot": "word", ".dotx": "word",
    ".rtf": "word", ".odt": "word", ".ott": "word", ".fodt": "word",
    ".xls": "cell", ".xlsb": "cell", ".xlsm": "cell", ".xlt": "cell", ".xltx": "cell",
    ".xltm": "cell", ".ods": "cell", ".fods": "cell", ".ots": "cell",
    ".ppt": "slide", ".pptm": "slide", ".pps": "slide", ".ppsm": "slide",
    ".ppsx": "slide", ".pot": "slide", ".potx": "slide", ".potm": "slide",
    ".odp": "slide", ".fodp": "slide", ".otp": "slide",
}

ROLE_OWNER = "owner"
ROLE_EDIT = "edit"
ROLE_COMMENT = "comment"
ROLE_VIEW = "view"
COLLABORATOR_ROLES = (ROLE_EDIT, ROLE_COMMENT, ROLE_VIEW)
# Roles whose changes Document Server may save: editing and comments both live inside the file.
WRITING_ROLES = frozenset({ROLE_OWNER, ROLE_EDIT, ROLE_COMMENT})
EDITING_ROLES = frozenset({ROLE_OWNER, ROLE_EDIT})


def normalize_role(value: str) -> str:
    role = str(value or "").strip().lower()
    return role if role in COLLABORATOR_ROLES else ROLE_EDIT

STATUS_EDITING = 1
STATUS_READY_TO_SAVE = 2
STATUS_SAVE_ERROR = 3
STATUS_CLOSED_NO_CHANGES = 4
STATUS_FORCE_SAVE = 6
STATUS_FORCE_SAVE_ERROR = 7
SAVE_STATUSES = {STATUS_READY_TO_SAVE, STATUS_FORCE_SAVE}

SOURCE_TOKEN_TTL_SEC = 600
_SOURCE_TOKEN_TYPE = "src"
_CALLBACK_TOKEN_TYPE = "cb"
_DS_CACHE_PATH_PREFIX = "/cache/files/"


class OnlyOfficeError(RuntimeError):
    pass


class OnlyOfficeAuthError(OnlyOfficeError):
    pass


class OnlyOfficeDisabledError(OnlyOfficeError):
    pass


@dataclass(frozen=True)
class OnlyOfficeSettings:
    enabled: bool
    jwt_secret: str
    public_path: str
    internal_url: str
    app_base_url: str
    max_versions: int
    token_ttl_sec: int
    fetch_timeout_sec: float
    checkpoint_interval_sec: int


def _flag(name: str) -> bool:
    return str(os.getenv(name, "0") or "0").strip().lower() in {"1", "true", "yes", "on"}


def _int_env(name: str, default: int, *, minimum: int = 1) -> int:
    try:
        return max(minimum, int(str(os.getenv(name, "") or "").strip() or default))
    except ValueError:
        return default


def load_settings() -> OnlyOfficeSettings:
    raw_public_path = str(os.getenv("ONLYOFFICE_PUBLIC_PATH", "/onlyoffice") or "/onlyoffice").strip()
    if raw_public_path.lower().startswith(("http://", "https://")):
        public_path = raw_public_path.rstrip("/")
    else:
        public_path = "/" + raw_public_path.strip("/")
    return OnlyOfficeSettings(
        enabled=_flag("ONLYOFFICE_ENABLED"),
        jwt_secret=str(os.getenv("ONLYOFFICE_JWT_SECRET", "") or "").strip(),
        public_path=public_path,
        internal_url=str(os.getenv("ONLYOFFICE_INTERNAL_URL", "") or "").strip().rstrip("/"),
        app_base_url=str(os.getenv("ONLYOFFICE_APP_BASE_URL", "") or "").strip().rstrip("/"),
        max_versions=_int_env("ONLYOFFICE_MAX_VERSIONS", 50),
        token_ttl_sec=_int_env("ONLYOFFICE_TOKEN_TTL_SEC", 30 * 24 * 3600, minimum=3600),
        fetch_timeout_sec=float(_int_env("ONLYOFFICE_FETCH_TIMEOUT_SEC", 60)),
        checkpoint_interval_sec=_int_env("ONLYOFFICE_CHECKPOINT_SEC", 120, minimum=30),
    )


def require_enabled(settings: OnlyOfficeSettings | None = None) -> OnlyOfficeSettings:
    current = settings or load_settings()
    if not (current.enabled and current.jwt_secret and current.internal_url and current.app_base_url):
        raise OnlyOfficeDisabledError("ONLYOFFICE is not configured")
    return current


def editable_extension(file_name: str) -> str:
    return Path(str(file_name or "")).suffix.lower()


def document_type_for(file_name: str) -> str:
    return EDITABLE_DOCUMENT_TYPES.get(editable_extension(file_name), "")


def viewable_document_type(file_name: str) -> str:
    return VIEWABLE_DOCUMENT_TYPES.get(editable_extension(file_name), "")


def build_document_key(file_id: str, revision: int) -> str:
    """Document Server caches sessions by key: it changes once per editing session, not per autosave."""
    return hashlib.sha256(f"{file_id}:{int(revision)}".encode("utf-8")).hexdigest()[:40]


def notify_document_title(settings: OnlyOfficeSettings, *, key: str, title: str) -> bool:
    """Notify live editors only; a failure does not undo a name already saved in HUB."""
    command = {"c": "meta", "key": key, "meta": {"title": title}}
    try:
        with httpx.Client(timeout=min(settings.fetch_timeout_sec, 5.0), follow_redirects=False) as client:
            response = client.post(
                f"{settings.internal_url}/command",
                params={"shardkey": key},
                json={**command, "token": _sign(command, settings.jwt_secret)},
            )
        if response.status_code != 200:
            return False
        result = response.json()
        return (isinstance(result, dict) and type(result.get("error")) is int
                and result["error"] == 0 and result.get("key") == key)
    except (httpx.HTTPError, ValueError):
        return False


def request_forcesave(settings: OnlyOfficeSettings, *, key: str, userdata: str) -> str:
    """Ask Document Server to save the running session now; ``error`` 4 means there is nothing new."""
    command = {"c": "forcesave", "key": key, "userdata": str(userdata)}
    try:
        with httpx.Client(timeout=min(settings.fetch_timeout_sec, 5.0), follow_redirects=False) as client:
            response = client.post(
                f"{settings.internal_url}/command",
                params={"shardkey": key},
                json={**command, "token": _sign(command, settings.jwt_secret)},
            )
        if response.status_code != 200:
            return "failed"
        result = response.json()
        error = result.get("error") if isinstance(result, dict) else None
        if error == 0:
            return "requested"
        if error == 4:
            return "no_changes"
        return "failed"
    except (httpx.HTTPError, ValueError):
        return "failed"


def request_session_info(settings: OnlyOfficeSettings, *, key: str) -> list[str]:
    """Ids of users inside the live editing session; empty on any failure — presence is best-effort."""
    command = {"c": "info", "key": key}
    try:
        with httpx.Client(timeout=min(settings.fetch_timeout_sec, 5.0), follow_redirects=False) as client:
            response = client.post(
                f"{settings.internal_url}/command",
                params={"shardkey": key},
                json={**command, "token": _sign(command, settings.jwt_secret)},
            )
        if response.status_code != 200:
            return []
        result = response.json()
        if not isinstance(result, dict) or result.get("error") != 0:
            return []
        users = result.get("users")
        return [str(uid) for uid in users] if isinstance(users, list) else []
    except (httpx.HTTPError, ValueError):
        return []


EXPORT_OUTPUT_TYPES = {"pdf": ("pdf", "application/pdf")}


def request_conversion(settings: OnlyOfficeSettings, *, filetype: str, key: str, outputtype: str,
                       title: str, url: str) -> str:
    """Run /ConvertService.ashx synchronously; returns the temporary result URL on Document Server."""
    payload = {
        "async": False,
        "filetype": str(filetype or "").lstrip("."),
        "key": str(key or ""),
        "outputtype": str(outputtype or "").lstrip("."),
        "title": str(title or "")[:200],
        "url": str(url or ""),
    }
    try:
        with httpx.Client(timeout=settings.fetch_timeout_sec, follow_redirects=False) as client:
            response = client.post(
                f"{settings.internal_url}/ConvertService.ashx",
                json={**payload, "token": _sign(payload, settings.jwt_secret)},
            )
        if response.status_code != 200:
            raise OnlyOfficeError(f"Document Server returned {response.status_code}")
        result = _parse_conversion_result(response.text)
    except httpx.HTTPError as exc:
        raise OnlyOfficeError("Document Server conversion request failed") from exc
    file_url = str(result.get("fileUrl") or "").strip()
    if result.get("endConvert") is True and file_url:
        return file_url
    raise OnlyOfficeError(f"Document Server could not convert the document (code {result.get('error')})")


def _parse_conversion_result(text: str) -> dict:
    """ConvertService answers XML (the Document Server default) or JSON; normalize both to one shape."""
    raw = str(text or "").strip()
    if raw.startswith("{"):
        try:
            data = json.loads(raw)
        except ValueError:
            return {}
        return data if isinstance(data, dict) else {}
    if not raw.startswith("<"):
        return {}
    try:
        root = ET.fromstring(raw)
    except ET.ParseError:
        return {}

    def value(tag: str) -> str:
        element = root.find(tag)
        return str(element.text).strip() if element is not None and element.text else ""

    result = {
        "fileUrl": value("FileUrl"),
        "fileType": value("FileType").lower(),
        "endConvert": value("EndConvert").lower() == "true",
    }
    error = value("Error")
    if error:
        try:
            result["error"] = int(error)
        except ValueError:
            result["error"] = error
    return result


def _sign(claims: dict, secret: str) -> str:
    return jwt.encode(claims, secret, algorithm="HS256")


def sign_browser_payload(settings: OnlyOfficeSettings, data: dict) -> str:
    return _sign({**data, "exp": int(time.time()) + SOURCE_TOKEN_TTL_SEC}, settings.jwt_secret)


def _decode(token: str, secret: str) -> dict:
    try:
        return jwt.decode(token, secret, algorithms=["HS256"], options={"verify_aud": False})
    except JWTError as exc:
        raise OnlyOfficeAuthError("Invalid token") from exc


def make_url_token(settings: OnlyOfficeSettings, kind: str, claims: dict, *, ttl_sec: int) -> str:
    return _sign({**claims, "typ": kind, "exp": int(time.time()) + int(ttl_sec)}, settings.jwt_secret)


def make_source_token(settings: OnlyOfficeSettings, *, file_id: str, blob_id: str) -> str:
    # The browser sees this URL in the editor config: keep it short-lived (Document Server fetches it once, on open).
    return make_url_token(settings, _SOURCE_TOKEN_TYPE, {"fid": file_id, "bid": blob_id}, ttl_sec=SOURCE_TOKEN_TTL_SEC)


def make_callback_token(settings: OnlyOfficeSettings, *, file_id: str) -> str:
    # The closing save of a long editing session must still be accepted; the callback body is signed separately.
    return make_url_token(settings, _CALLBACK_TOKEN_TYPE, {"fid": file_id}, ttl_sec=settings.token_ttl_sec)


def read_url_token(settings: OnlyOfficeSettings, token: str, kind: str) -> dict:
    claims = _decode(str(token or ""), settings.jwt_secret)
    if claims.get("typ") != kind:
        raise OnlyOfficeAuthError("Invalid token")
    return claims


def _document_permissions(file_name: str, *, can_edit: bool, can_comment: bool) -> dict:
    permissions = {"edit": can_edit, "download": True, "print": True, "comment": can_comment}
    if document_type_for(file_name) == "cell":
        # The Protection tab lets a user lock ranges for everyone else, but this deployment has
        # no onRequestUsers flow, so a range creator can never grant other editors access: the
        # feature can only break filtering/editing for the whole team. Hidden, not blocked —
        # existing protected documents keep their protection, nobody can add new one.
        permissions["protect"] = False
    return permissions


def build_editor_config(
    settings: OnlyOfficeSettings,
    *,
    file_id: str,
    file_name: str,
    blob_id: str,
    revision: int,
    user_id: int,
    user_name: str,
    role: str = ROLE_EDIT,
    document_key: str | None = None,
    ui_theme: str | None = None,
) -> dict:
    can_edit = role in EDITING_ROLES
    can_comment = role in WRITING_ROLES
    source_token = make_source_token(settings, file_id=file_id, blob_id=blob_id)
    callback_token = make_callback_token(settings, file_id=file_id)
    base = f"{settings.app_base_url}/api/v1/my-files/office"
    config = {
        "documentType": document_type_for(file_name),
        "document": {
            "fileType": editable_extension(file_name).lstrip("."),
            # A running session owns one key (see AppMyFile.office_session_key): late joiners
            # must join it instead of forking onto the new revision's key.
            "key": str(document_key or "") or build_document_key(file_id, revision),
            "title": file_name,
            "url": f"{base}/source?t={quote(source_token)}",
            "permissions": _document_permissions(file_name, can_edit=can_edit, can_comment=can_comment),
        },
        "editorConfig": {
            # A commenter opens the editor in "edit" mode with edit=false/comment=true: Document Server limits it to comments.
            "mode": "edit" if can_comment else "view",
            "lang": "ru",
            "callbackUrl": f"{base}/callback?t={quote(callback_token)}",
            "user": {"id": str(int(user_id)), "name": str(user_name or f"user-{user_id}")[:120]},
            # Forcesave checkpoints save mid-session progress and keep a restorable version
            # per save; the session key stays pinned so saves cannot fork the session.
            "customization": {"autosave": True, "forcesave": True,
                              "close": {"visible": True, "text": "Закрыть документ"}},
        },
    }
    if ui_theme in {"theme-dark", "theme-light"}:
        config["editorConfig"]["customization"]["uiTheme"] = ui_theme
    config["token"] = _sign(config, settings.jwt_secret)
    return config


# Compact read-only preview: embedded viewers use the Common Viewer (no live co-editing).
_VIEWER_SOURCE_KINDS = {"word": "word", "excel": "cell", "presentation": "slide"}
VIEWER_TYPES = frozenset({"embedded", "view"})


def viewer_document_type(*, file_name: str, source_kind: str = "") -> str:
    """Map a previewable office file to a DocEditor documentType."""
    kind = _VIEWER_SOURCE_KINDS.get(str(source_kind or "").lower())
    if kind:
        return kind
    return viewable_document_type(file_name)


def build_viewer_config(
    settings: OnlyOfficeSettings,
    *,
    file_name: str,
    source_url: str,
    document_key: str,
    source_kind: str = "",
    ui_theme: str | None = None,
    viewer_type: str = "embedded",
    user_id: int = 0,
    user_name: str = "",
) -> dict:
    """Read-only DocEditor config: no edit session, no callback, Common Viewer."""
    kind = str(viewer_type or "embedded").lower()
    config: dict = {
        # ``embedded`` gives the compact Common Viewer UI (no editing ribbon).
        "type": "embedded" if kind == "embedded" else "desktop",
        "documentType": viewer_document_type(file_name=file_name, source_kind=source_kind),
        "document": {
            "fileType": editable_extension(file_name).lstrip("."),
            "key": str(document_key or "")[:128],
            "title": file_name,
            "url": str(source_url or ""),
            "permissions": {
                "edit": False,
                "comment": False,
                "review": False,
                "fillForms": False,
                "download": True,
                "print": True,
                "copy": True,
            },
        },
        "editorConfig": {
            "mode": "view",
            "lang": "ru",
            "user": {"id": str(int(user_id or 0)) or "0", "name": str(user_name or "viewer")[:120]},
            "customization": {
                "autosave": False,
                "compactHeader": kind == "embedded",
                "compactToolbar": kind == "embedded",
                "toolbarNoTabs": kind == "embedded",
                "coEditing": {"mode": "strict", "change": False},
            },
        },
    }
    if ui_theme in {"theme-dark", "theme-light"}:
        config["editorConfig"]["customization"]["uiTheme"] = ui_theme
    config["token"] = _sign(config, settings.jwt_secret)
    return config


_MAIL_VIEW_TOKEN_TYPE = "mvsrc"


def make_mail_view_source_token(
    settings: OnlyOfficeSettings,
    *,
    user_id: int,
    message_id: str,
    attachment_ref: str,
    mailbox_id: str,
) -> str:
    return make_url_token(
        settings,
        _MAIL_VIEW_TOKEN_TYPE,
        {
            "uid": int(user_id),
            "mid": str(message_id or "")[:200],
            "ref": str(attachment_ref or "")[:300],
            "mbx": str(mailbox_id or "")[:200],
        },
        ttl_sec=SOURCE_TOKEN_TTL_SEC,
    )


def read_mail_view_source_token(settings: OnlyOfficeSettings, token: str) -> dict:
    return read_url_token(settings, token, _MAIL_VIEW_TOKEN_TYPE)


def verify_callback(settings: OnlyOfficeSettings, body: dict, authorization: str = "") -> dict:
    """Return the signed callback claims; unsigned bodies are rejected."""
    token = str(body.get("token") or "").strip()
    if not token:
        header = str(authorization or "").strip()
        if header.lower().startswith("bearer "):
            token = header[7:].strip()
    if not token:
        raise OnlyOfficeAuthError("Callback is not signed")
    claims = _decode(token, settings.jwt_secret)
    nested = claims.get("payload")
    return nested if isinstance(nested, dict) else claims


def rewrite_document_url(settings: OnlyOfficeSettings, url: str) -> str:
    """Map the browser-facing Document Server URL of the saved file to the internal address."""
    parts = urlsplit(str(url or ""))
    path = parts.path
    prefix = settings.public_path
    if path.startswith(prefix + "/"):
        path = path[len(prefix):]
    if not path.startswith(_DS_CACHE_PATH_PREFIX) or ".." in path:
        raise OnlyOfficeAuthError("Unexpected document URL")
    query = f"?{parts.query}" if parts.query else ""
    return f"{settings.internal_url}{path}{query}"


def fetch_document(settings: OnlyOfficeSettings, url: str, destination: Path, *, max_bytes: int) -> int:
    """Stream the saved document into ``destination`` with a hard size limit.

    A response that ends short of its declared length must not be mistaken for a complete
    document: the per-read timeout alone cannot detect a truncated or dripping transfer.
    """
    internal_url = rewrite_document_url(settings, url)
    written = 0
    deadline = time.monotonic() + max(float(settings.fetch_timeout_sec), 5.0) * 4
    with httpx.Client(timeout=settings.fetch_timeout_sec, follow_redirects=False) as client:
        # identity encoding: the content-length completeness check compares decoded
        # bytes against wire bytes, which breaks if the response is gzip-compressed.
        with client.stream("GET", internal_url, headers={"Accept-Encoding": "identity"}) as response:
            if response.status_code != 200:
                raise OnlyOfficeError(f"Document Server returned {response.status_code}")
            declared = response.headers.get("content-length")
            with destination.open("wb") as target:
                for chunk in response.iter_bytes(1024 * 1024):
                    if time.monotonic() > deadline:
                        raise OnlyOfficeError("Document download exceeded the overall time budget")
                    written += len(chunk)
                    if written > max_bytes:
                        raise OnlyOfficeError("Saved document exceeds the size limit")
                    target.write(chunk)
            if declared is not None:
                try:
                    expected = int(declared)
                except ValueError:
                    expected = -1
                if expected >= 0 and written != expected:
                    raise OnlyOfficeError(
                        f"Document download truncated: {written} of {expected} bytes received"
                    )
    return written
