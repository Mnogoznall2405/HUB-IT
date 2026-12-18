#!/bin/sh
# Install the ONLYOFFICE DS monitoring probe on the Document Server host.
# Idempotent. The probe posts metrics to the HUB-IT portal every 10 minutes.
# Prereq: /etc/onlyoffice/monitor.env with OO_MONITOR_URL + OO_MONITOR_TOKEN
# (token must match ONLYOFFICE_MONITOR_TOKEN in the portal .env).
set -eu

MAINT=/srv/onlyoffice/maintenance
CRON_FILE=/etc/cron.d/oo-ds-monitor
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"

if [ "$(id -u)" -ne 0 ]; then
    echo "must run as root" >&2
    exit 1
fi

mkdir -p "$MAINT"
cp "$SRC_DIR/oo_ds_monitor.py" "$MAINT/oo_ds_monitor.py"
chmod 750 "$MAINT/oo_ds_monitor.py"

if [ ! -f /etc/onlyoffice/monitor.env ]; then
    cat > /etc/onlyoffice/monitor.env <<'EOF'
# fill in before enabling the cron entry:
# OO_MONITOR_URL=https://<portal>/api/v1/onlyoffice-monitor/ingest
# OO_MONITOR_TOKEN=<shared secret, same as ONLYOFFICE_MONITOR_TOKEN in the portal .env>
EOF
    chmod 600 /etc/onlyoffice/monitor.env
    echo "created /etc/onlyoffice/monitor.env template — FILL IT IN before the probe can post"
fi

cat > "$CRON_FILE" <<'EOF'
# ONLYOFFICE DS monitoring probe — every 10 minutes, plus once at boot.
*/10 * * * * root /usr/bin/flock -n /srv/onlyoffice/maintenance/monitor.lock /usr/bin/python3 /srv/onlyoffice/maintenance/oo_ds_monitor.py >> /srv/onlyoffice/log/monitor-cron.log 2>&1
@reboot root sleep 60 && /usr/bin/python3 /srv/onlyoffice/maintenance/oo_ds_monitor.py >> /srv/onlyoffice/log/monitor-cron.log 2>&1
EOF
chmod 644 "$CRON_FILE"

echo "installed. verify with:  python3 $MAINT/oo_ds_monitor.py"
echo "(works even without portal config — prints the metrics payload locally)"
