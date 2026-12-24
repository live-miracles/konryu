#!/usr/bin/env bash
# Run the local control plane, MediaMTX and mixer together; Ctrl-C stops all three.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
if [[ ! -x .dev/bin/mediamtx || ! -d server/node_modules ]]; then
    echo 'Development dependencies are missing. Run npm run dev-install first.' >&2; exit 1
fi
if ! /usr/bin/python3 -c 'import gi; gi.require_version("Gst", "1.0"); from gi.repository import Gst' >/dev/null 2>&1; then
    echo 'Python GStreamer bindings are missing. Run npm run dev-install.' >&2; exit 1
fi
export GST_PLUGIN_PATH="$ROOT/.dev/gstreamer${GST_PLUGIN_PATH:+:$GST_PLUGIN_PATH}"
for el in audiornnoise srtsrc srtsink tsdemux mpegtsmux avenc_aac x264enc opusenc opusdec rtspsrc audiomixer level; do
    if ! gst-inspect-1.0 "$el" >/dev/null 2>&1; then
        echo "GStreamer element $el is missing. Run npm run dev-install." >&2; exit 1
    fi
done
export PORT="${PORT:-8090}" BIND="${BIND:-127.0.0.1}" PUBLIC_HOST="${PUBLIC_HOST:-localhost}"
if [[ ! "$PORT" =~ ^[0-9]+$ ]] || (( PORT < 1 || PORT > 65535 )); then
    echo 'PORT must be between 1 and 65535.' >&2; exit 1
fi
export DB_PATH="${DB_PATH:-$ROOT/.dev/konryu.sqlite}"
export MEDIAMTX_USER="${MEDIAMTX_USER:-konryu}" MEDIAMTX_PASS="${MEDIAMTX_PASS:-konryu-dev-media}"
export MIXER_TOKEN="${MIXER_TOKEN:-konryu-dev-mixer}" KONRYU_PASSWORD="${KONRYU_PASSWORD:-konryu-dev-password}"
export MTX_WEBRTCADDITIONALHOSTS="$PUBLIC_HOST"
# The gateway's authorization callback must follow the chosen dashboard port.
sed "s#http://127.0.0.1:8080/internal/mediamtx-auth#http://127.0.0.1:$PORT/internal/mediamtx-auth#" docker/mediamtx.yml > .dev/mediamtx.yml
pids=()
# The traps below call this, which ShellCheck cannot see.
# shellcheck disable=SC2317,SC2329
cleanup() {
    trap - EXIT INT TERM
    if ((${#pids[@]})); then kill "${pids[@]}" 2>/dev/null || true; wait "${pids[@]}" 2>/dev/null || true; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
.dev/bin/mediamtx .dev/mediamtx.yml & pids+=("$!")
(cd mixer && exec /usr/bin/python3 -m konryu_mixer) & pids+=("$!")
(cd server && exec node --watch src/index.ts) & pids+=("$!")
echo "Konryu development dashboard: http://localhost:$PORT"
echo 'First-run password: konryu-dev-password (unless KONRYU_PASSWORD is set). Ctrl-C stops the stack.'
# A failed component should not leave the rest of the stack running unattended.
set +e
wait -n "${pids[@]}"
status=$?
set -e
echo 'A development service exited; stopping the stack.' >&2
if (( status == 0 )); then exit 1; else exit "$status"; fi
