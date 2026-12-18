"""An automatic assignment needs a unique, current inventory binding and IT owner."""
from __future__ import annotations

from sqlalchemy import func, select

from backend.appdb.db import app_session
from backend.appdb.inventory_store import _normalize_mac
from backend.appdb.models import AppInventoryHost, AppInventoryHostSqlContext, AppItObject, AppItObjectOwner


def resolve_assignment(database_url: str, mac: str, db_id: str) -> dict | None:
    ctx = AppInventoryHostSqlContext
    host = AppInventoryHost
    with app_session(database_url) as session:
        bindings = session.execute(
            select(ctx.branch_no, ctx.inventory_inv_no, host.hostname)
            .join(host, host.mac_address == ctx.mac_address)
            .where(ctx.mac_address == _normalize_mac(mac), ctx.db_id == db_id,
                   host.hidden_at.is_(None), func.lower(host.hostname) == ctx.hostname)
            .limit(2)
        ).all()
        if len(bindings) != 1:
            return None
        branch, inv_no, hostname = bindings[0]
        if not branch or not str(branch).isdecimal() or not inv_no or not hostname:
            return None
        ref = f"{db_id}:{branch}"
        owners = session.execute(
            select(AppItObject.source_ref, AppItObjectOwner.user_id)
            .join(AppItObjectOwner, AppItObjectOwner.object_id == AppItObject.id)
            .where(func.coalesce(func.nullif(AppItObject.linked_ref, ""), AppItObject.source_ref) == ref,
                   AppItObject.is_active.is_(True), AppItObjectOwner.valid_to.is_(None))
            .limit(2)
        ).all()
        if len(owners) != 1:
            return None
        return {"ref": owners[0][0], "owner_id": owners[0][1], "hostname": hostname,
                "inventory_number": inv_no, "branch_ref": ref}
