#!/usr/bin/env bash
# Native development dependencies for Ubuntu 26.04 x86_64.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [[ "$(uname -s)" != Linux || "$(uname -m)" != x86_64 ]]; then
    echo 'Development setup currently supports Linux x86_64.' >&2; exit 1
fi
if ! command -v node >/dev/null || [[ "$(node -p 'Number(process.versions.node.split(".")[0])')" -lt 26 ]]; then
    echo 'Install Node.js 26 or newer first, then rerun npm run dev-install.' >&2; exit 1
fi
# These are the same GStreamer packages used by the production installer. sudo may
# prompt; unlike the production installer this creates no services or system config.
sudo apt-get update -q
sudo apt-get install -y -q curl ca-certificates git tar python3 python3-gi \
    gir1.2-gstreamer-1.0 gir1.2-gst-plugins-base-1.0 gstreamer1.0-tools \
    gstreamer1.0-plugins-base gstreamer1.0-plugins-good gstreamer1.0-plugins-bad \
    gstreamer1.0-plugins-ugly gstreamer1.0-libav ffmpeg shellcheck cargo cargo-c rustc pkg-config \
    libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev
npm --prefix "$ROOT/server" ci
# Type check and lint before each commit (.githooks/pre-commit).
git -C "$ROOT" config core.hooksPath .githooks
mkdir -p "$ROOT/.dev/bin" "$ROOT/.dev/gstreamer"
version=v1.21.2
archive="mediamtx_${version}_linux_amd64.tar.gz"
checksum=121be6e00397e473a95d83c75f4fcd3819a6af3b0e1a50889cba43ab4fab6a27
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
if [[ ! -x "$ROOT/.dev/bin/mediamtx" || ! -f "$ROOT/.dev/bin/mediamtx-version" || "$(cat "$ROOT/.dev/bin/mediamtx-version")" != "$version" ]]; then
    curl -fsSL "https://github.com/bluenviron/mediamtx/releases/download/$version/$archive" -o "$work/$archive"
    printf '%s  %s\n' "$checksum" "$work/$archive" | sha256sum -c -
    tar -xzf "$work/$archive" -C "$work" mediamtx
    install -m 755 "$work/mediamtx" "$ROOT/.dev/bin/mediamtx"
    printf '%s\n' "$version" > "$ROOT/.dev/bin/mediamtx-version"
fi
plugin="$ROOT/.dev/gstreamer"
if [[ ! -f "$plugin/version" || "$(cat "$plugin/version")" != 0.15.4 ]] || ! GST_PLUGIN_PATH="$plugin" gst-inspect-1.0 audiornnoise >/dev/null 2>&1; then
    git clone --quiet --depth 1 --branch 0.15.4 https://gitlab.freedesktop.org/gstreamer/gst-plugins-rs.git "$work/gst-plugins-rs"
    (cd "$work/gst-plugins-rs" && cargo cbuild -p gst-plugin-audiofx --release --libdir=lib)
    so="$(find "$work/gst-plugins-rs/target" -path '*release*' -name libgstrsaudiofx.so -print -quit)"
    [[ -n "$so" ]] || { echo 'RNNoise plugin build produced no library.' >&2; exit 1; }
    install -m 644 "$so" "$plugin/libgstrsaudiofx.so"
    echo 0.15.4 > "$plugin/version"
fi
GST_PLUGIN_PATH="$plugin" gst-inspect-1.0 audiornnoise >/dev/null
echo 'Setup complete. Run npm run dev.'
