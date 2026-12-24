# Konryu

Live human translation mixed into a broadcast. An **Event** takes one **Source** (SRT or RTMP). Each language **Room** gets **Translators**, who join from a browser link, watch a low-latency **Preview** and speak. Konryu applies auto-gain and noise suppression to the on-air Translator's voice, ducks the Source under it, and sends each Room's **Programme** (Source video plus mixed audio) to its SRT/RTMP **Destinations**.

Terms are defined in [GLOSSARY.md](GLOSSARY.md). Architecture decisions are in [docs/adr](docs/adr).

## How it fits together

```
encoder ──SRT/RTMP──► MediaMTX ◄──WHIP── Translator browser (voice)
                        │   └────WHEP──► Translator browser (360p Preview)
                        ▼
                 mixer (Python + GStreamer)
                 one pipeline per Room:  Source video (copied) ─────────────┐
                                         Source audio ─ duck ─┐             ├► Programme ─► MediaMTX ─forward─► Destinations
                 Translator voice ─ auto-gain ─ RNNoise ─ delay ─ mix ─ AAC ┘
                 one pipeline per Event: Preview (360p H.264, no B-frames, Opus)
                        ▲
                 server (TypeScript): dashboard, Translator page, auth, reconcile loop
```

- **mediamtx**: the media gateway. It handles Source ingest, WebRTC for Translators, native forwarding to Destinations, and HLS for the Producer to listen to a Programme.
- **mixer** (`mixer/`): long-running GStreamer pipelines. A Translator joining, dropping or rejoining only adds or removes an input; it never restarts the Programme. Audio settings change live, as smooth fades.
- **server** (`server/`): the Producer dashboard, Translator pages, SQLite storage, and a reconcile loop. Every second it sends the desired state to the mixer and the Destination lists to MediaMTX.

## Run it

### Native install (production)

Ubuntu 26.04 on x86_64. The installer sets up three systemd services:

| Service | What it runs |
|---|---|
| `konryu-server` | The dashboard, Translator pages and API: `node /opt/konryu/server/src/index.ts`, as user `konryu`. |
| `konryu-mediamtx` | `/usr/local/bin/mediamtx /etc/konryu/mediamtx.yml`, as a throwaway user with no access to the database or secrets. |
| `konryu-mixer` | `python3 -m konryu_mixer`, the GStreamer pipelines, also as a throwaway user. |

```sh
sudo apt-get update -q && sudo apt-get install -y -q git
sudo git clone https://github.com/live-miracles/konryu /opt/konryu
sudo bash /opt/konryu/scripts/server-install.sh
```

It installs:
- GStreamer from Ubuntu's packages
- Node.js 26 from NodeSource
- the pinned MediaMTX release, with its checksum checked
- the RNNoise plugin, built from gst-plugins-rs into `/usr/local/lib/konryu/gstreamer-1.0` (only the mixer loads it). The first build takes a few minutes.

A fresh install asks for:
- **The dashboard password** (12+ characters). Only its hash is stored.
- **The public host name or IP**, which encoders and Translators use.

For an unattended install, pass them on the command line: `sudo KONRYU_PASSWORD='…' KONRYU_PUBLIC_HOST=konryu.example.org bash …`. Add `KONRYU_PORT=8090` if something else, such as bunryu, already uses port 8080.

The installer generates the secrets that the services use between themselves. All settings live in `/etc/konryu/konryu.env`, and the database is `/var/lib/konryu/konryu.sqlite`.

| Task | Command |
|---|---|
| Update (pulls the code, keeps the database and settings) | `sudo bash /opt/konryu/scripts/server-install.sh` |
| Stop | `sudo bash /opt/konryu/scripts/server-down.sh` |
| New password | `sudo bash /opt/konryu/scripts/server-set-password.sh` |
| Logs | `journalctl -u konryu-server -u konryu-mediamtx -u konryu-mixer -f` |

After editing `konryu.env`, re-run the installer so that MediaMTX picks up `PUBLIC_HOST` and `PORT` too.

### Docker (testing)

```sh
cp .env.example .env       # set PUBLIC_HOST, MEDIA_PASSWORD, MIXER_TOKEN, KONRYU_PASSWORD
docker compose up -d --build
```

Open `http://<host>:8080` and log in with `KONRYU_PASSWORD`. The first mixer image build compiles the RNNoise plugin and takes a few minutes. To change the password later:

```sh
docker compose exec server node src/setPassword.ts
```

### Ports to open

| Port | For |
|---|---|
| 8080/tcp | Dashboard and Translator pages. **Put HTTPS in front of it**: browsers only allow the microphone on HTTPS or localhost. Set `TRUST_PROXY=1` when the proxy runs on the same host. |
| 8890/udp | SRT Source ingest |
| 1935/tcp | RTMP Source ingest |
| 8189/udp and 8189/tcp | WebRTC media for Translators |

Everything else (MediaMTX API, RTSP, WebRTC signalling, HLS, mixer API) listens on localhost only.

## Using it

1. **Create an Event.** Choose **Auto-start** to go live as soon as the Source arrives. Otherwise press **Go live** yourself; konryu then waits for the Source if it isn't there yet.
2. **Point the encoder** at the Event's SRT address, or its RTMP server and stream key. Use H.264 video with AAC audio.
3. **Add a Room per language** and send each Room's **Translator link** to its Translators.
   - Translators need headphones.
   - The browser's own noise suppression, echo cancellation and auto-gain are switched off: konryu does auto-gain and then RNNoise on the server, so quiet voices aren't cut.
4. **Add Destinations** to each Room: RTMP (server URL plus stream key) or SRT. You can add, remove or switch them off while live without disturbing the others.
5. **While live:**
   - Adjust any Room's Audio settings (duck level, fades, delay, auto-gain range and so on); changes apply at once.
   - Put a Translator on-air.
   - Listen to a Programme, and chat with a Room.

### On-air rules

- The first Translator heard in an empty Room goes on-air by themselves. Anyone who joins after them is on standby.
- A standby Translator presses **Take** for a Handover, a crossfade of about 300 ms. The Producer can also put a Translator on-air.
- If the on-air Translator drops, the Source fades back up to full level.
  - They keep on-air for 30 s, so if they reconnect they're back on-air without pressing anything. Reloading the page resumes the same session.
  - After 30 s their session ends. If exactly one other Translator is being heard, that Translator goes on-air; with more than one, someone must press Take.
- **Hold to cough** (or hold M) mutes the on-air Translator without triggering a Handover.

### Source levels in a Programme

| Situation | Source level (default) |
|---|---|
| No one on-air | 0 dB |
| On-air Translator silent | −6 dB (restore level) |
| On-air Translator speaking | −24 dB (duck level) |

These, and the auto-gain behaviour, are ported from the vMix `translator.vb` and `auto-gain.vb` scripts.

## Develop

On Ubuntu 26.04 x86_64, install Node.js 26 or newer, then run from the
repository root:

```sh
npm run dev-install  # installs system packages with sudo; builds RNNoise locally
npm run dev
```

Open `http://localhost:8090`. On a fresh development database the password is
`konryu-dev-password`; set `KONRYU_PASSWORD` before the first run to choose a
different password. The password is retained in `.dev/konryu.sqlite` on later
runs. Downloaded MediaMTX, the RNNoise plugin, and the database live in `.dev/`.
The setup creates no systemd services. The server watches for changes; Ctrl-C
stops the server, mixer and MediaMTX. Restart after changes to the mixer.

Set `PORT=8091 npm run dev` to choose another dashboard port. The gateway also uses
1935/tcp, 8890/udp, 8189/tcp and 8189/udp, plus local ports 8554, 8888,
8889, 9000 and 9997; stop conflicting services first. The dashboard binds to
localhost by default. For testing from other devices, set `BIND=0.0.0.0` and
`PUBLIC_HOST` to this machine's reachable host or IP, and use HTTPS for remote
browser microphone access. The media ingest and WebRTC ports listen on all
interfaces even when the dashboard binds to localhost.

Run the automated checks from the repository root. CI runs the same ones on each
pull request and on each push to `main`.

```sh
npm --prefix server install
npm test            # server, and the mixer's audio logic (no GStreamer needed)
npm run typecheck   # server and browser scripts
npm run lint        # oxlint and ShellCheck
npm run ui-check    # the pages in headless Chrome; needs Chrome or Chromium
npm run media-check  # real MediaMTX and mixer, fed by ffmpeg; needs dev-install
```

`npm run dev-install` also turns on a pre-commit hook (`.githooks/pre-commit`)
that runs the type check and lint. `media-check` publishes a test Source and
Translator voices and checks the Preview, the Programme, ducking, Handover and a
Destination. It does not cover the browser's WebRTC connection.

The mixer's audio logic (`mixer/konryu_mixer/audio_logic.py`) is pure Python and unit-tested. The Audio settings schema (`shared/audio-settings.json`) drives the dashboard sliders, and a test checks it against the mixer's defaults.

## Known limits

- **Changes that briefly interrupt:**
  - Changing the Translator delay while live makes the Translator's voice skip or repeat for a moment.
  - Switching noise suppression on or off takes effect when a Translator next connects.
  - Changing the audio bitrate restarts the Rooms, so their Programmes stop for a moment.
- **Source drop:** if the Source drops, the Programme continues with only the Translator's voice and no video, then picks the Source up again when it returns. There is no slate image.
- **AAC encoder:** Programme audio uses FFmpeg's AAC encoder, because the higher-quality FDK AAC encoder is not in Ubuntu's packages.
