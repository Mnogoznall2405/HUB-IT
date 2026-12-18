#!/bin/sh
# Install the ONLYOFFICE cache janitor on the Document Server host.
# Idempotent. Installs the script + config and a daily cron entry.
#
# Safety model: the cron entry runs the janitor in DRY-RUN mode until an operator
# explicitly flips it to --apply after reviewing at least one dry-run report.
# See documentation/technical/ONLYOFFICE_CACHE_OPERATIONS.md for the procedure.
set -eu

MAINT=/srv/onlyoffice/maintenance
LOGDIR=/srv/onlyoffice/log
CRON_FILE=/etc/cron.d/oo-cache-janitor
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"

if [ "$(id -u)" -ne 0 ]; then
    echo "must run as root" >&2
    exit 1
fi

mkdir -p "$MAINT" "$LOGDIR"
cp "$SRC_DIR/oo_cache_janitor.py" "$MAINT/oo_cache_janitor.py"
chmod 750 "$MAINT/oo_cache_janitor.py"

if [ ! -f "$MAINT/janitor.json" ]; then
    cat > "$MAINT/janitor.json" <<'EOF'
{
  "min_age_hours": 48.0,
  "max_deletions_per_run": 2000
}
EOF
    chmod 640 "$MAINT/janitor.json"
fi

# Every 6 hours at minute 17 — deletion capacity must exceed the measured
# ~7 GB/day conversion creation rate; 4 runs x 2000 deletions covers it at the
# current average entry size. Dry-run by default: add --apply ONLY after the
# operations review described in the runbook.
cat > "$CRON_FILE" <<'EOF'
# ONLYOFFICE cache janitor — deletes only reproducible conversion artifacts.
# Mode is dry-run until operations approves --apply (see ONLYOFFICE_CACHE_OPERATIONS.md).
17 */6 * * * root /usr/bin/python3 /srv/onlyoffice/maintenance/oo_cache_janitor.py --config /srv/onlyoffice/maintenance/janitor.json >> /srv/onlyoffice/log/janitor-cron.log 2>&1
EOF
chmod 644 "$CRON_FILE"

echo "installed. verify with:"
echo "  python3 $MAINT/oo_cache_janitor.py --config $MAINT/janitor.json"
echo "(dry-run — reports what would be freed)"
