from __future__ import annotations

import os
import secrets
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, Tuple

try:
    from dotenv import load_dotenv
except Exception:  # pragma: no cover - optional dependency for standalone scan_server envs
    load_dotenv = None


PROJECT_ROOT = Path(__file__).resolve().parent.parent
ROOT_ENV_PATH = PROJECT_ROOT / ".env"
SCAN_JOB_MAX_WORKERS_LIMIT = 12
SCAN_OCR_MAX_PROCESSES_DEFAULT = 12
SCAN_OCR_MAX_PROCESSES_LIMIT = 12
if load_dotenv is not None and ROOT_ENV_PATH.exists():
    load_dotenv(str(ROOT_ENV_PATH))


def _to_int(value: str, default: int) -> int:
    try:
        return int(str(value).strip())
    except Exception:
        return default


def _to_float(value: str, default: float) -> float:
    try:
        return float(str(value).strip())
    except Exception:
        return default


def _to_bool(value: str, default: bool) -> bool:
    text = str(value or "").strip().lower()
    if not text:
        return default
    return text in {"1", "true", "yes", "on"}


def _parse_agent_api_keys(env_name: str) -> Dict[str, str]:
    """Per-agent key bindings: ``ENV="host-a=keyA, host-b=keyB"``.

    A bound key is accepted only for its own agent identity; keys in the shared ring
    (``SCAN_SERVER_API_KEYS``/``SCAN_SERVER_API_KEY``) stay valid for every agent until
    the fleet is migrated and the shared key is removed.
    """
    bound: Dict[str, str] = {}
    raw = str(os.getenv(env_name, "") or "").strip()
    for row in raw.split(","):
        row = row.strip()
        if not row or "=" not in row:
            continue
        agent_id, _, key = row.partition("=")
        agent_id = agent_id.strip()
        key = key.strip()
        if agent_id and key:
            bound[agent_id] = key
    return bound


@dataclass(frozen=True)
class ScanServerConfig:
    host: str
    port: int
    watchdog_enabled: bool
    watchdog_interval_sec: int
    watchdog_timeout_sec: int
    watchdog_failures: int
    watchdog_startup_grace_sec: int
    api_keys: Tuple[str, ...]
    web_auth_me_url: str
    web_auth_timeout_sec: int
    web_auth_cache_ttl_sec: int
    data_dir: Path
    db_path: Path
    database_url: str
    archive_dir: Path
    retention_days: int
    clean_job_retention_days: int
    failed_job_retention_days: int
    incident_retention_days: int
    task_ttl_days: int
    poll_limit: int
    task_ack_timeout_sec: int
    agent_online_timeout_sec: int
    resolve_agent_sql_context: bool
    ingest_max_pending_pdf_jobs: int
    ingest_max_pending_jobs: int
    ingest_max_concurrency: int
    # How long a request may wait for a free ingest slot before it gets 429 + Retry-After.
    # Must stay below the agent HTTP timeout (20 s): otherwise the agent drops the connection first
    # (ClientDisconnect), counts a failure and the event slides towards the outbox dead-letter.
    ingest_admission_wait_sec: float
    transient_max_gb: float
    ingest_retry_after_sec: int
    ingest_retry_after_max_sec: int
    dashboard_cache_ttl_sec: int
    server_lock_wait_sec: float
    sqlite_busy_timeout_ms: int
    sqlite_busy_retry_attempts: int
    sqlite_busy_retry_base_ms: int
    job_processing_timeout_sec: int
    scan_job_max_attempts: int
    scan_worker_enabled: bool
    worker_interval_sec: int
    scan_job_max_workers: int
    ocr_enabled: bool
    ocr_cache_enabled: bool
    ocr_cache_retention_days: int
    ocr_tesseract_cmd: str
    ocr_lang: str
    ocr_max_processes: int
    ocr_timeout_sec: int
    ocr_dpi: int
    ocr_only_if_no_text: bool
    ocr_tiny_image_min_pixels: int
    ocr_tiny_image_dry_run: bool
    pdf_max_bytes: int
    llm_review_enabled: bool
    llm_review_model_path: str
    llm_review_gpu_layers: int
    llm_review_ctx_size: int
    llm_review_max_tokens: int
    llm_review_interval_sec: int
    llm_review_max_attempts: int
    llm_review_no_think: bool
    # ``llama_cpp`` (GGUF chat) or ``systemone`` (Ollama typed-decision API).
    llm_review_backend: str
    llm_review_systemone_url: str
    llm_review_systemone_model: str
    llm_review_systemone_fallback_model: str
    llm_review_systemone_timeout_sec: int
    # Below this primary confidence the fallback model gets a second vote.
    llm_review_second_opinion_confidence: float
    # A 'processing' row older than this is reclaimed — covers worker death
    # between claim and verdict (no lease existed before, orphans stuck forever).
    llm_review_processing_lease_sec: int
    # Max chars of extracted/OCR text stored into the review input and sent to
    # the primary model (was a fixed 1600 head-of-document excerpt).
    llm_review_text_max_chars: int
    # Auto-dismiss: a high-confidence false_positive verdict marks the incident
    # ack'ed (ack_by='llm-auto-fp') instead of waiting for a human. Only
    # low/medium severity incidents qualify — 'high' always stays for a human.
    llm_review_auto_dismiss_fp: bool
    llm_review_auto_dismiss_confidence: float
    # Narrower window for the second-opinion model: d3 runs with a 4k ctx.
    llm_review_fallback_text_chars: int
    worker_memory_limit_mb: int
    agent_package_path: str
    agent_package_url: str
    agent_package_sha256: str
    # JSON registry of software that install_package tasks may roll out (see install_packages.py).
    install_manifest_path: str
    # Per-agent key bindings (``agent_id`` -> key); see ``_parse_agent_api_keys``.
    agent_api_keys: Dict[str, str] = field(default_factory=dict)
    agent_package_version: str = ""

    @classmethod
    def from_env(cls) -> "ScanServerConfig":
        root = PROJECT_ROOT
        data_dir = Path(
            os.getenv("SCAN_SERVER_DATA_DIR", str(root / "data" / "scan_server"))
        )
        db_path = Path(
            os.getenv("SCAN_SERVER_DB_PATH", str(data_dir / "scan_server.db"))
        )
        archive_dir = Path(
            os.getenv("SCAN_SERVER_ARCHIVE_DIR", str(data_dir / "archive"))
        )
        keys: list[str] = []
        ring_raw = str(os.getenv("SCAN_SERVER_API_KEYS", "") or "").strip()
        if ring_raw:
            for row in ring_raw.split(","):
                key = str(row or "").strip()
                if key and key not in keys:
                    keys.append(key)
        legacy_key = str(os.getenv("SCAN_SERVER_API_KEY", "") or "").strip()
        if legacy_key and legacy_key not in keys:
            keys.append(legacy_key)
        agent_api_keys = _parse_agent_api_keys("SCAN_AGENT_API_KEYS")
        if not keys and not agent_api_keys:
            app_env = str(os.getenv("APP_ENV", "production") or "production").strip().lower()
            if app_env in {"production", "prod"}:
                raise RuntimeError(
                    "SCAN_SERVER_API_KEYS (or SCAN_AGENT_API_KEYS) must be configured in production"
                )
            # A process-local key keeps development/test startup possible without
            # shipping a credential that would be shared by every installation.
            keys.append(secrets.token_urlsafe(48))

        return cls(
            host=str(os.getenv("SCAN_SERVER_HOST", "127.0.0.1")).strip() or "127.0.0.1",
            port=max(1, _to_int(os.getenv("SCAN_SERVER_PORT", "8011"), 8011)),
            watchdog_enabled=_to_bool(os.getenv("SCAN_SERVER_WATCHDOG_ENABLED", "1"), True),
            watchdog_interval_sec=max(
                5, min(300, _to_int(os.getenv("SCAN_SERVER_WATCHDOG_INTERVAL_SEC", "30"), 30))
            ),
            watchdog_timeout_sec=max(
                1, min(30, _to_int(os.getenv("SCAN_SERVER_WATCHDOG_TIMEOUT_SEC", "10"), 10))
            ),
            watchdog_failures=max(
                1, min(10, _to_int(os.getenv("SCAN_SERVER_WATCHDOG_FAILURES", "5"), 5))
            ),
            watchdog_startup_grace_sec=max(
                0,
                min(600, _to_int(os.getenv("SCAN_SERVER_WATCHDOG_STARTUP_GRACE_SEC", "20"), 20)),
            ),
            api_keys=tuple(keys),
            web_auth_me_url=str(
                os.getenv("SCAN_WEB_AUTH_ME_URL", "http://127.0.0.1:8001/api/v1/auth/me")
            ).strip() or "http://127.0.0.1:8001/api/v1/auth/me",
            web_auth_timeout_sec=max(
                1,
                min(30, _to_int(os.getenv("SCAN_WEB_AUTH_TIMEOUT_SEC", "5"), 5)),
            ),
            web_auth_cache_ttl_sec=max(
                0,
                min(30, _to_int(os.getenv("SCAN_WEB_AUTH_CACHE_TTL_SEC", "5"), 5)),
            ),
            data_dir=data_dir,
            db_path=db_path,
            database_url=str(os.getenv("SCAN_DATABASE_URL", "") or "").strip(),
            archive_dir=archive_dir,
            retention_days=max(7, _to_int(os.getenv("SCAN_RETENTION_DAYS", "90"), 90)),
            clean_job_retention_days=max(
                1,
                _to_int(os.getenv("SCAN_CLEAN_JOB_RETENTION_DAYS", "14"), 14),
            ),
            failed_job_retention_days=max(
                1,
                _to_int(os.getenv("SCAN_FAILED_JOB_RETENTION_DAYS", "30"), 30),
            ),
            incident_retention_days=max(
                7,
                _to_int(
                    os.getenv(
                        "SCAN_INCIDENT_RETENTION_DAYS",
                        os.getenv("SCAN_RETENTION_DAYS", "90"),
                    ),
                    90,
                ),
            ),
            task_ttl_days=max(1, _to_int(os.getenv("SCAN_TASK_TTL_DAYS", "7"), 7)),
            poll_limit=max(1, min(50, _to_int(os.getenv("SCAN_POLL_LIMIT", "10"), 10))),
            task_ack_timeout_sec=max(
                30, _to_int(os.getenv("SCAN_TASK_ACK_TIMEOUT_SEC", "300"), 300)
            ),
            agent_online_timeout_sec=max(
                300,
                _to_int(os.getenv("SCAN_SERVER_AGENT_ONLINE_TIMEOUT_SEC", "1800"), 1800),
            ),
            resolve_agent_sql_context=_to_bool(
                os.getenv("SCAN_SERVER_RESOLVE_AGENT_SQL_CONTEXT", "0"),
                False,
            ),
            ingest_max_pending_pdf_jobs=max(
                100,
                _to_int(os.getenv("SCAN_INGEST_MAX_PENDING_PDF_JOBS", "4000"), 4000),
            ),
            ingest_max_pending_jobs=max(
                100,
                _to_int(os.getenv("SCAN_INGEST_MAX_PENDING_JOBS", "4000"), 4000),
            ),
            ingest_max_concurrency=max(
                1,
                min(32, _to_int(os.getenv("SCAN_INGEST_MAX_CONCURRENCY", "4"), 4)),
            ),
            ingest_admission_wait_sec=max(
                1.0,
                min(18.0, _to_float(os.getenv("SCAN_INGEST_ADMISSION_WAIT_SEC", "10"), 10.0)),
            ),
            transient_max_gb=max(
                1.0,
                _to_float(os.getenv("SCAN_TRANSIENT_MAX_GB", "80"), 80.0),
            ),
            ingest_retry_after_sec=max(
                1,
                min(3600, _to_int(os.getenv("SCAN_INGEST_RETRY_AFTER_SEC", "60"), 60)),
            ),
            ingest_retry_after_max_sec=max(
                1,
                min(3600, _to_int(os.getenv("SCAN_INGEST_RETRY_AFTER_MAX_SEC", "600"), 600)),
            ),
            dashboard_cache_ttl_sec=max(
                0,
                min(300, _to_int(os.getenv("SCAN_DASHBOARD_CACHE_TTL_SEC", "60"), 60)),
            ),
            server_lock_wait_sec=max(
                0.0,
                _to_float(os.getenv("SCAN_SERVER_LOCK_WAIT_SEC", "30"), 30.0),
            ),
            # Kept short on purpose: every DB call (read AND write) in this process is
            # also serialized behind a single in-process lock (Database._lock). SQLite's
            # own busy-wait for this many ms happens *while that lock is held*, so a large
            # value here doesn't just delay one write - it head-of-line-blocks every other
            # request (e.g. GET /incidents) behind it for the same duration. Real
            # cross-process contention with the worker clears in well under a second in
            # practice (see the busy-retry warnings, which succeed after ~100-200ms), so a
            # short SQLite-level timeout plus our own outside-the-lock retry/backoff
            # (sqlite_busy_retry_attempts/base_ms below) is both fast and safe.
            sqlite_busy_timeout_ms=max(
                200,
                min(300000, _to_int(os.getenv("SCAN_SQLITE_BUSY_TIMEOUT_MS", "2000"), 2000)),
            ),
            sqlite_busy_retry_attempts=max(
                1,
                min(20, _to_int(os.getenv("SCAN_SQLITE_BUSY_RETRY_ATTEMPTS", "5"), 5)),
            ),
            sqlite_busy_retry_base_ms=max(
                10,
                min(5000, _to_int(os.getenv("SCAN_SQLITE_BUSY_RETRY_BASE_MS", "100"), 100)),
            ),
            job_processing_timeout_sec=max(
                60,
                _to_int(os.getenv("SCAN_JOB_PROCESSING_TIMEOUT_SEC", "1800"), 1800),
            ),
            scan_job_max_attempts=max(
                1,
                min(20, _to_int(os.getenv("SCAN_JOB_MAX_ATTEMPTS", "3"), 3)),
            ),
            scan_worker_enabled=_to_bool(os.getenv("SCAN_WORKER_ENABLED", "1"), True),
            worker_interval_sec=max(
                1, _to_int(os.getenv("SCAN_WORKER_INTERVAL_SEC", "3"), 3)
            ),
            scan_job_max_workers=max(
                1,
                min(
                    SCAN_JOB_MAX_WORKERS_LIMIT,
                    _to_int(os.getenv("SCAN_JOB_MAX_WORKERS", "4"), 4),
                ),
            ),
            ocr_enabled=_to_bool(os.getenv("SCAN_OCR_ENABLED", "1"), True),
            ocr_cache_enabled=_to_bool(os.getenv("SCAN_OCR_CACHE_ENABLED", "1"), True),
            ocr_cache_retention_days=max(
                1, _to_int(os.getenv("SCAN_OCR_CACHE_RETENTION_DAYS", "14"), 14)
            ),
            ocr_tesseract_cmd=str(
                os.getenv("SCAN_OCR_TESSERACT_CMD", r"C:\Program Files\Tesseract-OCR\tesseract.exe")
            ).strip(),
            ocr_lang=str(os.getenv("SCAN_OCR_LANG", "rus")).strip() or "rus",
            ocr_max_processes=max(
                1,
                min(
                    SCAN_OCR_MAX_PROCESSES_LIMIT,
                    _to_int(
                        os.getenv("SCAN_OCR_MAX_PROCESSES", str(SCAN_OCR_MAX_PROCESSES_DEFAULT)),
                        SCAN_OCR_MAX_PROCESSES_DEFAULT,
                    ),
                ),
            ),
            ocr_timeout_sec=max(5, min(300, _to_int(os.getenv("SCAN_OCR_TIMEOUT_SEC", "45"), 45))),
            ocr_dpi=max(100, min(600, _to_int(os.getenv("SCAN_OCR_DPI", "300"), 300))),
            ocr_only_if_no_text=_to_bool(os.getenv("SCAN_OCR_ONLY_IF_NO_TEXT", "1"), True),
            ocr_tiny_image_min_pixels=max(
                0, _to_int(os.getenv("SCAN_OCR_TINY_IMAGE_MIN_PIXELS", "500000"), 500000)
            ),
            ocr_tiny_image_dry_run=_to_bool(os.getenv("SCAN_OCR_TINY_IMAGE_DRY_RUN", "1"), True),
            pdf_max_bytes=max(
                1024 * 1024,
                _to_int(os.getenv("SCAN_PDF_MAX_BYTES", str(50 * 1024 * 1024)), 50 * 1024 * 1024),
            ),
            llm_review_enabled=_to_bool(os.getenv("SCAN_LLM_REVIEW_ENABLED", "0"), False),
            llm_review_model_path=str(
                os.getenv(
                    "SCAN_LLM_MODEL_PATH",
                    str(data_dir / "models" / "qwen2.5-3b-instruct-q4_k_m.gguf"),
                )
                or ""
            ).strip(),
            llm_review_gpu_layers=max(
                0,
                min(200, _to_int(os.getenv("SCAN_LLM_GPU_LAYERS", "0"), 0)),
            ),
            llm_review_ctx_size=max(
                1024,
                min(32768, _to_int(os.getenv("SCAN_LLM_CTX_SIZE", "4096"), 4096)),
            ),
            llm_review_max_tokens=max(
                64,
                min(2048, _to_int(os.getenv("SCAN_LLM_MAX_TOKENS", "320"), 320)),
            ),
            llm_review_interval_sec=max(
                1,
                min(300, _to_int(os.getenv("SCAN_LLM_INTERVAL_SEC", "5"), 5)),
            ),
            llm_review_max_attempts=max(
                1,
                min(10, _to_int(os.getenv("SCAN_LLM_MAX_ATTEMPTS", "3"), 3)),
            ),
            llm_review_no_think=_to_bool(os.getenv("SCAN_LLM_NO_THINK", "1"), True),
            llm_review_backend=str(
                os.getenv("SCAN_LLM_BACKEND", "llama_cpp") or "llama_cpp"
            ).strip().lower(),
            llm_review_systemone_url=str(
                os.getenv("SCAN_LLM_SYSTEMONE_URL", "http://127.0.0.1:11434/v1/systemone")
                or "http://127.0.0.1:11434/v1/systemone"
            ).strip().rstrip("/"),
            llm_review_systemone_model=str(
                os.getenv("SCAN_LLM_SYSTEMONE_MODEL", "nimble:9b") or ""
            ).strip(),
            llm_review_systemone_fallback_model=str(
                os.getenv("SCAN_LLM_SYSTEMONE_FALLBACK_MODEL", "d3:4b") or ""
            ).strip(),
            llm_review_systemone_timeout_sec=max(
                5,
                min(300, _to_int(os.getenv("SCAN_LLM_SYSTEMONE_TIMEOUT_SEC", "60"), 60)),
            ),
            llm_review_second_opinion_confidence=max(
                0.0,
                min(1.0, _to_float(os.getenv("SCAN_LLM_SECOND_OPINION_CONFIDENCE", "0.55"), 0.55)),
            ),
            llm_review_processing_lease_sec=max(
                60,
                _to_int(os.getenv("SCAN_LLM_PROCESSING_LEASE_SEC", "600"), 600),
            ),
            llm_review_text_max_chars=max(
                1600,
                min(64000, _to_int(os.getenv("SCAN_LLM_TEXT_MAX_CHARS", "24000"), 24000)),
            ),
            llm_review_auto_dismiss_fp=_to_bool(os.getenv("SCAN_LLM_AUTO_DISMISS_FP", "1"), True),
            llm_review_auto_dismiss_confidence=max(
                0.0,
                min(1.0, _to_float(os.getenv("SCAN_LLM_AUTO_DISMISS_CONFIDENCE", "0.9"), 0.9)),
            ),
            llm_review_fallback_text_chars=max(
                1600,
                min(32000, _to_int(os.getenv("SCAN_LLM_FALLBACK_TEXT_CHARS", "5000"), 5000)),
            ),
            worker_memory_limit_mb=max(
                0,
                _to_int(os.getenv("SCAN_WORKER_MEMORY_LIMIT_MB", "6144"), 6144),
            ),
            agent_package_path=str(os.getenv("SCAN_AGENT_PACKAGE_PATH", "") or "").strip(),
            agent_package_url=str(os.getenv("SCAN_AGENT_PACKAGE_URL", "") or "").strip(),
            agent_package_sha256=str(os.getenv("SCAN_AGENT_PACKAGE_SHA256", "") or "").strip().lower(),
            agent_package_version=str(os.getenv("SCAN_AGENT_PACKAGE_VERSION", "") or "").strip(),
            install_manifest_path=str(os.getenv("SCAN_INSTALL_MANIFEST_PATH", "") or "").strip(),
            agent_api_keys=agent_api_keys,
        )


config = ScanServerConfig.from_env()
