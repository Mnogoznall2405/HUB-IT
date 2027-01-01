"""Map an unambiguous BSBF project GUID to one stable Hub task project."""
import asyncio
import logging
from time import perf_counter

from backend.services.authorization_service import PERM_CONSTRUCTION_READ, authorization_service


def construction_projects():
    from backend.services.construction_bsbf import current_sites
    from backend.services.warehouse_1c_service import Warehouse1CQueryError

    try:
        sites = current_sites(projects_only=True)
    except Warehouse1CQueryError as exc:
        raise ValueError("Не удалось загрузить проекты строительства из 1С") from exc
    projects = []
    for site_id, site in sites.items():
        name = site["name"]
        for group in site["source_groups"]:
            ref = group["group_ref"].lower()
            title = group["group_name"] or ref
            if title.startswith('Проект "') and title.endswith('"'):
                title = title[8:-1]
            projects.append({
                "id": f"bsbf:{ref}", "site_id": site_id, "site_name": name,
                "name": title if title.casefold().startswith(name.casefold() + " ") else f"{name} · {title}",
                "is_active": True,
            })
    return projects


async def warm_task_projects():
    """The first shared catalog read opens the BSBF connection on its own worker."""
    logger = logging.getLogger(__name__)
    started = perf_counter()
    try:
        # An interactive read during startup joins this load instead of queuing
        # a second COM operation behind a potentially slow connection.
        projects = await asyncio.to_thread(construction_projects)
        logger.info(
            "bsbf_task_warmup ready total_ms=%.1f projects=%d sites=%d",
            (perf_counter() - started) * 1000, len(projects), len({p["site_id"] for p in projects}),
        )
    except Exception as exc:
        # A failed warmup must not prevent startup or suppress later on-demand retries.
        logger.warning("bsbf_task_warmup failed error=%s", type(exc).__name__)


def resolve_project(project_id, actor):
    project_id = str(project_id or "").strip()
    if not project_id.startswith("bsbf:"):
        return None
    if not authorization_service.has_permission(
        actor.get("role"), PERM_CONSTRUCTION_READ,
        use_custom_permissions=bool(actor.get("use_custom_permissions")),
        custom_permissions=actor.get("custom_permissions", []),
    ):
        raise PermissionError("Нет доступа к проектам строительства")
    for item in construction_projects():
        if item["id"] == project_id:
            return item
    raise ValueError("Проект строительства не найден на площадке 1С 3.0")


def save_project(conn, project, now):
    # The task and its directory entry commit together, including concurrent first use.
    if project:
        conn.execute(
            """INSERT INTO hub_task_projects (id, name, code, description, is_active, created_at, updated_at)
               VALUES (?, ?, ?, '', 1, ?, ?)
               ON CONFLICT(id) DO UPDATE SET name = excluded.name, code = excluded.code,
                   updated_at = excluded.updated_at
               WHERE hub_task_projects.name <> excluded.name OR hub_task_projects.code <> excluded.code""",
            (project["id"], project["name"], project["site_id"], now, now),
        )
