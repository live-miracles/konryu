"""GStreamer pipelines: one per Room (the Programme) and one per Event (the Preview).

A Room pipeline runs for as long as its Source does. Translators are optional inputs
added and removed while it runs; the Source's audio pad keeps `audiomixer` producing, so
a Translator joining, dropping or rejoining never interrupts the Programme. The Source
video is copied through untouched; only audio is decoded, mixed and re-encoded.

All methods must run on the GLib main loop thread.
"""

from __future__ import annotations

import logging
import re
import threading
from dataclasses import dataclass
from typing import Callable

import gi

gi.require_version("Gst", "1.0")
from gi.repository import GLib, Gst  # noqa: E402

from .audio_logic import (  # noqa: E402
    SILENT_DB, AudioSettings, AutoGain, DuckController, Handover, db_to_amp,
)

log = logging.getLogger("konryu.mixer")

SRT_LATENCY_MS = 120


@dataclass(frozen=True)
class MediaServer:
    """Where MediaMTX is, and the internal credentials the mixer uses there."""

    host: str
    srt_port: int = 8890
    rtsp_port: int = 8554
    user: str = ""
    password: str = ""

    def srt_uri(self, mode: str, path: str) -> str:
        # MediaMTX streamid syntax: action:path:user:pass
        sid = f"{mode}:{path}"
        if self.user:
            sid += f":{self.user}:{self.password}"
        return (f"srt://{self.host}:{self.srt_port}?mode=caller&latency={SRT_LATENCY_MS}"
                f"&streamid={sid}")

    def rtsp_uri(self, path: str) -> str:
        return f"rtsp://{self.host}:{self.rtsp_port}/{path}"


def _make(factory: str, name: str | None = None, construct: dict | None = None,
          **props) -> Gst.Element:
    if construct:
        keys = list(construct)
        el = Gst.ElementFactory.make_with_properties(factory, keys, [construct[k] for k in keys])
        if el is not None and name:
            el.set_name(name)
    else:
        el = Gst.ElementFactory.make(factory, name)
    if el is None:
        raise RuntimeError(f"GStreamer element {factory!r} is not installed")
    for k, v in props.items():
        el.set_property(k.replace("_", "-"), v)
    return el


def _link(*els: Gst.Element) -> None:
    for a, b in zip(els, els[1:]):
        if not a.link(b):
            raise RuntimeError(f"cannot link {a.get_name()} -> {b.get_name()}")


_PEAK_RE = re.compile(r"peak=\([^)]*\)<\s*([^>]*)>")


def _peak_db(structure: Gst.Structure) -> float | None:
    """Loudest channel peak in dBFS. PyGObject cannot read GValueArray fields, so the
    structure's string form is parsed instead."""
    m = _PEAK_RE.search(structure.to_string())
    if not m:
        return None
    values = []
    for part in m.group(1).split(","):
        part = part.strip().removeprefix("(double)")
        try:
            values.append(float(part))
        except ValueError:
            pass
    return max(values) if values else None


class _MuxGate:
    """Holds buffers at the muxer until every stream it will carry has its format.

    mpegtsmux writes its stream table once, from the streams that have caps when data
    starts. The Room's live audiomixer produces audio at once, before the Source's video
    has arrived, so without this gate the Programme would be published without video.
    Caps events pass the gate; only buffers wait. Pads released before opening (an
    audio-only Source) stop being waited for.
    """

    def __init__(self) -> None:
        self.pads: dict[Gst.Pad, int] = {}
        self.with_caps: set[Gst.Pad] = set()
        self.open = False
        self._lock = threading.Lock()

    def add(self, pad: Gst.Pad) -> None:
        block = Gst.PadProbeType.BLOCK | Gst.PadProbeType.BUFFER | Gst.PadProbeType.BUFFER_LIST
        self.pads[pad] = pad.add_probe(block, lambda *_: Gst.PadProbeReturn.OK)
        pad.add_probe(Gst.PadProbeType.EVENT_DOWNSTREAM, self._on_event)

    def discard(self, pad: Gst.Pad) -> None:
        with self._lock:
            probe = self.pads.pop(pad, None)
        if probe is not None:
            pad.remove_probe(probe)
        self._maybe_open()

    def _on_event(self, pad, info) -> Gst.PadProbeReturn:
        # The probe runs before the pad stores the caps, so has_current_caps() would race;
        # record the caps event itself instead.
        if info.get_event().type == Gst.EventType.CAPS:
            with self._lock:
                self.with_caps.add(pad)
            GLib.idle_add(self._maybe_open)
        return Gst.PadProbeReturn.OK

    def _maybe_open(self) -> bool:
        with self._lock:
            if self.open or not all(p in self.with_caps for p in self.pads):
                return False
            self.open = True
            pads, self.pads = self.pads, {}
        for pad, probe in pads.items():
            pad.remove_probe(probe)
        return False


class _Base:
    """Pipeline lifecycle shared by Room and Preview pipelines."""

    def __init__(self, name: str, on_failed: Callable[[str], None]) -> None:
        self.name = name
        self.pipeline = Gst.Pipeline.new(name)
        self.on_failed = on_failed
        self.state = "starting"
        self.error: str | None = None
        bus = self.pipeline.get_bus()
        bus.add_signal_watch()
        self._bus_id = bus.connect("message", self._on_message)

    def start(self) -> None:
        if self.pipeline.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
            self._fail("could not start")

    def stop(self) -> None:
        bus = self.pipeline.get_bus()
        bus.disconnect(self._bus_id)
        bus.remove_signal_watch()
        self.pipeline.set_state(Gst.State.NULL)
        self.state = "stopped"

    def _fail(self, error: str) -> None:
        if self.state in ("failed", "stopped"):
            return
        self.state = "failed"
        self.error = error
        log.warning("%s failed: %s", self.name, error)
        self.on_failed(error)

    def _on_message(self, _bus, msg: Gst.Message) -> None:
        t = msg.type
        if t == Gst.MessageType.ERROR:
            err, _dbg = msg.parse_error()
            if not self._handle_element_error(msg.src, err.message):
                self._fail(f"{msg.src.get_name()}: {err.message}")
        elif t == Gst.MessageType.EOS:
            self._fail("source ended")
        elif t == Gst.MessageType.ELEMENT:
            s = msg.get_structure()
            if s is not None and s.get_name() == "level":
                self._on_level(msg.src, s)
        elif t == Gst.MessageType.STATE_CHANGED and msg.src == self.pipeline:
            _old, new, _pending = msg.parse_state_changed()
            if new == Gst.State.PLAYING and self.state == "starting":
                self.state = "running"

    def _handle_element_error(self, src: Gst.Object, message: str) -> bool:
        return False

    def _on_level(self, src: Gst.Object, s: Gst.Structure) -> None:
        pass


class _TranslatorInput:
    """One Translator's voice: auto-gain, noise suppression, meter, handover fade."""

    def __init__(self, room: "RoomPipeline", tid: str, path: str) -> None:
        self.tid = tid
        self.room = room
        self.peak_db: float | None = None  # latest meter reading (post auto-gain and NS)
        self.peak_at_ms = -1e18
        # A Translator who reconnects keeps the gain auto-gain had reached for them.
        self.autogain = AutoGain(room.settings, room.remembered_gain.get(tid))
        self.bin = Gst.Bin.new(f"tr-{tid}")
        server = room.server
        src = _make("rtspsrc", location=server.rtsp_uri(path), protocols="tcp", latency=60)
        if server.user:
            src.set_property("user-id", server.user)
            src.set_property("user-pw", server.password)
        self.depay = _make("rtpopusdepay")
        dec = _make("opusdec", plc=True)
        conv = _make("audioconvert")
        res = _make("audioresample")
        mono = _make("capsfilter", caps=Gst.Caps.from_string(
            "audio/x-raw,format=F32LE,rate=48000,channels=1"))
        self.gain = _make("volume", name=f"gain-{tid}")
        chain = [self.depay, dec, conv, res, mono, self.gain]
        if room.settings.noise_suppression:
            chain.append(_make("audiornnoise"))
        self.level = _make("level", name=f"lvl-{tid}", interval=50_000_000, post_messages=True)
        self.fade = _make("volume", name=f"fade-{tid}", volume=0.0)
        conv2 = _make("audioconvert")
        stereo = _make("capsfilter", caps=Gst.Caps.from_string(
            "audio/x-raw,format=F32LE,rate=48000,channels=2"))
        # Holds the translator delay (pad offset on the mixer) plus jitter.
        q = _make("queue", max_size_time=4 * Gst.SECOND, max_size_buffers=0, max_size_bytes=0)
        chain += [self.level, self.fade, conv2, stereo, q]
        for el in [src, *chain]:
            self.bin.add(el)
        _link(*chain)
        src.connect("pad-added", self._on_src_pad)
        ghost = Gst.GhostPad.new("src", q.get_static_pad("src"))
        self.bin.add_pad(ghost)
        ghost.add_probe(Gst.PadProbeType.EVENT_DOWNSTREAM, self._drop_eos)

    def _on_src_pad(self, _src, pad: Gst.Pad) -> None:
        caps = pad.get_current_caps() or pad.query_caps(None)
        st = caps.get_structure(0)
        if st.get_string("encoding-name") != "OPUS":
            return
        sink = self.depay.get_static_pad("sink")
        if not sink.is_linked():
            pad.link(sink)

    def _drop_eos(self, _pad, info) -> Gst.PadProbeReturn:
        # A Translator leaving must not end the mix: drop their EOS and remove them.
        if info.get_event().type == Gst.EventType.EOS:
            GLib.idle_add(self.room.remove_translator, self.tid)
            return Gst.PadProbeReturn.DROP
        return Gst.PadProbeReturn.OK

    def attach(self, mixer: Gst.Element, delay_ms: int) -> None:
        self.room.pipeline.add(self.bin)
        self.mix_pad = mixer.request_pad_simple("sink_%u")
        self.mix_pad.set_offset(delay_ms * Gst.MSECOND)
        self.bin.get_static_pad("src").link(self.mix_pad)
        self.bin.sync_state_with_parent()

    def detach(self, mixer: Gst.Element) -> None:
        self.bin.set_state(Gst.State.NULL)
        src = self.bin.get_static_pad("src")
        if src.is_linked():
            src.unlink(self.mix_pad)
        mixer.release_request_pad(self.mix_pad)
        self.room.pipeline.remove(self.bin)


class RoomPipeline(_Base):
    """Source + on-air Translator → Programme, published back to MediaMTX."""

    CONTROL_MS = 20

    def __init__(self, room_id: str, server: MediaServer, source_path: str,
                 programme_path: str, audio_bitrate: int, settings: AudioSettings,
                 on_failed: Callable[[str], None]) -> None:
        super().__init__(f"room-{room_id}", on_failed)
        self.room_id = room_id
        self.server = server
        self.settings = settings
        self.translators: dict[str, _TranslatorInput] = {}
        self.remembered_gain: dict[str, int] = {}
        self.duck = DuckController(settings)
        self.handover = Handover(settings)
        self.on_air: str | None = None
        self.muted: set[str] = set()
        self.programme_peak_db: float | None = None
        self.source_gain_db = settings.no_translator_db
        self._have_audio = False
        self._have_video = False

        p = self.pipeline
        self.src = _make("srtsrc", uri=server.srt_uri("read", source_path), wait_for_connection=False)
        self.demux = _make("tsdemux", latency=200)
        self.mixer = _make("audiomixer", name="mix", latency=40 * Gst.MSECOND,
                           ignore_inactive_pads=True, construct={"force-live": True})
        self.source_volume = _make("volume", name="source-gain",
                                   volume=db_to_amp(self.source_gain_db))
        mix_caps = _make("capsfilter", caps=Gst.Caps.from_string(
            "audio/x-raw,format=F32LE,rate=48000,channels=2"))
        self.prog_level = _make("level", name="prog-level", interval=100_000_000,
                                post_messages=True)
        aconv = _make("audioconvert")
        self.aenc = _make("avenc_aac", bitrate=audio_bitrate)
        aparse = _make("aacparse")
        aq = _make("queue", max_size_time=3 * Gst.SECOND, max_size_buffers=0, max_size_bytes=0)
        self.mux = _make("mpegtsmux", alignment=7, latency=200 * Gst.MSECOND)
        sink = _make("srtsink", uri=server.srt_uri("publish", programme_path),
                     wait_for_connection=False, sync=False)
        for el in (self.src, self.demux, self.mixer, self.source_volume, mix_caps,
                   self.prog_level, aconv, self.aenc, aparse, aq, self.mux, sink):
            p.add(el)
        _link(self.src, self.demux)
        _link(self.mixer, mix_caps, self.prog_level, aconv, self.aenc, aparse, aq, self.mux, sink)
        # mpegtsmux announces only the streams whose pads exist when data first flows, so
        # the video pad is requested now (after audio, which would otherwise take it) and
        # linked once the Source's video appears.
        self.mux_video = self.mux.request_pad_simple("sink_%d")
        self.gate = _MuxGate()
        self.gate.add(self.mux_video)
        self.gate.add(aq.get_static_pad("src").get_peer())
        self.demux.connect("pad-added", self._on_demux_pad)
        self.demux.connect("no-more-pads", self._on_no_more_pads)
        self._timer = GLib.timeout_add(self.CONTROL_MS, self._control_tick)

    # ---- Source ------------------------------------------------------------------

    def _on_demux_pad(self, _demux, pad: Gst.Pad) -> None:
        caps = pad.get_current_caps() or pad.query_caps(None)
        kind = caps.get_structure(0).get_name()
        if kind.startswith("video/") and not self._have_video:
            parser = {"video/x-h264": "h264parse", "video/x-h265": "h265parse"}.get(kind)
            if parser is None:
                self._fail(f"unsupported Source video codec {kind}")
                return
            self._have_video = True
            q = _make("queue", max_size_time=4 * Gst.SECOND, max_size_buffers=0,
                      max_size_bytes=0)
            parse = _make(parser, config_interval=-1)
            self._add_and_link_from(pad, [q, parse], self.mux_video)
        elif kind.startswith("audio/") and not self._have_audio:
            self._have_audio = True
            q = _make("queue", max_size_time=2 * Gst.SECOND, max_size_buffers=0,
                      max_size_bytes=0)
            dec = _make("decodebin")
            self.pipeline.add(q)
            self.pipeline.add(dec)
            q.sync_state_with_parent()
            dec.sync_state_with_parent()
            pad.link(q.get_static_pad("sink"))
            q.link(dec)
            dec.connect("pad-added", self._on_source_audio_decoded)

    def _on_no_more_pads(self, _demux) -> None:
        if not self._have_video:
            self.gate.discard(self.mux_video)
            self.mux.release_request_pad(self.mux_video)  # audio-only Source
        if not self._have_audio:
            self._fail("Source has no audio")

    def _on_source_audio_decoded(self, _dec, pad: Gst.Pad) -> None:
        conv = _make("audioconvert")
        res = _make("audioresample")
        caps = _make("capsfilter", caps=Gst.Caps.from_string(
            "audio/x-raw,format=F32LE,rate=48000,channels=2"))
        self._add_and_link_from(pad, [conv, res, caps, self.source_volume], self.mixer,
                                already_added={self.source_volume})

    def _add_and_link_from(self, pad: Gst.Pad, els: list[Gst.Element],
                           target: Gst.Element | Gst.Pad, already_added: set | None = None) -> None:
        for el in els:
            if not already_added or el not in already_added:
                self.pipeline.add(el)
        if isinstance(target, Gst.Pad):
            _link(*els)
            if els[-1].get_static_pad("src").link(target) != Gst.PadLinkReturn.OK:
                raise RuntimeError(f"cannot link {els[-1].get_name()} to {target.get_name()}")
        else:
            _link(*els, target)  # requests a sink pad on the mixer
        for el in reversed(els):
            el.sync_state_with_parent()
        pad.link(els[0].get_static_pad("sink"))

    # ---- Translators ---------------------------------------------------------------

    def sync_translators(self, translators: dict[str, str], on_air: str | None,
                         muted: set[str]) -> None:
        """translators: id → MediaMTX path of their voice."""
        for tid in list(self.translators):
            if tid not in translators:
                self.remove_translator(tid)
        for tid, path in translators.items():
            if tid not in self.translators:
                try:
                    tin = _TranslatorInput(self, tid, path)
                    tin.attach(self.mixer, self.settings.translator_delay_ms)
                    self.translators[tid] = tin
                    log.info("%s: translator %s joined", self.name, tid)
                except Exception as e:  # a bad Translator must never stop the Room
                    log.warning("%s: translator %s could not join: %s", self.name, tid, e)
        for tid in list(self.remembered_gain):
            if tid not in translators and len(self.remembered_gain) > 200:
                del self.remembered_gain[tid]
        self.on_air = on_air if on_air in self.translators else None
        self.muted = set(muted)
        self.handover.sync(self._now_ms(), list(self.translators), self.on_air)

    def remove_translator(self, tid: str) -> bool:
        tin = self.translators.pop(tid, None)
        if tin is not None:
            self.remembered_gain[tid] = tin.autogain.gain_db
            tin.detach(self.mixer)
            log.info("%s: translator %s left", self.name, tid)
            if self.on_air == tid:
                self.on_air = None
            self.handover.sync(self._now_ms(), list(self.translators), self.on_air)
        return False  # also used as a one-shot GLib idle callback

    def _translator_of(self, obj: Gst.Object) -> str | None:
        while obj is not None:
            name = obj.get_name()
            if isinstance(obj, Gst.Bin) and name.startswith("tr-"):
                return name[3:]
            obj = obj.get_parent()
        return None

    def _handle_element_error(self, src: Gst.Object, message: str) -> bool:
        tid = self._translator_of(src)
        if tid is None:
            return False
        log.warning("%s: translator %s error: %s", self.name, tid, message)
        GLib.idle_add(self.remove_translator, tid)
        return True

    # ---- Audio settings ----------------------------------------------------------

    def set_settings(self, settings: AudioSettings) -> None:
        old = self.settings
        self.settings = settings
        now = self._now_ms()
        self.duck.set_settings(now, settings)
        self.handover.settings = settings
        for tin in self.translators.values():
            tin.autogain.set_settings(settings)
            if settings.translator_delay_ms != old.translator_delay_ms:
                tin.mix_pad.set_offset(settings.translator_delay_ms * Gst.MSECOND)

    # ---- Control loop ------------------------------------------------------------

    def _now_ms(self) -> float:
        return GLib.get_monotonic_time() / 1000

    def _on_level(self, src: Gst.Object, s: Gst.Structure) -> None:
        peak = _peak_db(s)
        if src is self.prog_level:
            self.programme_peak_db = peak
            return
        tid = self._translator_of(src)
        tin = self.translators.get(tid) if tid else None
        if tin is None or peak is None:
            return
        # Each 50 ms meter reading is one loop of the vMix auto-gain script.
        now = self._now_ms()
        tin.peak_db = peak
        tin.peak_at_ms = now
        gain = tin.autogain.tick(now, peak, tin.tid in self.muted)
        tin.gain.set_property("volume", db_to_amp(gain))

    def _fresh_peak(self, tin: "_TranslatorInput", now: float) -> float | None:
        return tin.peak_db if now - tin.peak_at_ms < 150 else None

    def _control_tick(self) -> bool:
        """Every 20 ms: ducking decision and smooth fades of Source and Translators."""
        if self.state == "stopped":
            return False
        now = self._now_ms()
        on_air = self.translators.get(self.on_air) if self.on_air else None
        voice = self._fresh_peak(on_air, now) if on_air is not None else None
        self.source_gain_db = self.duck.tick(
            now, on_air is not None, voice, muted=self.on_air in self.muted)
        self.source_volume.set_property("volume", db_to_amp(self.source_gain_db))
        for tid, g in self.handover.gains(now).items():
            tin = self.translators.get(tid)
            if tin is not None:
                amp = 0.0 if tid in self.muted else db_to_amp(g)
                tin.fade.set_property("volume", amp)
        return True

    def stop(self) -> None:
        self.state = "stopped"
        GLib.source_remove(self._timer)
        super().stop()

    def status(self) -> dict:
        return {
            "state": self.state,
            "error": self.error,
            "source_gain_db": round(self.source_gain_db, 1),
            "duck_state": self.duck.state,
            "programme_peak_db": _round(self.programme_peak_db),
            "on_air": self.on_air,
            "translators": {
                tid: {
                    "gain_db": tin.autogain.gain_db,
                    "peak_db": _round(self._fresh_peak(tin, self._now_ms())),
                    "muted": tid in self.muted,
                } for tid, tin in self.translators.items()
            },
        }


def _round(v: float | None) -> float | None:
    return None if v is None else round(max(v, SILENT_DB), 1)


class PreviewPipeline(_Base):
    """The Event's 360p Preview for Translators: H.264 without B-frames, Opus audio."""

    def __init__(self, event_id: str, server: MediaServer, source_path: str,
                 preview_path: str, on_failed: Callable[[str], None]) -> None:
        super().__init__(f"preview-{event_id}", on_failed)
        p = self.pipeline
        src = _make("srtsrc", uri=server.srt_uri("read", source_path), wait_for_connection=False)
        self.demux = _make("tsdemux", latency=200)
        self.mux = _make("mpegtsmux", alignment=7, latency=200 * Gst.MSECOND)
        sink = _make("srtsink", uri=server.srt_uri("publish", preview_path),
                     wait_for_connection=False, sync=False)
        for el in (src, self.demux, self.mux, sink):
            p.add(el)
        _link(src, self.demux)
        _link(self.mux, sink)
        self._linked: set[str] = set()
        # Both muxer pads exist before data flows so the Preview announces both streams.
        self.mux_pads = {m: self.mux.request_pad_simple("sink_%d") for m in ("video", "audio")}
        self.gate = _MuxGate()
        for mpad in self.mux_pads.values():
            self.gate.add(mpad)
        self.demux.connect("pad-added", self._on_demux_pad)
        self.demux.connect("no-more-pads", self._on_no_more_pads)

    def _on_demux_pad(self, _demux, pad: Gst.Pad) -> None:
        kind = (pad.get_current_caps() or pad.query_caps(None)).get_structure(0).get_name()
        media = "video" if kind.startswith("video/") else "audio" if kind.startswith("audio/") else None
        if media is None or media in self._linked:
            return
        self._linked.add(media)
        q = _make("queue", max_size_time=2 * Gst.SECOND, max_size_buffers=0, max_size_bytes=0,
                  leaky=2)
        dec = _make("decodebin")
        self.pipeline.add(q)
        self.pipeline.add(dec)
        q.link(dec)
        q.sync_state_with_parent()
        dec.sync_state_with_parent()
        pad.link(q.get_static_pad("sink"))
        dec.connect("pad-added", self._on_decoded, media)

    def _on_no_more_pads(self, _demux) -> None:
        for media, mpad in self.mux_pads.items():
            if media not in self._linked:
                self.gate.discard(mpad)
                self.mux.release_request_pad(mpad)

    def _on_decoded(self, _dec, pad: Gst.Pad, media: str) -> None:
        if media == "video":
            els = [
                _make("videoconvert"), _make("videoscale", add_borders=True),
                _make("capsfilter", caps=Gst.Caps.from_string(
                    "video/x-raw,width=640,height=360,pixel-aspect-ratio=1/1")),
                _make("x264enc", tune="zerolatency", speed_preset="ultrafast", bitrate=700,
                      key_int_max=60, bframes=0),
                _make("capsfilter", caps=Gst.Caps.from_string(
                    "video/x-h264,profile=constrained-baseline")),
                _make("h264parse", config_interval=-1),
            ]
        else:
            els = [
                _make("audioconvert"), _make("audioresample"),
                _make("capsfilter", caps=Gst.Caps.from_string("audio/x-raw,rate=48000,channels=2")),
                _make("opusenc", bitrate=96000),
                _make("opusparse"),
            ]
        for el in els:
            self.pipeline.add(el)
        _link(*els)
        els[-1].get_static_pad("src").link(self.mux_pads[media])
        for el in reversed(els):
            el.sync_state_with_parent()
        pad.link(els[0].get_static_pad("sink"))

    def status(self) -> dict:
        return {"state": self.state, "error": self.error}
