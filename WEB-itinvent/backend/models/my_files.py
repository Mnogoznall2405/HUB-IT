"""API schemas for the personal file storage feature."""
from __future__ import annotations

from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, Field, model_validator, StrictBool, StrictInt


class MyFileResponse(BaseModel):
    id: str
    original_file_name: str
    download_file_name: str
    mime_type: str
    download_mime_type: str
    original_size_bytes: int
    stored_size_bytes: int
    saved_size_bytes: int
    retention_days: int
    folder_id: str | None = None
    status: str
    storage_mode: str
    error_text: str = ""
    security_scan_status: str = "pending"
    preview_kind: str = "unsupported"
    preview_available: bool = False
    preview_status: str = "unsupported"
    preview_max_bytes: int = 0
    is_shared: bool = False
    is_favorite: bool = False
    collaborators_count: int = 0
    shared_with_me: bool = False
    can_manage_access: bool = False
    # my_role retains its existing meaning (the folder role in library lists).
    my_role: str = ""
    document_role: Literal['owner', 'edit', 'comment', 'view'] | None = None
    document_role_source: Literal['admin', 'library', 'direct', 'author'] | None = None
    owner_username: str = ""
    folder_name: str = ""
    # Set only on rows that come from a shared library but are listed outside it (recent files, search).
    library_id: str | None = None
    library_name: str = ""
    share_expires_at: datetime | None = None
    created_at: datetime | None = None
    updated_at: datetime | None = None
    expires_at: datetime | None = None


class MyFileFolderResponse(BaseModel):
    id: str
    name: str
    parent_id: str | None = None
    file_count: int = 0
    is_shared: bool = False
    is_favorite: bool = False
    collaborators_count: int = 0
    shared_with_me: bool = False
    my_role: str = ""
    owner_username: str = ""
    library_id: str | None = None
    library_name: str = ""
    created_at: datetime | None = None
    updated_at: datetime | None = None


class MyFileCopyRequest(BaseModel):
    """Where the copy goes: a folder (of the disk or of a library), a library root, or the disk root."""

    folder_id: str | None = Field(default=None, max_length=64)
    library_id: str | None = Field(default=None, max_length=64)


class MyFileSelectionShareRequest(BaseModel):
    file_ids: list[Annotated[str, Field(min_length=1, max_length=64)]] = Field(min_length=2, max_length=100)


class MyFileLibraryMoveRequest(BaseModel):
    library_id: str = Field(min_length=1, max_length=64)
    folder_id: str | None = Field(default=None, max_length=64)


class MyFileBlankDocumentRequest(BaseModel):
    kind: str = Field(min_length=1, max_length=8)
    name: str | None = Field(default=None, max_length=255)
    folder_id: str | None = Field(default=None, max_length=64)
    library_id: str | None = Field(default=None, max_length=64)
    # Conscious choice on the personal disk, exactly like an upload: the value is
    # required there and validated against ALLOWED_RETENTION_DAYS by the service.
    # Inside a library it is ignored — library documents are kept forever by policy.
    # StrictInt matches the upload/retention contracts: lax JSON values
    # (7.0, "7", true) must not be silently coerced into a retention decision.
    retention_days: StrictInt | None = None

    @model_validator(mode="after")
    def _require_retention_on_personal_disk(self):
        if not (self.library_id or "").strip() and self.retention_days is None:
            raise ValueError(
                "retention_days is required for a document on the personal disk "
                "(one of 0, 1, 3, 7, 10 or 30; 0 keeps the document forever)"
            )
        return self


class MyFileFolderCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    parent_id: str | None = Field(default=None, max_length=64)
    library_id: str | None = Field(default=None, max_length=64)


class MyFileFolderUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    parent_id: str | None = Field(default=None, max_length=64)
    is_favorite: bool | None = None


class MyFileUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=512)
    folder_id: str | None = Field(default=None, max_length=64)
    is_favorite: bool | None = None


class MyFileLibraryInfo(BaseModel):
    id: str
    name: str
    my_role: str = ""


class MyFileListResponse(BaseModel):
    items: list[MyFileResponse] = Field(default_factory=list)
    folders: list[MyFileFolderResponse] = Field(default_factory=list)
    breadcrumbs: list[MyFileFolderResponse] = Field(default_factory=list)
    folder: MyFileFolderResponse | None = None
    library: MyFileLibraryInfo | None = None
    # Opt-in merged payloads (include=tree,quota): what GET /my-files/folders
    # and GET /my-files/quota would return, folded into the listing round-trip.
    tree_folders: list[MyFileFolderResponse] = Field(default_factory=list)
    quota: MyFileQuotaResponse | None = None
    # Opt-in keyset pagination (limit>0): pass back as ?cursor= to fetch the
    # next page; null/absent keeps the legacy all-rows contract untouched.
    next_cursor: str | None = None
    # Live-row total of the requested (filtered) set — populated together with
    # pagination so the client can label "select all N" without a second call.
    total: int | None = None


class MyFileFolderListResponse(BaseModel):
    items: list[MyFileFolderResponse] = Field(default_factory=list)


class MyFileTrashResponse(BaseModel):
    items: list[MyFileResponse] = Field(default_factory=list)
    folders: list[MyFileFolderResponse] = Field(default_factory=list)


class MyFileQuotaResponse(BaseModel):
    used_bytes: int
    limit_bytes: int
    remaining_bytes: int


class MyFileUploadSessionCreateRequest(BaseModel):
    exclusive: StrictBool = False
    file_name: str = Field(min_length=1, max_length=512)
    file_size: int = Field(gt=0)
    retention_days: StrictInt
    mime_type: str = Field(default="application/octet-stream", max_length=255)
    folder_id: str | None = Field(default=None, max_length=64)
    library_id: str | None = Field(default=None, max_length=64)


class MyFileUploadSessionResponse(BaseModel):
    exclusive: bool = False
    file_id: str
    chunk_size_bytes: int
    uploaded_bytes: int
    file_size_bytes: int
    retention_days: int
    ranges: list[list[int]] = Field(default_factory=list)
    complete: bool = False


class MyFileRetentionUpdateRequest(BaseModel):
    file_ids: list[str] = Field(min_length=1, max_length=200)
    retention_days: StrictInt


class MyFileRetentionUpdateItem(BaseModel):
    file_id: str
    ok: bool = False
    expires_at: str | None = None
    retention_days: int | None = None
    error: str = ''


class MyFileRetentionUpdateResponse(BaseModel):
    results: list[MyFileRetentionUpdateItem] = Field(default_factory=list)
    updated: int = 0


class MyFileShareResponse(BaseModel):
    token: str
    public_path: str
    expires_at: datetime | None = None


class MyFileSelectionShareResponse(MyFileShareResponse):
    file_count: int


class MyFileLinkSource(BaseModel):
    id: str
    name: str
    library_id: str | None = None
    library_name: str = ""
    folder_id: str | None = None
    folder_path: list[str] = Field(default_factory=list)


class MyFilePublicLinkResponse(MyFileShareResponse):
    kind: Literal["file", "folder", "selection"]
    created_at: datetime | None = None
    sources: list[MyFileLinkSource]
    file_count: int = 0


class PublicMyFolderFileResponse(BaseModel):
    id: str
    file_name: str
    relative_path: str = ""
    size_bytes: int
    mime_type: str
    preview_kind: str = "unsupported"
    preview_available: bool = False
    expires_at: datetime | None = None


class PublicMyFolderResponse(BaseModel):
    is_selection: bool = False
    folder_name: str
    share_created_at: datetime | None = None
    items: list[PublicMyFolderFileResponse] = Field(default_factory=list)


class PublicMyFilePreviewResponse(BaseModel):
    preview_kind: str
    source_kind: str = ""
    source_filename: str = ""
    pdf_filename: str = ""
    page_count: int = 0
    sheets: list[dict] = Field(default_factory=list)
    preview_url: str = ""


class PublicMyFileResponse(BaseModel):
    file_name: str
    size_bytes: int
    mime_type: str
    expires_at: datetime | None = None
    preview_kind: str = "unsupported"
    preview_available: bool = False
    preview_max_bytes: int = 0


class MyFileDownloadGrantResponse(BaseModel):
    download_path: str
    expires_at: datetime | None = None
    expires_in_seconds: int = 120


class MyFileAuditItemResponse(BaseModel):
    id: int
    file_id: str | None = None
    action: str
    actor_user_id: int
    actor_username: str
    ip_address: str
    user_agent: str
    details: str = ""
    created_at: datetime | None = None


class MyFileAuditResponse(BaseModel):
    items: list[MyFileAuditItemResponse] = Field(default_factory=list)
    download_count: int = 0
    unique_download_ips: int = 0


class MyFilesAdminUserStat(BaseModel):
    user_id: int
    username: str
    full_name: str | None = None
    files_count: int = 0
    used_bytes: int = 0
    shared_count: int = 0
    folders_count: int = 0
    active_uploads: int = 0
    last_activity_at: datetime | None = None
    quota_limit_bytes: int = 0
    quota_is_custom: bool = False


class MyFilesAdminTotals(BaseModel):
    files_count: int = 0
    used_bytes: int = 0
    stored_bytes: int = 0
    storage_total_bytes: int = 0
    storage_free_bytes: int = 0
    shared_count: int = 0
    active_uploads: int = 0
    processing_queue: int = 0


class MyFilesAdminStatsResponse(BaseModel):
    items: list[MyFilesAdminUserStat] = Field(default_factory=list)
    total: int = 0
    totals: MyFilesAdminTotals = Field(default_factory=MyFilesAdminTotals)


class MyFilesAdminFileResponse(MyFileResponse):
    owner_user_id: int
    owner_label: str = ""
    uploaded_by_user_id: int | None = None
    uploaded_by_username: str = ""
    deleted_at: datetime | None = None
    can_open: bool = False
    can_restore: bool = False


class MyFilesAdminFileListResponse(BaseModel):
    items: list[MyFilesAdminFileResponse] = Field(default_factory=list)
    total: int
    limit: int
    offset: int


class MyFilesIntegrityExample(BaseModel):
    code: str
    file_id: str | None = None


class MyFilesIntegrityResponse(BaseModel):
    state: Literal["not_run", "limit", "failed", "changed", "complete"]
    checked_at: datetime | None = None
    ready: int = 0
    trash: int = 0
    versions: int = 0
    archives: int = 0
    objects: int = 0
    verified: int = 0
    size_only: int = 0
    deferred: int = 0
    hash_budget_used: int = 0
    issues: dict[str, int] = Field(default_factory=dict)
    acknowledgements: dict[str, int] = Field(default_factory=dict)
    examples: list[MyFilesIntegrityExample] = Field(default_factory=list)
