# Konryu mixer: Python + GStreamer 1.28, with RNNoise (audiornnoise) built from gst-plugins-rs.
# Ubuntu does not package gst-plugins-rs, so only the audiofx plugin is built here and pinned.

FROM ubuntu:26.04 AS rsbuild
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates git cargo cargo-c rustc pkg-config \
        libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev \
    && rm -rf /var/lib/apt/lists/*
ARG GST_PLUGINS_RS_TAG=0.15.4
RUN git clone --depth 1 --branch ${GST_PLUGINS_RS_TAG} \
        https://gitlab.freedesktop.org/gstreamer/gst-plugins-rs.git /src
WORKDIR /src
RUN cargo cbuild -p gst-plugin-audiofx --release --libdir=lib \
    && mkdir -p /out && cp target/*/release/libgstrsaudiofx.so /out/ 2>/dev/null \
    || cp target/release/libgstrsaudiofx.so /out/

FROM ubuntu:26.04
RUN apt-get update && apt-get install -y --no-install-recommends \
        python3 python3-gi gir1.2-gstreamer-1.0 gir1.2-gst-plugins-base-1.0 \
        gstreamer1.0-tools gstreamer1.0-plugins-base gstreamer1.0-plugins-good \
        gstreamer1.0-plugins-bad gstreamer1.0-plugins-ugly gstreamer1.0-libav \
    && rm -rf /var/lib/apt/lists/*
COPY --from=rsbuild /out/libgstrsaudiofx.so /usr/lib/x86_64-linux-gnu/gstreamer-1.0/
RUN gst-inspect-1.0 audiornnoise >/dev/null && gst-inspect-1.0 srtsrc >/dev/null \
    && gst-inspect-1.0 avenc_aac >/dev/null && gst-inspect-1.0 x264enc >/dev/null
WORKDIR /app
COPY konryu_mixer /app/konryu_mixer
ENV PYTHONUNBUFFERED=1
EXPOSE 9000
CMD ["python3", "-m", "konryu_mixer"]
