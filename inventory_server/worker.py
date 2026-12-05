from __future__ import annotations

import logging
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Optional

project_root = Path(__file__).resolve().parent.parent
web_root = project_root / "WEB-itinvent"
if web_root.exists() and str(web_root) not in sys.path:
    sys.path.insert(0, str(web_root))

from backend import inventory_runtime

from .config import InventoryServerConfig
from .database import InventoryQueueStore

logger = logging.getLogger("inventory-server")


class InventoryWorker(threading.Thread):
    def __init__(
        self,
        *,
        store: InventoryQueueStore,
        config: InventoryServerConfig,
        stop_event: threading.Event,
    ) -> None:
        super().__init__(name="inventory-worker", daemon=True)
        self.store = store
        self.config = config
        self.stop_event = stop_event
        self.last_successful_flush_at: Optional[int] = None
        self.owner_id = f"inventory-worker:{uuid.uuid4()}"
        self._last_cleanup_at: int = int(time.time())

    def _next_backoff(self, attempt_count: int) -> int:
        return min(int(self.config.backoff_cap_sec), max(1, 2 ** max(0, attempt_count - 1)))

    def _handle_item(self, item: dict) -> None:
        queue_id = str(item.get("id") or "")
        payload = item.get("payload") if isinstance(item.get("payload"), dict) else {}
        attempt_count = int(item.get("attempt_count") or 0) + 1
        claim_owner = str(item.get("claim_owner") or self.owner_id)
        try:
            inventory_runtime.process_inventory_payload(payload)
        except Exception as exc:
            error_text = str(exc or exc.__class__.__name__)[:4000]
            permanent = isinstance(exc, inventory_runtime.InventoryPayloadError)
            if permanent or attempt_count >= int(self.config.max_attempts):
                self.store.mark_dead(
                    queue_id,
                    error_text=error_text,
                    processed_at=int(time.time()),
                    attempt_count=attempt_count,
                    claim_owner=claim_owner,
                )
                logger.error("Inventory queue item moved to dead-letter id=%s error=%s", queue_id, error_text)
                return

            next_attempt_at = int(time.time()) + self._next_backoff(attempt_count)
            self.store.mark_retry(
                queue_id,
                error_text=error_text,
                next_attempt_at=next_attempt_at,
                attempt_count=attempt_count,
                claim_owner=claim_owner,
            )
            logger.warning("Inventory queue item retry scheduled id=%s attempt=%s error=%s", queue_id, attempt_count, error_text)
            return

        self.store.mark_done(queue_id, processed_at=int(time.time()), claim_owner=claim_owner)
        self.last_successful_flush_at = int(time.time())

    def _cleanup_if_due(self) -> None:
        now_ts = int(time.time())
        if now_ts - self._last_cleanup_at < int(self.config.cleanup_interval_sec):
            return
        self._last_cleanup_at = now_ts
        try:
            result = self.store.cleanup_retention(
                done_retention_days=int(self.config.done_retention_days),
                dead_retention_days=int(self.config.dead_retention_days),
            )
        except Exception as exc:
            logger.warning("Inventory queue cleanup failed: %s", exc)
            return
        removed = int(result.get("done_removed") or 0) + int(result.get("dead_removed") or 0)
        if removed:
            logger.info("Inventory queue cleanup removed old rows: %s", result)

    def run(self) -> None:
        logger.info("Inventory worker started")
        while not self.stop_event.is_set():
            try:
                self._cleanup_if_due()
                batch = self.store.claim_next_batch(limit=int(self.config.batch_size), owner_id=self.owner_id)
                if not batch:
                    self.stop_event.wait(float(self.config.worker_interval_sec))
                    continue
                for item in batch:
                    if self.stop_event.is_set():
                        break
                    self.store.renew_claim(str(item.get("id") or ""), claim_owner=self.owner_id)
                    self._handle_item(item)
            except Exception as exc:
                logger.exception("Inventory worker loop failed: %s", exc)
                self.stop_event.wait(float(self.config.worker_interval_sec))
        logger.info("Inventory worker stopped")
