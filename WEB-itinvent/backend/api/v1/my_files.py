"""Personal file storage API."""
from __future__ import annotations

import logging
from pathlib import Path
from typing import Literal
from urllib.parse import quote, unquote

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, status
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from starlette.background import BackgroundTask

from backend.api.deps import get_current_admin_user, require_permission
from backend.api.v1.my_files_download_grant_rate_limit import (
    enforce_download_grant_consume_limits,
    enforce_download_grant_mint_limits,
    enforce_download_grant_miss_limit,
)
from backend.api.v1.my_files_public_rate_limit import (
    enforce_public_download_limits,
    enforce_public_meta_limits,
    enforce_public_miss_limit,
    enforce_public_preview_content_limits,
    enforce_public_preview_limits,
)
from backend.api.v1.my_files_upload_rate_limit import enforce_upload_limits
from backend.config import config
from backend.models.auth import User
from backend.models.my_files import (
    MyFileAuditResponse,
    MyFileCopyRequest,
    MyFileDownloadGrantResponse,
    MyFileFolderCreateRequest,
    MyFileFolderListResponse,
    MyFileFolderResponse,
    MyFileFolderUpdateRequest,
    MyFileLibraryMoveRequest,
    MyFilesIntegrityResponse,
    MyFileListResponse,
    MyFilePublicLinkResponse,
    MyFileQuotaResponse,
    MyFileResponse,
    MyFileRetentionUpdateRequest,
    MyFileRetentionUpdateResponse,
    MyFileSelectionShareRequest,
    MyFileSelectionShareResponse,
    MyFileShareResponse,
    MyFileTrashResponse,
    MyFileUpdateRequest,
    MyFileUploadSessionCreateRequest,
    MyFileUploadSessionResponse,
    MyFilesAdminStatsResponse,
    MyFilesAdminFileResponse,
    MyFilesAdminFileListResponse,
    PublicMyFilePreviewResponse,
    PublicMyFileResponse,
    PublicMyFolderResponse,
)
from backend.services.authorization_service import (
    PERM_MY_FILES_AUDIT_READ,
    PERM_MY_FILES_READ,
    PERM_MY_FILES_SHARE,
    PERM_MY_FILES_STATS_READ,
    PERM_MY_FILES_WRITE,
)
from backend.services.my_files_copy_service import my_files_copy_service
from backend.services.my_files_admin_service import my_files_admin_service
from backend.services.my_files_service import (
    _UNSET,
    CHUNK_SIZE,
    MAX_FILE_SIZE_BYTES,
    STORAGE_ZSTD,
    UPLOAD_CHUNK_MAX_SIZE_BYTES,
    MyFilesCapacityError,
    MyFilesConfigurationError,
    MyFilesGrantConsumedError,
    MyFilesNotFoundError,
    MyFilesRequestMeta,
    MyFilesValidationError,
    my_files_service,
)
from backend.utils.request_network import build_request_network_context


logger = logging.getLogger(__name__)

router = APIRouter()

_DOWNLOAD_SECURITY_HEADERS = {
    "Cache-Control": "no-store, max-age=0",
    "Pragma": "no-cache",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox",
}


def _request_meta(request: Request) -> MyFilesRequestMeta:
    network_context = build_request_network_context(request)
    return MyFilesRequestMeta(
        ip_address=network_context.client_ip,
        user_agent=str(request.headers.get("user-agent") or ""),
    )


def _set_public_response_headers(response: Response) -> None:
    response.headers["Cache-Control"] = "no-store, max-age=0"
    response.headers["Pragma"] = "no-cache"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["X-Content-Type-Options"] = "nosniff"


def _enforce_trusted_browser_origin(request: Request) -> None:
    fetch_site = str(request.headers.get("sec-fetch-site") or "").strip().lower()
    if fetch_site == "cross-site":
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Cross-site request is not allowed")
    origin = str(request.headers.get("origin") or "").strip().rstrip("/")
    if not origin:
        return
    trusted_origins = {str(item or "").strip().rstrip("/") for item in config.app.cors_origins if str(item or "").strip()}
    if origin not in trusted_origins:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Request origin is not allowed")


def _service_error_to_http(exc: Exception) -> HTTPException:
    if isinstance(exc, MyFilesConfigurationError):
        return HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc))
    if isinstance(exc, MyFilesNotFoundError):
        return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc))
    if isinstance(exc, MyFilesGrantConsumedError):
        return HTTPException(status_code=status.HTTP_410_GONE, detail=str(exc))
    if isinstance(exc, MyFilesValidationError):
        return HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    if isinstance(exc, MyFilesCapacityError):
        return HTTPException(status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail=str(exc), headers={"Retry-After": "30"})
    # Unmapped failures (storage/SMB errors, locks, client aborts) used to become a bare 500 with no trace.
    logger.error("my_files.request_failed error_type=%s", type(exc).__name__, exc_info=exc)
    return HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="My files request failed")


def _service_error_to_secure_http(exc: Exception) -> HTTPException:
    error = _service_error_to_http(exc)
    headers = dict(error.headers or {})
    headers.update(_DOWNLOAD_SECURITY_HEADERS)
    error.headers = headers
    return error


async def _stream_request_to_spool(request: Request, spool_path: Path, *, expected_size: int) -> int:
    size = 0
    spool_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        with spool_path.open("wb") as target:
            async for chunk in request.stream():
                if not chunk:
                    continue
                size += len(chunk)
                if size > MAX_FILE_SIZE_BYTES:
                    raise MyFilesValidationError("File exceeds upload limit")
                if size > int(expected_size):
                    raise MyFilesValidationError("Uploaded file size does not match reservation")
                target.write(chunk)
    except Exception:
        try:
            spool_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    if size != int(expected_size):
        try:
            spool_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise MyFilesValidationError("Uploaded file size does not match reservation")
    return size


async def _read_upload_chunk(request: Request) -> bytes:
    raw_content_length = str(request.headers.get("content-length") or "").strip()
    if raw_content_length:
        try:
            if int(raw_content_length) > UPLOAD_CHUNK_MAX_SIZE_BYTES:
                raise MyFilesValidationError("Upload chunk exceeds size limit")
        except ValueError as exc:
            raise MyFilesValidationError("Upload chunk content length is invalid") from exc

    payload = bytearray()
    async for chunk in request.stream():
        if not chunk:
            continue
        payload.extend(chunk)
        if len(payload) > UPLOAD_CHUNK_MAX_SIZE_BYTES:
            raise MyFilesValidationError("Upload chunk exceeds size limit")
    if not payload:
        raise MyFilesValidationError("Upload chunk is empty")
    return bytes(payload)


def _content_disposition(file_name: str, *, inline: bool = False) -> str:
    raw_name = str(file_name or "file.bin")
    safe_name = "".join(ch if 32 <= ord(ch) < 127 and ch not in '"\\' else "_" for ch in raw_name) or "file.bin"
    disposition = "inline" if inline else "attachment"
    return f'{disposition}; filename="{safe_name}"; filename*=UTF-8\'\'{quote(raw_name)}'


class _RangeNotSatisfiable(Exception):
    pass


def _parse_single_byte_range(raw_header: str, total: int) -> tuple[int, int]:
    """Parse one RFC7233 byte range; returns (start, end_exclusive)."""
    if total <= 0:
        raise _RangeNotSatisfiable
    spec = str(raw_header or "").strip()
    if not spec.lower().startswith("bytes="):
        raise _RangeNotSatisfiable
    spec = spec[len("bytes="):]
    if "," in spec:
        raise _RangeNotSatisfiable
    first, separator, last = spec.partition("-")
    if not separator:
        raise _RangeNotSatisfiable
    first = first.strip()
    last = last.strip()
    try:
        if first:
            start = int(first)
            end = int(last) if last else total - 1
            if start < 0 or end < start or start >= total:
                raise _RangeNotSatisfiable
            return start, min(end, total - 1) + 1
        if not last:
            raise _RangeNotSatisfiable
        suffix_length = int(last)
        if suffix_length <= 0:
            raise _RangeNotSatisfiable
        if suffix_length >= total:
            return 0, total
        return total - suffix_length, total
    except ValueError as exc:
        raise _RangeNotSatisfiable from exc


def _download_response(payload, request: Request | None = None) -> Response:
    if payload.mode == STORAGE_ZSTD:
        total = int(payload.download_size_bytes or 0)
        headers = dict(_DOWNLOAD_SECURITY_HEADERS)
        headers["Content-Disposition"] = _content_disposition(payload.file_name)
        headers["Accept-Ranges"] = "bytes"
        range_header = str(request.headers.get("range") or "").strip() if request is not None else ""
        if range_header:
            try:
                start, end = _parse_single_byte_range(range_header, total)
            except _RangeNotSatisfiable:
                error_headers = dict(_DOWNLOAD_SECURITY_HEADERS)
                error_headers["Content-Range"] = f"bytes */{total}"
                return Response(status_code=status.HTTP_416_REQUESTED_RANGE_NOT_SATISFIABLE, headers=error_headers)
            headers["Content-Length"] = str(end - start)
            headers["Content-Range"] = f"bytes {start}-{end - 1}/{total}"
            return StreamingResponse(
                my_files_service.iter_zstd_download(payload.path, start=start, end=end),
                status_code=status.HTTP_206_PARTIAL_CONTENT,
                media_type=payload.media_type,
                headers=headers,
            )
        headers["Content-Length"] = str(total)
        return StreamingResponse(
            my_files_service.iter_zstd_download(payload.path),
            media_type=payload.media_type,
            headers=headers,
        )
    response = FileResponse(
        path=str(payload.path),
        media_type=payload.media_type,
        filename=payload.file_name,
        headers=_DOWNLOAD_SECURITY_HEADERS,
        background=BackgroundTask(payload.path.unlink, missing_ok=True) if getattr(payload, "cleanup_after", False) else None,
    )
    response.chunk_size = CHUNK_SIZE
    return response


@router.get("", response_model=MyFileListResponse)
@router.get("/", response_model=MyFileListResponse)
async def list_my_files(
    folder_id: str | None = Query(default=None, max_length=64),
    view: str = Query(default="", max_length=16),
    q: str = Query(default="", max_length=128),
    library_id: str | None = Query(default=None, max_length=64),
    include: str = Query(default="", max_length=64),
    limit: int = Query(default=0, ge=0, le=1000),
    # Keyset cursor embeds the tail row's sort value — a 512-char UTF-8 file
    # name base64s to ~2.7 KB, so the bound must leave headroom.
    cursor: str = Query(default="", max_length=4096),
    sort: str = Query(default="", max_length=16),
    order: str = Query(default="", max_length=8),
    type_filter: str = Query(default="", max_length=16),
    date_filter: str = Query(default="", max_length=16),
    tz_offset_minutes: int = Query(default=0, ge=-840, le=840),
    expiring: bool = Query(default=False),
    response: Response = None,
    if_none_match: str | None = Header(default=None),
    current_user: User = Depends(require_permission(PERM_MY_FILES_READ)),
) -> dict:
    try:
        result = await run_in_threadpool(
            my_files_service.list_files,
            user_id=int(current_user.id),
            folder_id=folder_id,
            view=view,
            query=q,
            library_id=library_id,
            include=include,
            if_none_match=if_none_match or "",
            limit=limit,
            cursor=cursor,
            sort=sort,
            order=order,
            type_filter=type_filter,
            date_filter=date_filter,
            tz_offset_minutes=tz_offset_minutes,
            expiring=expiring,
        )
        etag = str(result.pop("etag", "") or "")
        if result.get("not_modified"):
            return Response(status_code=304, headers={"ETag": etag} if etag else None)
        if etag and response is not None:
            response.headers["ETag"] = etag
        return result
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.get("/folders", response_model=MyFileFolderListResponse)
async def list_my_file_folders(
    library_id: str | None = Query(default=None, max_length=64),
    current_user: User = Depends(require_permission(PERM_MY_FILES_READ)),
) -> dict:
    try:
        return {
            "items": await run_in_threadpool(
                my_files_service.list_folders, user_id=int(current_user.id), library_id=library_id
            )
        }
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.post("/folders", response_model=MyFileFolderResponse, status_code=status.HTTP_201_CREATED)
async def create_my_file_folder(
    payload: MyFileFolderCreateRequest,
    request: Request,
    current_user: User = Depends(require_permission(PERM_MY_FILES_WRITE)),
) -> dict:
    _enforce_trusted_browser_origin(request)
    try:
        return await run_in_threadpool(
            my_files_service.create_folder,
            actor=current_user,
            name=payload.name,
            parent_id=payload.parent_id,
            library_id=payload.library_id,
            meta=_request_meta(request),
        )
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.patch("/folders/{folder_id}", response_model=MyFileFolderResponse)
async def update_my_file_folder(
    folder_id: str,
    payload: MyFileFolderUpdateRequest,
    request: Request,
    current_user: User = Depends(require_permission(PERM_MY_FILES_WRITE)),
) -> dict:
    _enforce_trusted_browser_origin(request)
    try:
        fields_set = payload.model_fields_set
        return await run_in_threadpool(
            my_files_service.update_folder,
            actor=current_user,
            folder_id=folder_id,
            name=payload.name if "name" in fields_set else _UNSET,
            parent_id=payload.parent_id if "parent_id" in fields_set else _UNSET,
            is_favorite=payload.is_favorite if "is_favorite" in fields_set else _UNSET,
            meta=_request_meta(request),
        )
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.post("/folders/{folder_id}/archive-grant", response_model=MyFileDownloadGrantResponse)
async def create_my_file_folder_archive_grant(
    folder_id: str,
    request: Request,
    current_user: User = Depends(require_permission(PERM_MY_FILES_READ)),
) -> dict:
    _enforce_trusted_browser_origin(request)
    await run_in_threadpool(enforce_download_grant_mint_limits, request, user_id=int(current_user.id))
    try:
        return await run_in_threadpool(
            my_files_service.create_folder_archive_grant,
            folder_id=folder_id,
            user_id=int(current_user.id),
            actor=current_user,
            meta=_request_meta(request),
        )
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.delete("/folders/{folder_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_my_file_folder(
    folder_id: str,
    request: Request,
    current_user: User = Depends(require_permission(PERM_MY_FILES_WRITE)),
) -> Response:
    _enforce_trusted_browser_origin(request)
    try:
        await run_in_threadpool(
            my_files_service.delete_folder,
            actor=current_user,
            folder_id=folder_id,
            meta=_request_meta(request),
        )
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.post("/folders/{folder_id}/share", response_model=MyFileShareResponse)
async def create_my_file_folder_share(
    folder_id: str,
    request: Request,
    rotate: bool = Query(default=False),
    current_user: User = Depends(require_permission(PERM_MY_FILES_SHARE)),
) -> dict:
    _enforce_trusted_browser_origin(request)
    try:
        return await run_in_threadpool(
            my_files_service.create_folder_share,
            actor=current_user,
            folder_id=folder_id,
            rotate=rotate,
            meta=_request_meta(request),
        )
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.delete("/folders/{folder_id}/share", status_code=status.HTTP_204_NO_CONTENT)
async def revoke_my_file_folder_share(
    folder_id: str,
    request: Request,
    current_user: User = Depends(require_permission(PERM_MY_FILES_SHARE)),
) -> Response:
    _enforce_trusted_browser_origin(request)
    try:
        await run_in_threadpool(
            my_files_service.revoke_folder_share,
            actor=current_user,
            folder_id=folder_id,
            meta=_request_meta(request),
        )
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.get("/public-folders/{token}", response_model=PublicMyFolderResponse)
async def get_public_my_files_folder(
    token: str,
    request: Request,
    response: Response,
) -> dict:
    enforce_public_meta_limits(request, token)
    _set_public_response_headers(response)
    try:
        return await run_in_threadpool(my_files_service.get_public_folder, token=token)
    except MyFilesNotFoundError as exc:
        enforce_public_miss_limit(request)
        raise _service_error_to_secure_http(exc) from exc
    except Exception as exc:
        raise _service_error_to_secure_http(exc) from exc


@router.post("/selection-shares", response_model=MyFileSelectionShareResponse, status_code=status.HTTP_201_CREATED)
async def create_my_files_selection_share(
    payload: MyFileSelectionShareRequest,
    request: Request,
    response: Response,
    current_user: User = Depends(require_permission(PERM_MY_FILES_SHARE)),
) -> dict:
    _enforce_trusted_browser_origin(request)
    _set_public_response_headers(response)
    try:
        return await run_in_threadpool(
            my_files_service.create_selection_share, actor=current_user,
            file_ids=payload.file_ids, meta=_request_meta(request),
        )
    except Exception as exc:
        raise _service_error_to_secure_http(exc) from exc


@router.get("/selection-shares", response_model=list[MyFileSelectionShareResponse])
async def list_my_files_selection_shares(
    response: Response,
    current_user: User = Depends(require_permission(PERM_MY_FILES_SHARE)),
) -> list[dict]:
    _set_public_response_headers(response)
    try:
        return await run_in_threadpool(my_files_service.list_selection_shares, actor=current_user)
    except Exception as exc:
        raise _service_error_to_secure_http(exc) from exc


@router.get("/public-links", response_model=list[MyFilePublicLinkResponse])
async def list_my_files_public_links(
    response: Response,
    current_user: User = Depends(require_permission(PERM_MY_FILES_SHARE)),
) -> list[dict]:
    _set_public_response_headers(response)
    try:
        return await run_in_threadpool(my_files_service.list_public_links, actor=current_user)
    except Exception as exc:
        raise _service_error_to_secure_http(exc) from exc


@router.delete("/selection-shares/{token}", status_code=status.HTTP_204_NO_CONTENT)
async def revoke_my_files_selection_share(
    token: str,
    request: Request,
    current_user: User = Depends(require_permission(PERM_MY_FILES_SHARE)),
) -> Response:
    _enforce_trusted_browser_origin(request)
    try:
        await run_in_threadpool(
            my_files_service.revoke_selection_share, actor=current_user, token=token, meta=_request_meta(request),
        )
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    except Exception as exc:
        raise _service_error_to_secure_http(exc) from exc


@router.get("/public-folders/{token}/files/{file_id}/preview", response_model=PublicMyFilePreviewResponse)
async def get_public_folder_file_preview(
    token: str,
    file_id: str,
    request: Request,
    response: Response,
) -> dict:
    enforce_public_preview_limits(request, token)
    _set_public_response_headers(response)
    try:
        return await run_in_threadpool(
            my_files_service.get_public_folder_file_preview_meta,
            token=token,
            file_id=file_id,
        )
    except MyFilesNotFoundError as exc:
        enforce_public_miss_limit(request)
        raise _service_error_to_secure_http(exc) from exc
    except Exception as exc:
        raise _service_error_to_secure_http(exc) from exc


@router.get("/public-folders/{token}/files/{file_id}/preview/content")
async def download_public_folder_file_preview_content(
    token: str,
    file_id: str,
    request: Request,
    variant: str = Query(default="", max_length=16),
):
    enforce_public_preview_content_limits(request, token)
    try:
        content, media_type, filename = await run_in_threadpool(
            my_files_service.get_public_folder_file_preview_content,
            token=token,
            file_id=file_id,
            variant=variant,
        )
        headers = dict(_DOWNLOAD_SECURITY_HEADERS)
        headers["Content-Disposition"] = _content_disposition(filename, inline=True)
        headers["Cache-Control"] = "private, max-age=300"
        return Response(content=content, media_type=media_type, headers=headers)
    except MyFilesNotFoundError as exc:
        enforce_public_miss_limit(request)
        raise _service_error_to_secure_http(exc) from exc
    except Exception as exc:
        raise _service_error_to_secure_http(exc) from exc


@router.post("/public-folders/{token}/files/{file_id}/download-grant", response_model=MyFileDownloadGrantResponse)
async def create_public_folder_download_grant(
    token: str,
    file_id: str,
    request: Request,
    response: Response,
) -> dict:
    enforce_public_meta_limits(request, token)
    _set_public_response_headers(response)
    try:
        return await run_in_threadpool(
            my_files_service.create_public_folder_download_grant,
            token=token,
            file_id=file_id,
        )
    except MyFilesNotFoundError as exc:
        enforce_public_miss_limit(request)
        raise _service_error_to_secure_http(exc) from exc
    except Exception as exc:
        raise _service_error_to_secure_http(exc) from exc


@router.post("/public-folders/{token}/archive-grant", response_model=MyFileDownloadGrantResponse)
async def create_public_folder_archive_grant(
    token: str,
    request: Request,
    response: Response,
) -> dict:
    enforce_public_meta_limits(request, token)
    _set_public_response_headers(response)
    try:
        return await run_in_threadpool(
            my_files_service.create_public_folder_archive_grant,
            token=token,
        )
    except MyFilesNotFoundError as exc:
        enforce_public_miss_limit(request)
        raise _service_error_to_secure_http(exc) from exc
    except Exception as exc:
        raise _service_error_to_secure_http(exc) from exc


@router.get("/trash", response_model=MyFileTrashResponse)
async def list_my_files_trash(
    library_id: str | None = Query(default=None, max_length=64),
    current_user: User = Depends(require_permission(PERM_MY_FILES_READ)),
) -> dict:
    try:
        return await run_in_threadpool(
            my_files_service.list_trash, user_id=int(current_user.id), library_id=library_id
        )
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.post("/trash/empty", status_code=status.HTTP_204_NO_CONTENT)
async def empty_my_files_trash(
    request: Request,
    library_id: str | None = Query(default=None, max_length=64),
    current_user: User = Depends(require_permission(PERM_MY_FILES_WRITE)),
) -> Response:
    _enforce_trusted_browser_origin(request)
    try:
        await run_in_threadpool(
            my_files_service.empty_trash,
            actor=current_user,
            meta=_request_meta(request),
            library_id=library_id,
        )
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.post("/trash/files/{file_id}/restore", status_code=status.HTTP_204_NO_CONTENT)
async def restore_my_file(
    file_id: str,
    request: Request,
    current_user: User = Depends(require_permission(PERM_MY_FILES_WRITE)),
) -> Response:
    _enforce_trusted_browser_origin(request)
    try:
        await run_in_threadpool(
            my_files_service.restore_file,
            file_id=file_id,
            user_id=int(current_user.id),
            actor=current_user,
            meta=_request_meta(request),
        )
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.post("/trash/folders/{folder_id}/restore", status_code=status.HTTP_204_NO_CONTENT)
async def restore_my_file_folder(
    folder_id: str,
    request: Request,
    current_user: User = Depends(require_permission(PERM_MY_FILES_WRITE)),
) -> Response:
    _enforce_trusted_browser_origin(request)
    try:
        await run_in_threadpool(
            my_files_service.restore_folder,
            actor=current_user,
            folder_id=folder_id,
            meta=_request_meta(request),
        )
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.delete("/trash/files/{file_id}", status_code=status.HTTP_204_NO_CONTENT)
async def purge_my_file(
    file_id: str,
    request: Request,
    current_user: User = Depends(require_permission(PERM_MY_FILES_WRITE)),
) -> Response:
    _enforce_trusted_browser_origin(request)
    try:
        await run_in_threadpool(
            my_files_service.purge_file,
            file_id=file_id,
            user_id=int(current_user.id),
            actor=current_user,
            meta=_request_meta(request),
        )
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.delete("/trash/folders/{folder_id}", status_code=status.HTTP_204_NO_CONTENT)
async def purge_my_file_folder(
    folder_id: str,
    request: Request,
    current_user: User = Depends(require_permission(PERM_MY_FILES_WRITE)),
) -> Response:
    _enforce_trusted_browser_origin(request)
    try:
        await run_in_threadpool(
            my_files_service.purge_folder,
            actor=current_user,
            folder_id=folder_id,
            meta=_request_meta(request),
        )
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.get("/quota", response_model=MyFileQuotaResponse)
async def get_my_files_quota(current_user: User = Depends(require_permission(PERM_MY_FILES_READ))) -> dict:
    try:
        return await run_in_threadpool(my_files_service.quota, user_id=int(current_user.id))
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.get("/audit", response_model=MyFileAuditResponse)
async def list_my_files_audit(
    limit: int = Query(default=100, ge=1, le=500),
    _: User = Depends(require_permission(PERM_MY_FILES_AUDIT_READ)),
) -> dict:
    try:
        items = await run_in_threadpool(my_files_service.list_audit, limit=limit)
        return {"items": items}
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.get("/admin/user-stats", response_model=MyFilesAdminStatsResponse)
async def list_my_files_admin_user_stats(
    limit: int = Query(default=200, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    q: str = Query(default="", max_length=128),
    _: User = Depends(require_permission(PERM_MY_FILES_STATS_READ)),
) -> dict:
    try:
        return await run_in_threadpool(
            my_files_service.admin_user_stats,
            limit=limit,
            offset=offset,
            query=q,
        )
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.get("/admin/integrity", response_model=MyFilesIntegrityResponse)
async def get_my_files_admin_integrity(
    response: Response,
    current_user: User = Depends(get_current_admin_user),
) -> dict:
    try:
        report = await run_in_threadpool(my_files_admin_service.integrity_report, actor=current_user)
    except Exception as exc:
        raise _service_error_to_http(exc) from exc
    response.headers["Cache-Control"] = "no-store"
    return report


@router.get("/admin/files", response_model=MyFilesAdminFileListResponse)
async def list_admin_files(
    q: str = Query(default="", max_length=128),
    owner_user_id: int | None = None,
    scope: Literal["all", "personal", "library"] = "all",
    state: Literal["active", "trash", "all"] = "active",
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    current_user: User = Depends(get_current_admin_user),
) -> dict:
    try:
        return await run_in_threadpool(my_files_admin_service.list_files, actor=current_user, query=q,
                                      owner_user_id=owner_user_id, scope=scope, state=state, limit=limit, offset=offset)
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.get("/admin/files/{file_id}", response_model=MyFilesAdminFileResponse)
async def get_admin_file(file_id: str, current_user: User = Depends(get_current_admin_user)) -> dict:
    try:
        return await run_in_threadpool(my_files_admin_service.get_file, actor=current_user, file_id=file_id)
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.get("/{file_id}/audit", response_model=MyFileAuditResponse)
async def list_my_file_audit(
    file_id: str,
    limit: int = Query(default=200, ge=1, le=500),
    current_user: User = Depends(require_permission(PERM_MY_FILES_READ)),
) -> dict:
    try:
        return await run_in_threadpool(
            my_files_service.list_file_audit,
            file_id=file_id,
            user_id=int(current_user.id),
            limit=limit,
        )
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.post("/assistant-copy")
async def assistant_document_copy(
    request: Request,
    file_size: int = Query(..., gt=0, le=min(MAX_FILE_SIZE_BYTES, 8 * 1024 * 1024)),
    retention_days: int = Query(7, ge=7, le=7),
    probe_only: bool = False,
    file_name: str = Header(..., alias="X-File-Name", max_length=512),
    sha256: str = Header(..., alias="X-Content-SHA256", pattern=r"^[a-f0-9]{64}$"),
    current_user: User = Depends(require_permission(PERM_MY_FILES_WRITE)),
) -> Response:
    """Resolve a private assistant output or reserve its verified bytes for scanning."""
    from backend.assistant_gateway import work_files
    from backend.assistant_gateway.grants import shared_actions_enabled
    from backend.utils.upload_limits import read_body_limited

    _enforce_trusted_browser_origin(request)
    if not shared_actions_enabled(current_user.permissions) or PERM_MY_FILES_READ not in current_user.permissions:
        raise HTTPException(403, "Недоступно сохранение документа ассистента.")
    await run_in_threadpool(enforce_upload_limits, request, user_id=int(current_user.id))
    try:
        file = work_files.WorkFile(name=unquote(file_name, errors="strict"), sha256=sha256, size=file_size)
        content = await read_body_limited(request, 0 if probe_only else file_size, idle_timeout_sec=30)
        match = await run_in_threadpool(
            work_files.assistant_copy, current_user, file, None if probe_only else content,
            days=retention_days, meta=_request_meta(request),
        )
    except work_files.CopyBusy:
        raise HTTPException(409, "Сохранение уже выполняется.") from None
    except PermissionError:
        raise HTTPException(403, "Нет доступа к файлу.") from None
    except ValueError:
        raise HTTPException(422, "Проверьте имя, размер и контрольную сумму файла.") from None
    except TimeoutError:
        raise HTTPException(408, "Истекло время загрузки.") from None
    except HTTPException:
        raise
    except Exception as exc:
        raise _service_error_to_secure_http(exc) from exc
    if match is None:
        return Response(status_code=204, headers=_DOWNLOAD_SECURITY_HEADERS)
    return JSONResponse({**match, "original_file_name": file.name, "original_size_bytes": file.size,
                         "sha256": file.sha256}, headers=_DOWNLOAD_SECURITY_HEADERS)


@router.post("", response_model=MyFileResponse, status_code=status.HTTP_201_CREATED)
@router.post("/", response_model=MyFileResponse, status_code=status.HTTP_201_CREATED)
async def upload_my_file(
    request: Request,
    file_name: str = Query(..., min_length=1, max_length=512),
    file_size: int = Query(..., gt=0, le=MAX_FILE_SIZE_BYTES),
    retention_days: int = Query(...),
    folder_id: str | None = Query(default=None, max_length=64),
    library_id: str | None = Query(default=None, max_length=64),
    current_user: User = Depends(require_permission(PERM_MY_FILES_WRITE)),
) -> dict:
    _enforce_trusted_browser_origin(request)
    await run_in_threadpool(enforce_upload_limits, request, user_id=int(current_user.id))
    spool_path = await run_in_threadpool(my_files_service.new_spool_path, file_name)
    reserved_file_id = ""
    try:
        reserved = await run_in_threadpool(
            my_files_service.reserve_upload,
            actor=current_user,
            original_file_name=file_name,
            mime_type=request.headers.get("content-type"),
            spool_path=spool_path,
            expected_size_bytes=file_size,
            retention_days=retention_days,
            folder_id=folder_id,
            library_id=library_id,
            meta=_request_meta(request),
        )
        reserved_file_id = str(reserved["id"])
        size = await _stream_request_to_spool(request, spool_path, expected_size=file_size)
        return await run_in_threadpool(
            my_files_service.complete_upload,
            file_id=reserved_file_id,
            user_id=int(current_user.id),
            actual_size_bytes=size,
            actor=current_user,
            meta=_request_meta(request),
        )
    except BaseException as exc:
        try:
            spool_path.unlink(missing_ok=True)
        except OSError:
            pass
        if reserved_file_id:
            try:
                await run_in_threadpool(
                    my_files_service.abort_upload,
                    file_id=reserved_file_id,
                    user_id=int(current_user.id),
                    error_text="Upload interrupted",
                    actor=current_user,
                    meta=_request_meta(request),
                )
            except Exception:
                pass
        if not isinstance(exc, Exception):
            raise
        raise _service_error_to_http(exc) from exc


@router.post(
    "/upload-sessions",
    response_model=MyFileUploadSessionResponse,
    status_code=status.HTTP_201_CREATED,
)
async def create_my_file_upload_session(
    payload: MyFileUploadSessionCreateRequest,
    request: Request,
    current_user: User = Depends(require_permission(PERM_MY_FILES_WRITE)),
) -> dict:
    _enforce_trusted_browser_origin(request)
    await run_in_threadpool(enforce_upload_limits, request, user_id=int(current_user.id))
    spool_path = await run_in_threadpool(my_files_service.new_spool_path, payload.file_name)
    try:
        reserved = await run_in_threadpool(
            my_files_service.reserve_upload,
            actor=current_user,
            original_file_name=payload.file_name,
            mime_type=payload.mime_type,
            spool_path=spool_path,
            expected_size_bytes=payload.file_size,
            retention_days=payload.retention_days,
            folder_id=payload.folder_id,
            library_id=payload.library_id,
            meta=_request_meta(request),
            reuse_existing=not payload.exclusive,
            exclusive=payload.exclusive,
        )
        return await run_in_threadpool(
            my_files_service.get_upload_session,
            file_id=str(reserved["id"]),
            user_id=int(current_user.id),
        )
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.get("/upload-sessions/{file_id}", response_model=MyFileUploadSessionResponse)
async def get_my_file_upload_session(
    file_id: str,
    current_user: User = Depends(require_permission(PERM_MY_FILES_WRITE)),
) -> dict:
    try:
        return await run_in_threadpool(
            my_files_service.get_upload_session,
            file_id=file_id,
            user_id=int(current_user.id),
        )
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.put("/upload-sessions/{file_id}/chunks", response_model=MyFileUploadSessionResponse)
async def upload_my_file_chunk(
    file_id: str,
    request: Request,
    offset: int = Query(..., ge=0),
    current_user: User = Depends(require_permission(PERM_MY_FILES_WRITE)),
) -> dict:
    _enforce_trusted_browser_origin(request)
    try:
        payload = await _read_upload_chunk(request)
        return await run_in_threadpool(
            my_files_service.append_upload_chunk,
            file_id=file_id,
            user_id=int(current_user.id),
            offset=offset,
            payload=payload,
        )
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.post("/upload-sessions/{file_id}/complete", response_model=MyFileResponse)
async def complete_my_file_upload_session(
    file_id: str,
    request: Request,
    current_user: User = Depends(require_permission(PERM_MY_FILES_WRITE)),
) -> dict:
    _enforce_trusted_browser_origin(request)
    try:
        session = await run_in_threadpool(
            my_files_service.get_upload_session,
            file_id=file_id,
            user_id=int(current_user.id),
        )
        return await run_in_threadpool(
            my_files_service.complete_upload,
            file_id=file_id,
            user_id=int(current_user.id),
            actual_size_bytes=int(session["uploaded_bytes"]),
            actor=current_user,
            meta=_request_meta(request),
        )
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.delete("/upload-sessions/{file_id}", status_code=status.HTTP_204_NO_CONTENT)
async def cancel_my_file_upload_session(
    file_id: str,
    request: Request,
    current_user: User = Depends(require_permission(PERM_MY_FILES_WRITE)),
    reason: str | None = Query(default=None, max_length=2000),
) -> Response:
    _enforce_trusted_browser_origin(request)
    error_text = str(reason or "").strip() or "Upload cancelled"
    try:
        await run_in_threadpool(
            my_files_service.abort_upload,
            file_id=file_id,
            user_id=int(current_user.id),
            error_text=error_text,
            actor=current_user,
            meta=_request_meta(request),
        )
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.get("/public/{token}", response_model=PublicMyFileResponse)
async def get_public_my_file(
    token: str,
    request: Request,
    response: Response,
) -> dict:
    enforce_public_meta_limits(request, token)
    _set_public_response_headers(response)
    try:
        return await run_in_threadpool(my_files_service.get_public_file, token=token)
    except MyFilesNotFoundError as exc:
        enforce_public_miss_limit(request)
        raise _service_error_to_secure_http(exc) from exc
    except Exception as exc:
        raise _service_error_to_secure_http(exc) from exc


@router.get("/download-grant/{token}")
async def download_my_file_by_grant(token: str, request: Request):
    enforce_download_grant_consume_limits(request, token)
    try:
        payload = await run_in_threadpool(
            my_files_service.consume_download_grant,
            token=token,
            meta=_request_meta(request),
        )
        return _download_response(payload, request=request)
    except MyFilesNotFoundError as exc:
        enforce_download_grant_miss_limit(request)
        raise _service_error_to_secure_http(exc) from exc
    except Exception as exc:
        raise _service_error_to_secure_http(exc) from exc


@router.get("/public/{token}/preview", response_model=PublicMyFilePreviewResponse)
async def get_public_my_file_preview(
    token: str,
    request: Request,
    response: Response,
) -> dict:
    enforce_public_preview_limits(request, token)
    _set_public_response_headers(response)
    try:
        return await run_in_threadpool(my_files_service.get_public_preview_meta, token=token)
    except MyFilesNotFoundError as exc:
        enforce_public_miss_limit(request)
        raise _service_error_to_secure_http(exc) from exc
    except Exception as exc:
        raise _service_error_to_secure_http(exc) from exc


@router.get("/public/{token}/preview/content")
async def download_public_my_file_preview_content(
    token: str,
    request: Request,
    variant: str = Query(default="", max_length=16),
):
    enforce_public_preview_content_limits(request, token)
    try:
        content, media_type, filename = await run_in_threadpool(
            my_files_service.get_public_preview_content,
            token=token,
            variant=variant,
        )
        headers = dict(_DOWNLOAD_SECURITY_HEADERS)
        headers["Content-Disposition"] = _content_disposition(filename, inline=True)
        headers["Cache-Control"] = "private, max-age=300"
        return Response(content=content, media_type=media_type, headers=headers)
    except MyFilesNotFoundError as exc:
        enforce_public_miss_limit(request)
        raise _service_error_to_secure_http(exc) from exc
    except Exception as exc:
        raise _service_error_to_secure_http(exc) from exc


@router.get("/public/{token}/download")
async def download_public_my_file(
    token: str,
    request: Request,
):
    enforce_public_download_limits(request, token)
    try:
        payload = await run_in_threadpool(
            my_files_service.get_public_download,
            token=token,
            meta=_request_meta(request),
        )
        return _download_response(payload, request=request)
    except MyFilesNotFoundError as exc:
        enforce_public_miss_limit(request)
        raise _service_error_to_secure_http(exc) from exc
    except Exception as exc:
        raise _service_error_to_secure_http(exc) from exc


@router.get("/{file_id}/preview", response_model=PublicMyFilePreviewResponse)
async def get_my_file_preview(
    file_id: str,
    current_user: User = Depends(require_permission(PERM_MY_FILES_READ)),
) -> dict:
    try:
        return await run_in_threadpool(
            my_files_service.get_file_preview_meta,
            file_id=file_id,
            user_id=int(current_user.id),
        )
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.get("/{file_id}/preview/content")
async def download_my_file_preview_content(
    file_id: str,
    current_user: User = Depends(require_permission(PERM_MY_FILES_READ)),
    variant: str = Query(default="", max_length=16),
):
    try:
        content, media_type, filename = await run_in_threadpool(
            my_files_service.get_file_preview_content,
            file_id=file_id,
            user_id=int(current_user.id),
            variant=variant,
        )
        headers = dict(_DOWNLOAD_SECURITY_HEADERS)
        headers["Content-Disposition"] = _content_disposition(filename, inline=True)
        headers["Cache-Control"] = "private, max-age=300"
        return Response(content=content, media_type=media_type, headers=headers)
    except Exception as exc:
        raise _service_error_to_secure_http(exc) from exc


@router.get("/{file_id}/preview/source")
async def download_my_file_preview_source(
    file_id: str,
    current_user: User = Depends(require_permission(PERM_MY_FILES_READ)),
):
    try:
        content, media_type, filename = await run_in_threadpool(
            my_files_service.get_file_preview_source,
            file_id=file_id,
            user_id=int(current_user.id),
        )
        headers = dict(_DOWNLOAD_SECURITY_HEADERS)
        headers["Content-Disposition"] = _content_disposition(filename, inline=True)
        headers["Cache-Control"] = "private, max-age=300"
        return Response(content=content, media_type=media_type, headers=headers)
    except Exception as exc:
        raise _service_error_to_secure_http(exc) from exc


@router.get("/{file_id}/download")
async def download_my_file(
    file_id: str,
    current_user: User = Depends(require_permission(PERM_MY_FILES_READ)),
):
    # Legacy blob/XHR path disabled: force clients to use one-time download-grant after deploy.
    raise HTTPException(
        status_code=410,
        detail="Обновите страницу (Ctrl+F5) и скачайте файл снова.",
    )


@router.post("/{file_id}/download-grant", response_model=MyFileDownloadGrantResponse)
async def create_my_file_download_grant(
    file_id: str,
    request: Request,
    current_user: User = Depends(require_permission(PERM_MY_FILES_READ)),
) -> dict:
    _enforce_trusted_browser_origin(request)
    await run_in_threadpool(enforce_download_grant_mint_limits, request, user_id=int(current_user.id))
    try:
        payload = await run_in_threadpool(
            my_files_service.create_download_grant,
            file_id=file_id,
            user_id=int(current_user.id),
            actor=current_user,
            meta=_request_meta(request),
        )
        return {
            "download_path": payload["download_path"],
            "expires_at": payload.get("expires_at"),
            "expires_in_seconds": int(payload.get("expires_in_seconds") or 0),
        }
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.post("/{file_id}/share", response_model=MyFileShareResponse)
async def create_my_file_share(
    file_id: str,
    request: Request,
    rotate: bool = Query(False, description="Issue a new public link and invalidate the previous one"),
    current_user: User = Depends(require_permission(PERM_MY_FILES_SHARE)),
) -> dict:
    _enforce_trusted_browser_origin(request)
    try:
        return await run_in_threadpool(
            my_files_service.create_share,
            file_id=file_id,
            user_id=int(current_user.id),
            rotate=rotate,
            actor=current_user,
            meta=_request_meta(request),
        )
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.delete("/{file_id}/share", status_code=status.HTTP_204_NO_CONTENT)
async def revoke_my_file_share(
    file_id: str,
    request: Request,
    current_user: User = Depends(require_permission(PERM_MY_FILES_SHARE)),
) -> Response:
    _enforce_trusted_browser_origin(request)
    try:
        await run_in_threadpool(
            my_files_service.revoke_share,
            file_id=file_id,
            user_id=int(current_user.id),
            actor=current_user,
            meta=_request_meta(request),
        )
    except Exception as exc:
        raise _service_error_to_http(exc) from exc
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.patch("/{file_id}", response_model=MyFileResponse)
async def update_my_file(
    file_id: str,
    payload: MyFileUpdateRequest,
    request: Request,
    current_user: User = Depends(require_permission(PERM_MY_FILES_WRITE)),
) -> dict:
    _enforce_trusted_browser_origin(request)
    try:
        fields_set = payload.model_fields_set
        return await run_in_threadpool(
            my_files_service.update_file,
            actor=current_user,
            file_id=file_id,
            name=payload.name if "name" in fields_set else _UNSET,
            folder_id=payload.folder_id if "folder_id" in fields_set else _UNSET,
            is_favorite=payload.is_favorite if "is_favorite" in fields_set else _UNSET,
            meta=_request_meta(request),
        )
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.post("/retention", response_model=MyFileRetentionUpdateResponse)
async def update_my_files_retention(
    payload: MyFileRetentionUpdateRequest,
    request: Request,
    current_user: User = Depends(require_permission(PERM_MY_FILES_WRITE)),
) -> dict:
    """Bulk retention change for existing files (single-file case is a one-item list)."""
    _enforce_trusted_browser_origin(request)
    try:
        return await run_in_threadpool(
            my_files_service.extend_files_retention,
            actor=current_user,
            file_ids=payload.file_ids,
            retention_days=payload.retention_days,
            meta=_request_meta(request),
        )
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.post("/{file_id}/move-to-library", response_model=MyFileResponse)
async def move_my_file_to_library(
    file_id: str,
    payload: MyFileLibraryMoveRequest,
    request: Request,
    current_user: User = Depends(require_permission(PERM_MY_FILES_WRITE)),
) -> dict:
    _enforce_trusted_browser_origin(request)
    try:
        return await run_in_threadpool(
            my_files_service.move_file_to_library, actor=current_user, file_id=file_id,
            library_id=payload.library_id, folder_id=payload.folder_id, meta=_request_meta(request),
        )
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.post("/{file_id}/copy", response_model=MyFileResponse, status_code=status.HTTP_201_CREATED)
async def copy_my_file(
    file_id: str,
    payload: MyFileCopyRequest,
    request: Request,
    current_user: User = Depends(require_permission(PERM_MY_FILES_WRITE)),
) -> dict:
    _enforce_trusted_browser_origin(request)
    await run_in_threadpool(enforce_upload_limits, request, user_id=int(current_user.id))
    try:
        return await run_in_threadpool(
            my_files_copy_service.copy_file,
            actor=current_user,
            file_id=file_id,
            folder_id=payload.folder_id,
            library_id=payload.library_id,
            meta=_request_meta(request),
        )
    except Exception as exc:
        raise _service_error_to_http(exc) from exc


@router.delete("/{file_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_my_file(
    file_id: str,
    request: Request,
    current_user: User = Depends(require_permission(PERM_MY_FILES_WRITE)),
) -> Response:
    _enforce_trusted_browser_origin(request)
    try:
        await run_in_threadpool(
            my_files_service.delete_file,
            file_id=file_id,
            user_id=int(current_user.id),
            actor=current_user,
            meta=_request_meta(request),
        )
    except Exception as exc:
        raise _service_error_to_http(exc) from exc
    return Response(status_code=status.HTTP_204_NO_CONTENT)
