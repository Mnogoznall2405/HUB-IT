import os
from collections import Counter

from sqlalchemy import text
from backend.database.equipment_pg_context import equipment_backend
import asyncio
import logging
from typing import List, Dict, Optional
from ldap3 import SUBTREE
from backend.config import config
from backend.services.ldap_security import open_ldap_connection
from backend.database.connection import get_db
from backend.database.queries import AVAILABLE_DATABASES

logger = logging.getLogger("ad_sync")
AD_SYNC_MAX_USERS = 1_500
AD_SYNC_LDAP_PAGE_SIZE = 500
# Configure simple logging if not already configured
if not logger.handlers:
    handler = logging.StreamHandler()
    formatter = logging.Formatter('%(asctime)s - %(name)s - %(levelname)s - %(message)s')
    handler.setFormatter(formatter)
    logger.addHandler(handler)
    logger.setLevel(logging.INFO)

def fetch_ad_users() -> List[Dict]:
    """Fetch active users from Active Directory."""
    server_host = os.getenv("LDAP_SERVER", config.app.ldap_server)
    if not server_host:
        logger.warning("LDAP_SERVER not set. Skipping AD sync.")
        return []
        
    sync_user = os.getenv("LDAP_SYNC_USER", "")
    sync_password = os.getenv("LDAP_SYNC_PASSWORD", "")
    
    if sync_user and sync_password:
        conn = open_ldap_connection(server_host, user=sync_user, password=sync_password)
    else:
        # Try anonymous or NTLM current context bind (works if running on Windows domain joined machine)
        try:
            conn = open_ldap_connection(server_host)
        except Exception as e:
            logger.error(f"Failed to bind anonymously. Set LDAP_SYNC_USER and LDAP_SYNC_PASSWORD in .env: {e}")
            return []
            
    base_dn = os.getenv("LDAP_BASE_DN", "")
    if not base_dn:
        # guess base_dn from domain
        domain = os.getenv("LDAP_DOMAIN", config.app.ldap_domain)
        if domain:
            base_dn = ",".join(f"dc={part}" for part in domain.split("."))
        else:
            base_dn = "dc=zsgp,dc=corp"
            
    # Filter only active users with sAMAccountName and displayName
    search_filter = "(&(objectCategory=person)(objectClass=user)(!(userAccountControl:1.2.840.113556.1.4.803:=2))(sAMAccountName=*)(displayName=*))"
    attributes = ['sAMAccountName', 'sn', 'givenName', 'middleName', 'displayName', 'department', 'title', 'mail', 'telephoneNumber']
    
    users = []
    try:
        entries = conn.extend.standard.paged_search(
            search_base=base_dn,
            search_filter=search_filter,
            attributes=attributes,
            search_scope=SUBTREE,
            paged_size=AD_SYNC_LDAP_PAGE_SIZE,
            size_limit=AD_SYNC_MAX_USERS,
            generator=True,
        )
        for entry in entries:
            if entry.get("type") != "searchResEntry":
                continue
            attrs = entry.get("attributes") or {}

            def attr_text(name: str) -> str:
                value = attrs.get(name)
                if isinstance(value, (list, tuple)):
                    value = value[0] if value else ""
                return str(value or "")

            login = attr_text("sAMAccountName")
            display_name = attr_text("displayName")
            if not login or not display_name:
                continue
            users.append({
                "login": login,
                "lname": attr_text("sn"),
                "fname": attr_text("givenName"),
                "mname": attr_text("middleName"),
                "display_name": display_name,
                "department": attr_text("department"),
                "title": attr_text("title"),
                "mail": attr_text("mail"),
                "phone": attr_text("telephoneNumber"),
            })
            if len(users) >= AD_SYNC_MAX_USERS:
                logger.warning("AD sync user limit reached: %s", AD_SYNC_MAX_USERS)
                break
    except Exception as e:
        logger.error(f"AD Search failed: {e}")
        return []
    finally:
        conn.unbind()
    
    return users


def _sync_postgres(ad_users, db_id, force_update):
    from backend.database.equipment_runtime import _open_engine
    from backend.services.database_catalog import get_all_db_configs

    if db_id not in {row["id"] for row in get_all_db_configs()}:
        raise ValueError("Каталог недоступен")
    fields = ("lname", "fname", "mname", "display_name", "department", "mail", "title", "phone")
    logins = [str(user.get("login") or "").strip() for user in ad_users]
    counts = Counter(login.casefold() for login in logins)
    inserts, updates = [], []
    ambiguous = 0
    engine = _open_engine(True)
    try:
        with engine.begin() as conn:
            # Use the same catalog lock as manual owner creation, including MAX(owner_no).
            conn.execute(text("SELECT pg_advisory_xact_lock(hashtextextended(:catalog, 712561))"),
                         {"catalog": db_id})
            owners = {}
            last = 0
            for row in conn.execute(text("""
                SELECT owner_no,owner_login,owner_lname,owner_fname,owner_mname,owner_display_name,
                       owner_dept,owner_email,owner_position,owner_phone
                FROM pilot_import.owners WHERE db_id=:catalog
            """), {"catalog": db_id}):
                last = max(last, row.owner_no)
                key = (row.owner_login or "").strip().casefold()
                if key:
                    owners[key] = None if key in owners else row
            for login, user in zip(logins, ad_users):
                if not login:
                    continue
                key = login.casefold()
                if counts[key] != 1 or (key in owners and owners[key] is None):
                    ambiguous += 1
                    continue
                values = [str(user.get(field) or "").strip()[:255] for field in fields]
                if key in owners:
                    if not force_update:
                        continue
                    owner = owners[key]
                    # Absent LDAP attributes must not erase the inventory's existing data.
                    values = [new or old for new, old in zip(values, owner[2:])]
                    if tuple(values) != tuple(owner[2:]):
                        updates.append(dict(zip(fields, values), catalog=db_id, no=owner.owner_no))
                else:
                    last += 1
                    inserts.append(dict(zip(fields, values), catalog=db_id, no=last, login=login))
            if inserts:
                conn.execute(text("""
                    INSERT INTO pilot_import.owners
                        (db_id,owner_no,owner_login,owner_dismiss,owner_lname,owner_fname,owner_mname,
                         owner_display_name,owner_dept,owner_email,owner_position,owner_phone)
                    VALUES (:catalog,:no,:login,0,:lname,:fname,:mname,:display_name,
                            :department,:mail,:title,:phone)
                """), inserts)
            if updates:
                conn.execute(text("""
                    UPDATE pilot_import.owners SET owner_lname=:lname,owner_fname=:fname,
                        owner_mname=:mname,owner_display_name=:display_name,owner_dept=:department,
                        owner_email=:mail,owner_position=:title,owner_phone=:phone
                    WHERE db_id=:catalog AND owner_no=:no
                """), updates)
    finally:
        engine.dispose()
    return {"added": len(inserts), "updated": len(updates), "errors": 0, "ambiguous": ambiguous}


def sync_users_to_db(ad_users: List[Dict], db_id: str, force_update: bool = False) -> dict:
    """
    Sync AD users into a specific IT-Invent database.
    Does NOT delete any existing users. Only performs INSERTs for new users.
    Optionally updates existing users if force_update=True.
    """
    mode = equipment_backend()
    if mode == "postgresql-readonly":
        raise RuntimeError("Каталог доступен только для чтения")
    if mode == "postgresql":
        return _sync_postgres(ad_users, db_id, force_update)
    db = get_db(db_id)
    stats = {"added": 0, "updated": 0, "errors": 0}
    
    try:
        # Get existing users logically by login (case insensitive)
        existing = db.execute_query("SELECT OWNER_NO, OWNER_LOGIN, OWNER_EMAIL FROM OWNERS WHERE OWNER_LOGIN IS NOT NULL OR OWNER_EMAIL IS NOT NULL")
        
        login_map = {str(row.get("OWNER_LOGIN", "")).lower(): row for row in existing if row.get("OWNER_LOGIN")}
        
        # We need the max owner_no to insert new ones
        max_no_res = db.execute_query("SELECT ISNULL(MAX(OWNER_NO), 0) as max_no FROM OWNERS")
        next_owner_no: int = int(max_no_res[0]["max_no"]) + 1 if max_no_res else 1
        
        for u in ad_users:
            login = u["login"].lower()
            if not login:
                continue
                
            if login in login_map:
                if force_update:
                    # Optional: Update existing user (department, title, phone, email) if we want to sync changes
                    # But per user request: "Главное чтобы он не удалял из базы пользователей"
                    # Name fields update only when AD provides a non-empty value, so a
                    # missing AD attribute (e.g. middleName) never wipes stored data.
                    owner_no = login_map[login]["OWNER_NO"]
                    try:
                        update_query = """
                        UPDATE OWNERS SET
                            OWNER_LNAME = COALESCE(NULLIF(?, ''), OWNER_LNAME),
                            OWNER_FNAME = COALESCE(NULLIF(?, ''), OWNER_FNAME),
                            OWNER_MNAME = COALESCE(NULLIF(?, ''), OWNER_MNAME),
                            OWNER_DISPLAY_NAME = COALESCE(NULLIF(?, ''), OWNER_DISPLAY_NAME),
                            OWNER_DEPT = ?,
                            OWNER_POSITION = ?,
                            OWNER_PHONE = ?,
                            OWNER_EMAIL = ?
                        WHERE OWNER_NO = ?
                        """
                        db.execute_update(update_query, (
                            u["lname"][:255] if u["lname"] else "",
                            u["fname"][:255] if u["fname"] else "",
                            u["mname"][:255] if u["mname"] else "",
                            u["display_name"][:255] if u["display_name"] else "",
                            u["department"][:255] if u["department"] else "",
                            u["title"][:255] if u["title"] else "",
                            u["phone"][:255] if u["phone"] else "",
                            u["mail"][:255] if u["mail"] else "",
                            owner_no
                        ))
                        stats["updated"] += 1
                    except Exception as e:
                        logger.error(f"Failed to update user {login} in {db_id}: {e}")
                        stats["errors"] += 1
            else:
                # Insert new user
                query = """
                INSERT INTO OWNERS (
                    OWNER_NO, OWNER_LNAME, OWNER_FNAME, OWNER_MNAME,
                    OWNER_DISPLAY_NAME, OWNER_DEPT, OWNER_EMAIL, 
                    OWNER_LOGIN, OWNER_POSITION, OWNER_PHONE, OWNER_DISMISS
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
                """
                params = (
                    next_owner_no,
                    u["lname"][:255] if u["lname"] else "",
                    u["fname"][:255] if u["fname"] else "",
                    u["mname"][:255] if u["mname"] else "",
                    u["display_name"][:255] if u["display_name"] else "",
                    u["department"][:255] if u["department"] else "",
                    u["mail"][:255] if u["mail"] else "",
                    u["login"][:255] if u["login"] else "",
                    u["title"][:255] if u["title"] else "",
                    u["phone"][:255] if u["phone"] else "",
                )
                try:
                    db.execute_update(query, params)
                    next_owner_no += 1
                    stats["added"] += 1
                except Exception as e:
                    logger.error(f"Failed to insert user {login} in {db_id}: {e}")
                    stats["errors"] += 1
                    
    except Exception as e:
        logger.error(f"DB sync failed for {db_id}: {e}")
        
    return stats


def run_ad_sync(force_update: bool = False) -> dict:
    """Run full AD sync across all configured databases."""
    try:
        logger.info("Fetching users from Active Directory...")
        users = fetch_ad_users()
        if not users:
            return {"status": "error", "message": "No users found in AD or failed to bind. Check LDAP_SYNC_USER/PASSWORD."}
            
        logger.info(f"Found {len(users)} active users in AD. Syncing to databases...")
        results = {}
        catalogs = AVAILABLE_DATABASES.keys()
        if equipment_backend() != "sqlserver":
            from backend.services.database_catalog import get_all_db_configs
            catalogs = [row["id"] for row in get_all_db_configs()]
        for db_id in catalogs:
            logger.info(f"Syncing to database: {db_id}...")
            try:
                results[db_id] = sync_users_to_db(users, db_id, force_update=force_update)
                logger.info("AD sync catalog=%s counts=%s", db_id, results[db_id])
            except Exception as exc:
                logger.error("AD sync catalog=%s failed=%s", db_id, type(exc).__name__)
                results[db_id] = {"added": 0, "updated": 0, "errors": len(users)}
        if any(result["errors"] for result in results.values()):
            return {"status": "error", "results": results, "message": "Ошибка синхронизации справочника"}
            
        return {"status": "success", "results": results, "total_ad_users": len(users)}
    except Exception as e:
        logger.exception("Unexpected error during AD sync")
        return {"status": "error", "message": str(e)}


async def background_ad_sync_loop():
    """Background task to run AD sync periodically."""
    # Run by default every 24 hours (86400 seconds), wait 1 minute before first run
    sync_interval = int(os.getenv("LDAP_SYNC_INTERVAL_SECONDS", "86400"))
    await asyncio.sleep(60)
    
    while True:
        try:
            logger.info("Starting scheduled background AD sync...")
            # Run blocking I/O in thread pool
            await asyncio.to_thread(run_ad_sync, True)
            logger.info("Scheduled background AD sync finished.")
            await asyncio.sleep(sync_interval)
        except asyncio.CancelledError:
            logger.info("Background AD sync loop cancelled.")
            break
        except Exception as e:
            logger.error(f"Error in background AD sync loop: {e}")
            await asyncio.sleep(300) # Wait 5 minutes on error
