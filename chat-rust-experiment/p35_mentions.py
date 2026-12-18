"""Measure name-only directory projection for WS and durable mention resolution."""
import hashlib
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from p33_delivery import NOTIFICATIONS, run
from p33_report import POLICY

MENTIONS = NOTIFICATIONS.with_name("chat_mentions.py")
USERS = Path("WEB-itinvent/backend/services/user_service.py")
MENTIONS_SHA = "ced35ac34aadf87b7e465a888617c031f7369fe48e6e7776cbe8e416a31423f8"
USERS_SHA = "bc71a469320a0c159aaf84d16793c46998e3d1b839b866a5a3e6a527ce75938a"
REALTIME_SHA = "c421b5d4af6a142bbd63a5e13d93c868799636a41f8b9de0353ebf024c705a41"


def sources():
    before = HERE.parent / ".codex_tmp/p29-backend/p34frame"
    mentions = (before / MENTIONS).read_bytes()
    users = (before / USERS).read_bytes()
    assert hashlib.sha256(mentions).hexdigest() == MENTIONS_SHA
    assert hashlib.sha256(users).hexdigest() == USERS_SHA
    src = mentions.decode()
    left = src.index("        users_by_id = user_service.get_users_map_by_ids")
    assert src.endswith("    return result\n")
    variant = src[:left] + """        names = user_service.get_user_names_by_ids(candidate_user_ids)
    except Exception:
        return set()
    return {
        uid for uid in candidate_user_ids if uid in names and (
            _normalize_mention_handle(names[uid][0]) in handles
            or _mention_handle_from_person_name(names[uid][1]) in handles
        )
    }
"""
    newline = "\r\n" if b"\r\n" in users else "\n"
    src = users.decode().replace("\r\n", "\n")
    pos = src.index("    def get_users_map_by_ids(")
    projected = src[:pos] + '''    def get_user_names_by_ids(self, user_ids: list[int]) -> dict[int, tuple[str, str | None]]:
        """Resolve names without building full public profiles for cached identities."""
        names: dict[int, tuple[str, str | None]] = {}
        missing = []
        for uid in user_ids:
            user = self._get_cached_identity_by_id(uid) if self._use_app_database else None
            if user is None:
                missing.append(uid)
            else:
                names[uid] = (str(user["username"]), user.get("full_name"))
        if missing:
            for uid, user in self.get_users_map_by_ids(missing).items():
                names[uid] = (str(user.get("username") or ""), user.get("full_name"))
        return names

''' + src[pos:]
    return {"A": mentions, "B": variant.encode()}, {"A": users, "B": projected.replace("\n", newline).encode()}


if __name__ == "__main__":
    assert __debug__ and sys.argv[1:] in ([], ["--trace"])
    assert hashlib.sha256((HERE.parent / NOTIFICATIONS).read_bytes()).hexdigest() == POLICY
    assert hashlib.sha256((HERE.parent / MENTIONS.with_name("realtime.py")).read_bytes()).hexdigest() == REALTIME_SHA
    mentions, users = sources()
    if sys.argv[1:]:
        run("p35trace", MENTIONS, {"A": mentions["A"]}, order="AA", companion=(USERS, users))
    else:
        run("p35", MENTIONS, mentions, companion=(USERS, users))
