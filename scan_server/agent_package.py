"""Resolve MSI package metadata for agent self_update tasks."""

from __future__ import annotations

import functools
import hashlib
import os
import re
import shutil
import subprocess
import sys
from contextlib import ExitStack
from dataclasses import dataclass
from pathlib import Path
from typing import Optional
from urllib.parse import unquote, urlsplit

from .auto_release import DIGEST as AUTO_DIGEST, FILENAME as AUTO_FILENAME

if sys.platform == "win32":
    import ctypes
    import msvcrt
    from ctypes import wintypes

    class _FileBasicInfo(ctypes.Structure):
        _fields_ = [(name, ctypes.c_longlong) for name in ("creation", "access", "write", "change")] + [
            ("attributes", wintypes.DWORD)
        ]

    _get_info = ctypes.WinDLL("kernel32", winmode=0x800).GetFileInformationByHandleEx
    _get_info.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    _get_info.restype = wintypes.BOOL


_MAINTENANCE_ONLY_ERROR = "Maintenance-only MSI cannot be used for self_update"
PILOT_SHA256 = "939531487c78ea46aabb675954d4a0b4a8f0585abd0a0100a1801c4ebba12590"
PILOT_FILENAME = "HUB-IT-Agent-Pilot-1.4.37-win64.msi"
_PREVIOUS_PILOT_SHA256S = frozenset({
    "d010269f144acad4a99211a73b49fddee3faadb75cbb42f9080c6b85ae93df52",
    "cce0d4f57ecaf95eb69da6391476d05bead330240abaf9ccfdf11c95854dbc80",
    "562142df6a4c8378d1cfdc5d71ad8efa782e602948653b25b0f68a253477bd13",
    "08fe89ed3f9cb44de2f6815c50cf063cc98f38677ef81729684dd5d038aa0882",
    "018fb81458f44d404536bf8020eb62b351de8e9f86e6c2835f4a09c223f0f60d",
    "7e9deb6f2accd99d140a069a2637fc46211adce7c39533c456aedb659f0e8355",
})
_PREVIOUS_PILOT_FILENAMES = frozenset({
    "hub-it-agent-pilot-1.4.36-win64.msi",
    "hub-it-agent-pilot-1.4.35-win64.msi",
    "hub-it-agent-pilot-1.4.34-win64.msi",
    "hub-it-agent-pilot-1.4.33-win64.msi",
    "hub-it-agent-pilot-1.4.31-win64.msi",
    "hub-it-agent-pilot-1.4.32-win64.msi",
})


@dataclass(frozen=True)
class AgentPackageInfo:
    msi_url: str
    msi_sha256: str
    expected_version: str
    filename: str
    local_path: Optional[Path] = None


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def _read_msi_product_version(path: Path) -> str:
    """Read ProductVersion from an MSI database without executing it."""
    resolved = path.resolve()
    if sys.platform.startswith("win"):
        handle_type = wintypes.UINT
        try:
            msi = ctypes.WinDLL("msi", winmode=0x800)
        except (OSError, AttributeError) as exc:
            raise ValueError("Unable to load the Windows MSI read-only database API") from exc

        msi.MsiOpenDatabaseW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR, ctypes.POINTER(handle_type)]
        msi.MsiOpenDatabaseW.restype = wintypes.UINT
        msi.MsiDatabaseOpenViewW.argtypes = [handle_type, wintypes.LPCWSTR, ctypes.POINTER(handle_type)]
        msi.MsiDatabaseOpenViewW.restype = wintypes.UINT
        msi.MsiViewExecute.argtypes = [handle_type, handle_type]
        msi.MsiViewExecute.restype = wintypes.UINT
        msi.MsiViewFetch.argtypes = [handle_type, ctypes.POINTER(handle_type)]
        msi.MsiViewFetch.restype = wintypes.UINT
        msi.MsiRecordGetStringW.argtypes = [handle_type, wintypes.UINT, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
        msi.MsiRecordGetStringW.restype = wintypes.UINT
        msi.MsiCloseHandle.argtypes = [handle_type]
        msi.MsiCloseHandle.restype = wintypes.UINT

        def close_handle(handle: wintypes.UINT) -> None:
            if handle.value:
                msi.MsiCloseHandle(handle)

        with ExitStack() as stack:
            database = handle_type(0)
            status = msi.MsiOpenDatabaseW(str(resolved), None, ctypes.byref(database))
            if status != 0 or not database.value:
                raise ValueError(f"Invalid or unreadable MSI database (MsiOpenDatabaseW error {status})")
            stack.callback(close_handle, database)

            view = handle_type(0)
            query = (
                "SELECT `Value` FROM `Property` WHERE `Property`='ProductVersion' "
                "OR `Property`='HUB_MAINTENANCE_ONLY'"
            )
            status = msi.MsiDatabaseOpenViewW(database, query, ctypes.byref(view))
            if status != 0 or not view.value:
                raise ValueError(f"MSI ProductVersion query could not be opened (error {status})")
            stack.callback(close_handle, view)

            status = msi.MsiViewExecute(view, handle_type(0))
            if status != 0:
                raise ValueError(f"MSI ProductVersion query could not execute (error {status})")

            row = handle_type(0)
            status = msi.MsiViewFetch(view, ctypes.byref(row))
            if status != 0 or not row.value:
                raise ValueError("MSI ProductVersion property is missing")
            stack.callback(close_handle, row)

            buffer = ctypes.create_unicode_buffer(64)
            length = wintypes.DWORD(64)
            status = msi.MsiRecordGetStringW(row, 1, buffer, ctypes.byref(length))
            if status != 0:
                raise ValueError(f"MSI ProductVersion value is missing or too long (error {status})")
            value = buffer.value.strip()
            if not value:
                raise ValueError("MSI ProductVersion property is empty")

            # Property is the primary key, so two rows mean the marker is present in either order.
            second_row = handle_type(0)
            status = msi.MsiViewFetch(view, ctypes.byref(second_row))
            if status == 0:
                stack.callback(close_handle, second_row)
                raise ValueError(_MAINTENANCE_ONLY_ERROR)
            if status != 259:  # ERROR_NO_MORE_ITEMS
                raise ValueError(f"MSI maintenance property check failed (error {status})")
            return value

    msiinfo = shutil.which("msiinfo")
    if not msiinfo:
        raise ValueError("Reading MSI ProductVersion off Windows requires msitools (msiinfo)")
    try:
        result = subprocess.run(
            [msiinfo, "export", str(resolved), "Property"],
            check=True,
            capture_output=True,
            timeout=15,
            encoding="utf-8",
            errors="replace",
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise ValueError(f"Unable to read MSI ProductVersion with msitools: {type(exc).__name__}") from exc

    rows = []
    for line in result.stdout.splitlines():
        columns = line.split("\t")
        if columns[0] == "HUB_MAINTENANCE_ONLY":
            raise ValueError(_MAINTENANCE_ONLY_ERROR)
        if len(columns) >= 2 and columns[0] == "ProductVersion":
            rows.append(columns[1].strip())
    if len(rows) != 1 or not rows[0]:
        raise ValueError("MSI ProductVersion property is missing or not unique")
    return rows[0]


def _version(text: str) -> str:
    if not re.fullmatch(r"(?:0|[1-9][0-9]{0,2})\.(?:0|[1-9][0-9]{0,2})\.(?:0|[1-9][0-9]{0,4})", text) or any(
        number > high for number, high in zip(map(int, text.split(".")), (255, 255, 65535))
    ):
        raise ValueError("Invalid MSI ProductVersion / SCAN_AGENT_PACKAGE_VERSION (expected major.minor.build)")
    return text


def _stamp(path: Path) -> Optional[tuple[int, ...]]:
    if sys.platform == "win32":
        with path.open("rb") as src:
            stat = os.fstat(src.fileno())
            basic = _FileBasicInfo()
            if not _get_info(
                msvcrt.get_osfhandle(src.fileno()),
                0,
                ctypes.byref(basic),
                ctypes.sizeof(basic),
            ) or not basic.change:
                return None
            change = basic.change
    else:
        stat = path.stat()
        change = stat.st_ctime_ns
    return (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, change)


def _local_identity(path: Path, stamp: tuple[int, ...]) -> tuple[str, str]:
    version = _version(_read_msi_product_version(path))
    sha = _sha256_file(path)
    if _stamp(path) != stamp:
        raise ValueError("MSI changed while reading its release metadata; retry")
    return version, sha


_cached_local_identity = functools.lru_cache(maxsize=8)(_local_identity)


def _uncached_local_identity(path: Path) -> tuple[str, str]:
    first_sha = _sha256_file(path)
    version = _version(_read_msi_product_version(path))
    second_sha = _sha256_file(path)
    if first_sha != second_sha:
        raise ValueError("MSI changed while reading its release metadata; retry")
    return version, second_sha


def resolve_agent_package(
    *,
    package_path: str = "",
    package_url: str = "",
    package_sha256: str = "",
    package_version: str = "",
    pilot: bool = False,
    automatic: bool = False,
) -> AgentPackageInfo:
    """
    Build server-controlled self_update payload fields.

    A local MSI is authoritative for both SHA-256 and ProductVersion. URL-only
    mode never dereferences the URL and requires explicit trusted SHA-256 and
    version pins. Opaque external URLs cannot be checked for the MSI marker;
    only recognizable maintenance filenames can be rejected without the file.
    """
    path_text = str(package_path or "").strip()
    url_text = str(package_url or "").strip()
    sha_text = str(package_sha256 or "").strip().lower()
    version_text = str(package_version or "").strip()
    auto_name = AUTO_FILENAME.casefold()
    if automatic:
        if (pilot or not path_text or url_text or sha_text != AUTO_DIGEST
                or version_text != "1.4.37" or Path(path_text).name != AUTO_FILENAME):
            raise ValueError("Invalid automatic release")
    elif (sha_text == AUTO_DIGEST or Path(path_text).name.casefold() == auto_name
          or (url_text and Path(unquote(urlsplit(url_text).path).replace(chr(92), "/")).name.casefold() == auto_name)):
        raise ValueError("Automatic package requires dedicated delivery")
    if pilot and (not path_text or url_text or sha_text != PILOT_SHA256 or version_text != "1.4.37"):
        raise ValueError("Invalid pilot release")
    if not pilot and (
        sha_text in {PILOT_SHA256, *_PREVIOUS_PILOT_SHA256S}
        or (url_text and Path(unquote(urlsplit(url_text).path).replace(chr(92), "/")).name.casefold()
            in {PILOT_FILENAME.casefold(), *_PREVIOUS_PILOT_FILENAMES})
    ):
        raise ValueError("Pilot package requires dedicated delivery")
    if sha_text and not re.fullmatch(r"[0-9a-f]{64}", sha_text):
        raise ValueError("SCAN_AGENT_PACKAGE_SHA256 must be exactly 64 lowercase hexadecimal characters")
    if version_text:
        version_text = _version(version_text)
    if url_text and re.fullmatch(
        r"HUB-IT-Agent-(?:Migration|Upgrade)-[0-9]+\.[0-9]+\.[0-9]+-win64\.msi",
        Path(unquote(urlsplit(url_text).path).replace(chr(92), "/")).name,
        re.IGNORECASE,
    ):
        raise ValueError(_MAINTENANCE_ONLY_ERROR)

    local_path: Optional[Path] = None
    if path_text:
        try:
            candidate = Path(path_text)
            if not candidate.is_file():
                raise FileNotFoundError("Agent package file not found or is not a regular file")
            local_path = candidate.resolve()
            stamp = _stamp(local_path)
            if stamp is None:
                actual_version, actual_sha = _uncached_local_identity(local_path)
            else:
                actual_version, actual_sha = _cached_local_identity(local_path, stamp)
        except FileNotFoundError as exc:
            raise FileNotFoundError("Agent package file not found or is not a regular file") from exc
        except OSError as exc:
            raise ValueError("Unable to read configured local MSI") from exc

        if not automatic and (actual_sha == AUTO_DIGEST or local_path.name.casefold() == auto_name):
            raise ValueError("Automatic package requires dedicated delivery")
        if not pilot and (actual_sha in {PILOT_SHA256, *_PREVIOUS_PILOT_SHA256S}
                          or local_path.name.casefold() in {PILOT_FILENAME.casefold(), *_PREVIOUS_PILOT_FILENAMES}):
            raise ValueError("Pilot package requires dedicated delivery")
        if pilot and local_path.name != PILOT_FILENAME:
            raise ValueError("Invalid pilot release")
        if sha_text and sha_text != actual_sha:
            raise ValueError("SCAN_AGENT_PACKAGE_SHA256 does not match the configured local MSI")
        if version_text and version_text != actual_version:
            raise ValueError("SCAN_AGENT_PACKAGE_VERSION does not match the configured local MSI ProductVersion")
        return AgentPackageInfo(
            msi_url=url_text or "agent-package",
            msi_sha256=actual_sha,
            expected_version=actual_version,
            filename=local_path.name,
            local_path=local_path,
        )

    if url_text:
        if not sha_text:
            raise ValueError("SCAN_AGENT_PACKAGE_SHA256 is required when using SCAN_AGENT_PACKAGE_URL without a local file")
        if not version_text:
            raise ValueError("SCAN_AGENT_PACKAGE_VERSION is required when using SCAN_AGENT_PACKAGE_URL without a local file")
        filename = Path(url_text.replace("\\", "/").rstrip("/")).name or f"IT-Invent-Agent-{version_text}-win64.msi"
        return AgentPackageInfo(
            msi_url=url_text,
            msi_sha256=sha_text,
            expected_version=version_text,
            filename=filename,
            local_path=None,
        )

    raise FileNotFoundError(
        "Agent package is not configured. Set SCAN_AGENT_PACKAGE_PATH to an MSI file "
        "(recommended) or SCAN_AGENT_PACKAGE_URL with SCAN_AGENT_PACKAGE_SHA256 and SCAN_AGENT_PACKAGE_VERSION."
    )


def package_payload(info: AgentPackageInfo) -> dict:
    return {
        "msi_url": info.msi_url,
        "msi_sha256": info.msi_sha256,
        "expected_version": info.expected_version,
        "filename": info.filename,
    }
