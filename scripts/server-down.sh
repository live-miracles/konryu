#!/usr/bin/env bash
# Stop the native konryu services without disabling them; they start again on the
# next boot. To disable them for good:
#   sudo systemctl disable konryu-server konryu-mediamtx konryu-mixer
#
# Usage:
#   sudo bash /opt/konryu/scripts/server-down.sh
set -euo pipefail

if [[ "$(id -u)" -ne 0 ]]; then
    echo "ERROR: run as root (sudo bash scripts/server-down.sh)" >&2
    exit 1
fi

echo "=== Stopping services ==="
for unit in konryu-mixer konryu-mediamtx konryu-server; do
    systemctl stop "$unit.service" && echo "  $unit stopped" || echo "  $unit was not running"
done

echo
echo "=== Status ==="
systemctl status konryu-server konryu-mediamtx konryu-mixer --no-pager -l || true
