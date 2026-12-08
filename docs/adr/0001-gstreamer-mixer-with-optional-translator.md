# A long-running GStreamer mixer, with the Translator as an optional input

A Programme must never stop or glitch when a Translator joins, drops or rejoins. Bunryu's removed translation output used one FFmpeg process per output with the translator as an `amix` input. When the translator's feed stalled or reconnected, it disturbed timestamps and forced the process to restart, which interrupted the output. So konryu mixes in a long-running GStreamer pipeline that runs on the Source's clock. Translator audio is an input that can be added and removed while the pipeline runs: `audiomixer` fills silence while the Translator is absent, and ducking, auto-gain and noise suppression are element properties changed in place, so live changes to the Audio settings never restart anything. The pipeline is built and controlled from Python with PyGObject. The processing elements are compiled plugins, so Python only glues them together and runs the 50 ms control loop.

## Considered Options

- **FFmpeg with `amix`** (bunryu's approach): rejected because the Translator is a hard input, so its drops disturb the process.
- **FFmpeg fed by a separate program that writes continuous PCM, filled with silence while the Translator is absent:** rejected. The pipe follows the system clock while the Source follows its own timestamps, so the translation drifts over a long Event. Fixing that means writing our own mixer with clock handling, which is what GStreamer already provides.
- **Rust (`gstreamer-rs`) instead of Python:** viable and somewhat sturdier, but slower to write. Python has the most GStreamer examples, and it can use every plugin Rust can.

## Consequences

- There is one pipeline per Room, so a fault in one language cannot take down the others. Each Event also has its own preview pipeline.
- When the Source drops, the Room pipeline keeps running. The Source reader reconnects on its own and the live mixer keeps producing audio, so the Programme carries only the Translator's voice, with no video, until the Source returns. It then picks the Source back up with no restart. We tested this against MediaMTX 1.21. There is no slate image, because video is copied through unchanged to keep CPU use low.
- GStreamer and `gst-plugins-rs` (for `audiornnoise`) are pinned in one Docker image, because distro packages are often old.
- `mpegtsmux` writes its stream table once, from the streams that have formats when data first flows. A gate therefore holds buffers at the muxer until every expected stream has its format. Without it, a Programme or Preview could be published without video.
- Measured cost: about 12% of one core per Room, mostly the 256 kbps AAC encode, plus about 0.3 core for each Event's Preview encode. 20 Rooms fit on 4 cores.
