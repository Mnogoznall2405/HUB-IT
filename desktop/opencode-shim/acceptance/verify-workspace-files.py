"""Post-hoc file-state verification for the Model B acceptance suite.

Scans all hubit.oc1.* AppContainer workspaces for scenario artifact files and
reports their content - proof that write/edit tools produced real filesystem
results inside the isolated workspace, not just model claims.
"""
import glob, json, sys

patterns = sys.argv[1:] or ["qa-note.txt"]
found = {}
for pat in patterns:
    hits = glob.glob(f"C:/Users/Администратор/AppData/Local/Packages/hubit.oc1.*/AC/workspace/project/**/{pat}", recursive=True)
    hits += glob.glob(f"C:/Users/Администратор/AppData/Local/Packages/hubit.oc1.*/AC/workspace/project/{pat}")
    entries = []
    for h in sorted(set(hits)):
        try:
            entries.append({"path": h, "content": open(h, encoding="utf-8", errors="replace").read()[:300]})
        except OSError as e:
            entries.append({"path": h, "error": str(e)})
    found[pat] = entries
print(json.dumps(found, ensure_ascii=False, indent=1))
