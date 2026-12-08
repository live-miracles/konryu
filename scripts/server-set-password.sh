#!/usr/bin/env bash
# Set the dashboard password, for example when it has been forgotten. Asks for the new
# password (or takes KONRYU_PASSWORD), stores only its hash in the database and signs
# out every session. No restart is needed.
#
# Usage:
#   sudo bash /opt/konryu/scripts/server-set-password.sh
set -euo pipefail

if [[ "$(id -u)" -ne 0 ]]; then
    echo "ERROR: run as root (sudo bash scripts/server-set-password.sh)" >&2
    exit 1
fi

APP_DIR="${APP_DIR:-/opt/konryu}"
DB_FILE="${DB_FILE:-/var/lib/konryu/konryu.sqlite}"

# As the service user, so the database keeps its owner. The password reaches node
# through the environment or the prompt, never its command line.
cd /
DB_PATH="$DB_FILE" runuser -u konryu -- node "$APP_DIR/server/src/setPassword.ts"
