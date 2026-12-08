#!/usr/bin/env bash
# One-shot native setup for a Linux server (Ubuntu 26.04, x86_64).
# Installs GStreamer, Node.js 24, MediaMTX, builds the RNNoise GStreamer plugin, and
# registers three systemd services that start on boot:
#   konryu-server    dashboard, Translator pages, API          (user konryu)
#   konryu-mediamtx  media gateway: ingest, WebRTC, forwarding (its own dynamic user)
#   konryu-mixer     GStreamer Programme and Preview pipelines (its own dynamic user)
#
# Usage:
#   sudo git clone https://github.com/live-miracles/konryu /opt/konryu
#   sudo bash /opt/konryu/scripts/server-install.sh
#
# A fresh install (no database yet) needs the dashboard password and the public host
# name. The installer asks for them, or, for an unattended install, takes them from the
# environment (sudo only keeps variables set on its own command line):
#   sudo KONRYU_PASSWORD='choose-a-long-password' KONRYU_PUBLIC_HOST=konryu.example.org \
#       bash scripts/server-install.sh
# Only the password's hash is stored, in the database; it is never generated or printed.
#
# Optional:
#   KONRYU_PORT=8090   dashboard port on a fresh install (default 8080), e.g. when bunryu
#                      already uses 8080 on this host.
#   REPO_URL=https://github.com/your-fork/konryu sudo bash scripts/server-install.sh
set -euo pipefail

if [[ $# -ne 0 ]]; then
    echo "Usage: sudo bash scripts/server-install.sh (no arguments; see the header for the environment variables)" >&2
    exit 2
fi
if [[ "$(id -u)" -ne 0 ]]; then
    echo "ERROR: run as root (sudo bash scripts/server-install.sh)" >&2
    exit 1
fi
if [[ "$(uname -m)" != "x86_64" ]]; then
    echo "ERROR: this installer only supports x86_64 (got $(uname -m))." >&2
    exit 1
fi

REPO_URL="${REPO_URL:-https://github.com/live-miracles/konryu}"
APP_DIR=/opt/konryu
DATA_DIR=/var/lib/konryu
CONF_DIR=/etc/konryu
ENV_FILE="$CONF_DIR/konryu.env"
SERVICE_USER=konryu
DB_FILE="$DATA_DIR/konryu.sqlite"

NODE_MAJOR=24

# Same version as compose.yaml; bump both together.
MEDIAMTX_VERSION=v1.21.2
MEDIAMTX_FILENAME="mediamtx_${MEDIAMTX_VERSION}_linux_amd64.tar.gz"
MEDIAMTX_SHA256=121be6e00397e473a95d83c75f4fcd3819a6af3b0e1a50889cba43ab4fab6a27
MEDIAMTX_URL="https://github.com/bluenviron/mediamtx/releases/download/${MEDIAMTX_VERSION}/${MEDIAMTX_FILENAME}"

# RNNoise (audiornnoise) comes from gst-plugins-rs, which Ubuntu does not package. Only
# its audiofx plugin is built, into a directory only the mixer loads (GST_PLUGIN_PATH).
# Same tag as mixer/Dockerfile; bump both together.
GST_PLUGINS_RS_TAG=0.15.4
GST_PLUGINS_RS_URL=https://gitlab.freedesktop.org/gstreamer/gst-plugins-rs.git
PLUGIN_DIR=/usr/local/lib/konryu/gstreamer-1.0
PLUGIN_MARKER="$PLUGIN_DIR/.gst-plugins-rs-version"

WORK="$(mktemp -d)"
chmod 755 "$WORK"  # the RNNoise build runs as the service user inside it
trap 'rm -rf "$WORK"' EXIT

step() {
    echo
    echo "=== $* ==="
}

verify_sha256() {
    local file="$1" expected="$2" actual
    actual="$(sha256sum "$file" | awk '{print $1}')"
    if [[ "$actual" != "$expected" ]]; then
        echo "ERROR: checksum mismatch for $(basename "$file")" >&2
        echo "  expected: $expected" >&2
        echo "  actual:   $actual" >&2
        exit 1
    fi
    echo "Checksum OK: $(basename "$file")"
}

# Reads KEY from the existing env file, if any (no sourcing: the file is data).
env_get() {
    [[ -f "$ENV_FILE" ]] || return 0
    sed -n "s/^$1=//p" "$ENV_FILE" | tail -1
}

step "1/9 System packages"
apt-get update -q
apt-get install -y -q curl ca-certificates git tar \
    python3 python3-gi gir1.2-gstreamer-1.0 gir1.2-gst-plugins-base-1.0 \
    gstreamer1.0-tools gstreamer1.0-plugins-base gstreamer1.0-plugins-good \
    gstreamer1.0-plugins-bad gstreamer1.0-plugins-ugly gstreamer1.0-libav

# Update the source before anything reads the pinned versions or writes config: this
# script is itself part of the update. After the pull, hand over to the fresh copy;
# KONRYU_INSTALL_REEXEC stops a loop. The brace group is parsed in full before git runs.
SELF_SUM="$(sha256sum "$(readlink -f "$0")" 2> /dev/null | awk '{print $1}' || true)"
{
    if [[ ! -d "$APP_DIR/.git" ]]; then
        git clone "$REPO_URL" "$APP_DIR"
    else
        echo "Repository already present at $APP_DIR, pulling latest code."
        chown -R root:root "$APP_DIR"
        git -C "$APP_DIR" fetch origin
        git -C "$APP_DIR" reset --hard '@{u}'
    fi
    NEW_SELF="$APP_DIR/scripts/server-install.sh"
    if [[ -z "${KONRYU_INSTALL_REEXEC:-}" && "$(sha256sum "$NEW_SELF" | awk '{print $1}')" != "$SELF_SUM" ]]; then
        echo "Restarting with the updated installer ($NEW_SELF)."
        export KONRYU_INSTALL_REEXEC=1
        exec bash "$NEW_SELF" "$@"
    fi
}

step "2/9 Node.js $NODE_MAJOR"
node_major="$( (node --version 2> /dev/null || true) | sed -n 's/^v\([0-9]*\).*/\1/p')"
if [[ -n "$node_major" && "$node_major" -ge "$NODE_MAJOR" ]]; then
    echo "Node.js already installed: $(node --version)"
else
    curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash -
    apt-get install -y nodejs
    echo "Installed: $(node --version)"
fi

# Settled before the long downloads and builds, so a missing answer stops the install
# before anything has changed. The password is set only on an empty database.
fresh_db=yes
[[ -s "$DB_FILE" ]] && fresh_db=no
PASSWORD="${KONRYU_PASSWORD:-}"
unset KONRYU_PASSWORD
if [[ "$fresh_db" == yes && -z "$PASSWORD" ]]; then
    if [[ ! -t 0 ]]; then
        echo "ERROR: no dashboard password. This install starts with an empty database." >&2
        echo "  Nothing has been changed yet; run it in a terminal to be asked, or re-run with:" >&2
        echo "    sudo KONRYU_PASSWORD='choose-a-long-password' bash $0" >&2
        exit 1
    fi
    echo "This install starts with an empty database; choose the dashboard password."
    while :; do
        read -rsp "Dashboard password (at least 12 characters): " PASSWORD
        echo
        read -rsp "Repeat it: " reply
        echo
        if [[ ${#PASSWORD} -lt 12 ]]; then
            echo "Too short, try again."
        elif [[ "$PASSWORD" != "$reply" ]]; then
            echo "They do not match, try again."
        else
            break
        fi
    done
    unset reply
elif [[ "$fresh_db" == yes && ${#PASSWORD} -lt 12 ]]; then
    echo "ERROR: KONRYU_PASSWORD must be at least 12 characters. Nothing has been changed yet." >&2
    exit 1
fi

PUBLIC_HOST="${KONRYU_PUBLIC_HOST:-$(env_get PUBLIC_HOST)}"
if [[ -z "$PUBLIC_HOST" ]]; then
    guess="$(hostname -I 2> /dev/null | awk '{print $1}' || true)"
    if [[ -t 0 ]]; then
        read -rp "Public host name or IP that encoders and Translators use [$guess]: " PUBLIC_HOST
    fi
    PUBLIC_HOST="${PUBLIC_HOST:-$guess}"
fi
if [[ ! "$PUBLIC_HOST" =~ ^[A-Za-z0-9.:-]+$ ]]; then
    echo "ERROR: public host '$PUBLIC_HOST' is not a host name or IP. Nothing has been changed yet." >&2
    exit 1
fi

step "3/9 MediaMTX $MEDIAMTX_VERSION"
MEDIAMTX_MARKER=/usr/local/bin/.mediamtx-version
if [[ -x /usr/local/bin/mediamtx && -f "$MEDIAMTX_MARKER" && "$(cat "$MEDIAMTX_MARKER")" == "$MEDIAMTX_VERSION" ]]; then
    echo "MediaMTX $MEDIAMTX_VERSION already installed."
else
    curl -fsSL "$MEDIAMTX_URL" -o "$WORK/$MEDIAMTX_FILENAME"
    verify_sha256 "$WORK/$MEDIAMTX_FILENAME" "$MEDIAMTX_SHA256"
    mkdir "$WORK/mediamtx"
    tar -xzf "$WORK/$MEDIAMTX_FILENAME" -C "$WORK/mediamtx" mediamtx
    install -m 755 "$WORK/mediamtx/mediamtx" /usr/local/bin/mediamtx
    echo "$MEDIAMTX_VERSION" > "$MEDIAMTX_MARKER"
    echo "Installed: /usr/local/bin/mediamtx $MEDIAMTX_VERSION"
fi

step "4/9 Service user and directories"
if ! id "$SERVICE_USER" &> /dev/null; then
    useradd --system --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
    echo "Created user: $SERVICE_USER"
fi
# The application tree is root-owned and read-only to the services: root runs code
# from it on every update. The server writes only to the data directory.
chown -R root:root "$APP_DIR"
chmod -R go-w "$APP_DIR"
install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 750 "$DATA_DIR"
install -d -o root -g root -m 755 "$CONF_DIR"

step "5/9 RNNoise plugin (gst-plugins-rs $GST_PLUGINS_RS_TAG)"
if [[ -f "$PLUGIN_MARKER" && "$(cat "$PLUGIN_MARKER")" == "$GST_PLUGINS_RS_TAG" ]] \
    && GST_PLUGIN_PATH="$PLUGIN_DIR" gst-inspect-1.0 audiornnoise > /dev/null 2>&1; then
    echo "audiornnoise ($GST_PLUGINS_RS_TAG) already installed."
else
    apt-get install -y -q cargo cargo-c rustc pkg-config \
        libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev
    # Built as the service user, not root: the build runs code fetched from crates.io.
    install -d -o "$SERVICE_USER" -g "$SERVICE_USER" "$WORK/rs"
    (cd "$WORK/rs" && runuser -u "$SERVICE_USER" -- env HOME="$WORK/rs" CARGO_HOME="$WORK/rs/cargo" bash -c "
        set -euo pipefail
        git clone --quiet --depth 1 --branch '$GST_PLUGINS_RS_TAG' '$GST_PLUGINS_RS_URL' src
        cd src
        cargo cbuild -p gst-plugin-audiofx --release --libdir=lib
    ")
    so="$(find "$WORK/rs/src/target" -path '*release*' -name libgstrsaudiofx.so | head -1)"
    if [[ -z "$so" ]]; then
        echo "ERROR: the build did not produce libgstrsaudiofx.so" >&2
        exit 1
    fi
    install -d -m 755 "$PLUGIN_DIR"
    install -m 644 "$so" "$PLUGIN_DIR/"
    echo "$GST_PLUGINS_RS_TAG" > "$PLUGIN_MARKER"
    echo "Installed: $PLUGIN_DIR/libgstrsaudiofx.so"
fi
# The mixer needs every one of these; fail now rather than at the first Event.
for el in audiornnoise srtsrc srtsink tsdemux mpegtsmux avenc_aac x264enc opusenc opusdec rtspsrc audiomixer level; do
    if ! GST_PLUGIN_PATH="$PLUGIN_DIR" gst-inspect-1.0 "$el" > /dev/null 2>&1; then
        echo "ERROR: GStreamer element '$el' is missing." >&2
        exit 1
    fi
done
echo "GStreamer elements OK ($(gst-inspect-1.0 --version | sed -n 2p))."

step "6/9 Application"
cd "$APP_DIR/server"
# No dependency lifecycle scripts run as root; konryu has no native modules.
npm ci --omit=dev --ignore-scripts
chown -R root:root "$APP_DIR"
chmod -R go-w "$APP_DIR"
echo "Server dependencies installed."

step "7/9 Config"
# Internal secrets (between the services, never typed by anyone) are generated once
# and kept; so are PORT and TRUST_PROXY if edited by hand.
secret() { head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9'; }
MEDIAMTX_PASS="$(env_get MEDIAMTX_PASS)"
MIXER_TOKEN="$(env_get MIXER_TOKEN)"
PORT="$(env_get PORT)"
TRUST_PROXY="$(env_get TRUST_PROXY)"
[[ -n "$MEDIAMTX_PASS" ]] || MEDIAMTX_PASS="$(secret)"
[[ -n "$MIXER_TOKEN" ]] || MIXER_TOKEN="$(secret)"
PORT="${PORT:-${KONRYU_PORT:-8080}}"
TRUST_PROXY="${TRUST_PROXY:-0}"
if [[ ! "$PORT" =~ ^[0-9]+$ ]]; then
    echo "ERROR: PORT in $ENV_FILE must be a number (got '$PORT')." >&2
    exit 1
fi
# Read by systemd as root, for the server and the mixer; it holds secrets, so only root
# can read the file itself.
umask 077
cat > "$ENV_FILE.new" << EOF
# Konryu settings, read by konryu-server and konryu-mixer. Re-run the installer after
# editing, so MediaMTX picks up PUBLIC_HOST and PORT too.
PUBLIC_HOST=$PUBLIC_HOST
PORT=$PORT
# 1 when a reverse proxy on this host terminates HTTPS in front of PORT.
TRUST_PROXY=$TRUST_PROXY
DB_PATH=$DB_FILE
# Between the services only.
MEDIAMTX_USER=konryu
MEDIAMTX_PASS=$MEDIAMTX_PASS
MIXER_TOKEN=$MIXER_TOKEN
EOF
mv "$ENV_FILE.new" "$ENV_FILE"
umask 022
echo "Config: $ENV_FILE"
# MediaMTX config holds no secrets (every publish/read is checked by the server).
sed "s#http://127.0.0.1:8080/internal/mediamtx-auth#http://127.0.0.1:$PORT/internal/mediamtx-auth#" \
    "$APP_DIR/docker/mediamtx.yml" > "$CONF_DIR/mediamtx.yml"
chmod 644 "$CONF_DIR/mediamtx.yml"
echo "Config: $CONF_DIR/mediamtx.yml (refreshed from the repository)"

if [[ "$fresh_db" == yes ]]; then
    # Creates the database as the service user and stores only the password's hash.
    # The password reaches node through the environment, never its command line.
    (cd / && DB_PATH="$DB_FILE" KONRYU_PASSWORD="$PASSWORD" \
        runuser -u "$SERVICE_USER" -- node "$APP_DIR/server/src/setPassword.ts")
else
    echo "Keeping existing database $DB_FILE."
fi
unset PASSWORD

step "8/9 Kernel settings"
# libsrt asks for large UDP buffers; the kernel silently caps them at rmem_max/wmem_max.
cat > /etc/sysctl.d/90-konryu.conf << 'EOF'
net.core.rmem_max = 16777216
net.core.wmem_max = 16777216
EOF
sysctl -q -p /etc/sysctl.d/90-konryu.conf || echo "WARNING: could not apply /etc/sysctl.d/90-konryu.conf" >&2

step "9/9 Systemd"
SANDBOX="NoNewPrivileges=true
PrivateTmp=true
PrivateDevices=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
ProtectClock=true
ProtectHostname=true
RestrictNamespaces=true
RestrictRealtime=true
RestrictSUIDSGID=true
LockPersonality=true
CapabilityBoundingSet=
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallErrorNumber=EPERM"

cat > /etc/systemd/system/konryu-server.service << EOF
[Unit]
Description=Konryu control plane (dashboard, Translator pages, API)
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
User=$SERVICE_USER
Group=$SERVICE_USER
WorkingDirectory=$APP_DIR/server
EnvironmentFile=$ENV_FILE
Environment=NODE_ENV=production
ExecStart=/usr/bin/node src/index.ts
Restart=always
RestartSec=2
UMask=0077
ReadWritePaths=$DATA_DIR
InaccessiblePaths=-$CONF_DIR
$SANDBOX

[Install]
WantedBy=multi-user.target
EOF

# MediaMTX parses traffic from the internet before any key is checked, so it runs as a
# throwaway user that can reach neither the database nor the secrets.
cat > /etc/systemd/system/konryu-mediamtx.service << EOF
[Unit]
Description=Konryu media gateway (MediaMTX)
After=network-online.target konryu-server.service
Wants=network-online.target konryu-server.service
StartLimitIntervalSec=0

[Service]
Type=simple
DynamicUser=yes
Environment=MTX_WEBRTCADDITIONALHOSTS=$PUBLIC_HOST
ExecStart=/usr/local/bin/mediamtx $CONF_DIR/mediamtx.yml
Restart=always
RestartSec=2
LimitNOFILE=1048576
InaccessiblePaths=-$DATA_DIR -$ENV_FILE
MemoryDenyWriteExecute=true
$SANDBOX

[Install]
WantedBy=multi-user.target
EOF

# The mixer demuxes the Sources from the internet, so it also runs as a throwaway user.
# GStreamer keeps its plugin registry in the cache directory.
cat > /etc/systemd/system/konryu-mixer.service << EOF
[Unit]
Description=Konryu mixer (GStreamer Programme and Preview pipelines)
After=network-online.target konryu-mediamtx.service
Wants=network-online.target konryu-mediamtx.service
StartLimitIntervalSec=0

[Service]
Type=simple
DynamicUser=yes
CacheDirectory=konryu-mixer
WorkingDirectory=$APP_DIR/mixer
EnvironmentFile=$ENV_FILE
Environment=PYTHONUNBUFFERED=1
Environment=GST_PLUGIN_PATH=$PLUGIN_DIR
Environment=GST_REGISTRY=/var/cache/konryu-mixer/gst-registry.bin
Environment=HOME=/var/cache/konryu-mixer
ExecStart=/usr/bin/python3 -m konryu_mixer
Restart=always
RestartSec=2
InaccessiblePaths=-$DATA_DIR
$SANDBOX

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable konryu-server.service konryu-mediamtx.service konryu-mixer.service
systemctl restart konryu-server.service
systemctl restart konryu-mediamtx.service
systemctl restart konryu-mixer.service

echo
echo "=============================="
echo " Setup complete"
echo "=============================="
echo "Dashboard: http://$PUBLIC_HOST:$PORT/  (put HTTPS in front: browsers only allow the mic on HTTPS)"
if [[ "$fresh_db" == yes ]]; then
    echo "  Password: the one you gave the installer"
else
    echo "  Password: unchanged (kept existing database)"
fi
echo "  Forgot it? sudo bash $APP_DIR/scripts/server-set-password.sh"
echo "Config: $ENV_FILE, $CONF_DIR/mediamtx.yml"
echo "Data:   $DB_FILE"
echo
echo "Open in the firewall: $PORT/tcp (or your HTTPS proxy), 8890/udp (SRT), 1935/tcp (RTMP),"
echo "  8189/udp and 8189/tcp (WebRTC for Translators)."
echo
echo "Status: systemctl status konryu-server konryu-mediamtx konryu-mixer"
echo "Logs:   journalctl -u konryu-server -u konryu-mediamtx -u konryu-mixer -f"
echo "Update: sudo bash $APP_DIR/scripts/server-install.sh"
