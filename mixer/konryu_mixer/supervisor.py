"""Keeps the running pipelines equal to the desired state sent by the control plane.

The control plane sends the whole desired state (`apply`); the supervisor starts, stops,
restarts (with back-off) and live-updates pipelines to match. Runs on the GLib main loop.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field

from gi.repository import GLib

from .audio_logic import AudioSettings
from .pipelines import MediaServer, PreviewPipeline, RoomPipeline

log = logging.getLogger("konryu.mixer")

BACKOFF_MS = [1000, 2000, 4000, 8000, 10000]
HEALTHY_AFTER_MS = 30_000


@dataclass
class _Slot:
    """One pipeline the supervisor owns, with its restart back-off."""

    key: str
    spec: dict
    pipeline: object | None = None
    failures: int = 0
    started_ms: float = 0.0
    retry_id: int | None = None
    last_error: str | None = None


@dataclass
class _Desired:
    rooms: dict[str, dict] = field(default_factory=dict)    # room id → spec
    previews: dict[str, dict] = field(default_factory=dict)  # event id → spec


def _now_ms() -> float:
    return GLib.get_monotonic_time() / 1000


class Supervisor:
    def __init__(self, server: MediaServer) -> None:
        self.server = server
        self.desired = _Desired()
        self.rooms: dict[str, _Slot] = {}
        self.previews: dict[str, _Slot] = {}

    # ---- desired state -------------------------------------------------------------

    @staticmethod
    def parse(state: dict) -> _Desired:
        """Validate the control plane's desired state. Raises ValueError."""
        d = _Desired()
        for ev in state.get("events", []):
            eid = str(ev["id"])
            source = str(ev["source_path"])
            if ev.get("preview_path"):
                d.previews[eid] = {"source_path": source, "preview_path": str(ev["preview_path"])}
            bitrate = int(ev.get("audio_bitrate", 256000))
            if not 32000 <= bitrate <= 512000:
                raise ValueError("audio_bitrate must be 32000..512000")
            for room in ev.get("rooms", []):
                rid = str(room["id"])
                settings = AudioSettings().merged(room.get("settings", {}))
                translators = {str(t["id"]): str(t["path"]) for t in room.get("translators", [])}
                on_air = room.get("on_air")
                d.rooms[rid] = {
                    "source_path": source,
                    "programme_path": str(room["programme_path"]),
                    "audio_bitrate": bitrate,
                    "settings": settings,
                    "translators": translators,
                    "on_air": str(on_air) if on_air is not None else None,
                    "muted": {str(m) for m in room.get("muted", [])},
                }
        return d

    def apply(self, desired: _Desired) -> None:
        self.desired = desired
        self._reconcile(self.previews, desired.previews, self._start_preview, lambda s, spec: None,
                        ("source_path", "preview_path"))
        self._reconcile(self.rooms, desired.rooms, self._start_room, self._update_room,
                        ("source_path", "programme_path", "audio_bitrate"))

    def _reconcile(self, slots: dict[str, _Slot], wanted: dict[str, dict], start, update,
                   restart_keys: tuple[str, ...]) -> None:
        for key in list(slots):
            if key not in wanted:
                self._drop(slots.pop(key))
        for key, spec in wanted.items():
            slot = slots.get(key)
            if slot is None:
                slot = slots[key] = _Slot(key, spec)
                start(slot)
            elif any(slot.spec[k] != spec[k] for k in restart_keys):
                slot.spec = spec
                slot.failures = 0
                self._drop(slot, keep=True)
                start(slot)
            else:
                slot.spec = spec
                if slot.pipeline is not None and slot.pipeline.state != "failed":
                    update(slot, spec)

    def _drop(self, slot: _Slot, keep: bool = False) -> None:
        if slot.retry_id is not None:
            GLib.source_remove(slot.retry_id)
            slot.retry_id = None
        if slot.pipeline is not None:
            slot.pipeline.stop()
            slot.pipeline = None

    # ---- starting and restarting -----------------------------------------------------

    def _start_room(self, slot: _Slot) -> None:
        spec = slot.spec

        def failed(err: str, slot=slot) -> None:
            self._schedule_restart(self.rooms, slot, self._start_room, err)

        try:
            p = RoomPipeline(slot.key, self.server, spec["source_path"], spec["programme_path"],
                             spec["audio_bitrate"], spec["settings"], failed)
            slot.pipeline = p
            slot.started_ms = _now_ms()
            p.start()
            if p.state != "failed":
                self._update_room(slot, spec)
        except Exception as e:
            log.exception("room %s could not start", slot.key)
            self._schedule_restart(self.rooms, slot, self._start_room, str(e))

    def _update_room(self, slot: _Slot, spec: dict) -> None:
        p: RoomPipeline = slot.pipeline
        if p.settings != spec["settings"]:
            p.set_settings(spec["settings"])
        p.sync_translators(spec["translators"], spec["on_air"], spec["muted"])

    def _start_preview(self, slot: _Slot) -> None:
        spec = slot.spec

        def failed(err: str, slot=slot) -> None:
            self._schedule_restart(self.previews, slot, self._start_preview, err)

        try:
            p = PreviewPipeline(slot.key, self.server, spec["source_path"], spec["preview_path"],
                                failed)
            slot.pipeline = p
            slot.started_ms = _now_ms()
            p.start()
        except Exception as e:
            log.exception("preview %s could not start", slot.key)
            self._schedule_restart(self.previews, slot, self._start_preview, str(e))

    def _schedule_restart(self, slots: dict[str, _Slot], slot: _Slot, start, err: str) -> None:
        if slots.get(slot.key) is not slot or slot.retry_id is not None:
            return
        slot.last_error = err
        if slot.started_ms and _now_ms() - slot.started_ms > HEALTHY_AFTER_MS:
            slot.failures = 0
        delay = BACKOFF_MS[min(slot.failures, len(BACKOFF_MS) - 1)]
        slot.failures += 1

        def retry() -> bool:
            slot.retry_id = None
            if slots.get(slot.key) is slot:
                # Tear down on the main loop, outside the bus handler that reported the failure.
                if slot.pipeline is not None:
                    slot.pipeline.stop()
                    slot.pipeline = None
                start(slot)
            return False

        slot.retry_id = GLib.timeout_add(delay, retry)

    # ---- status --------------------------------------------------------------------

    def status(self) -> dict:
        def slot_status(slot: _Slot) -> dict:
            st = slot.pipeline.status() if slot.pipeline is not None else {"state": "waiting"}
            if slot.retry_id is not None:
                st["state"] = "retrying"
            st["last_error"] = slot.last_error
            st["restarts"] = slot.failures
            return st

        return {
            "rooms": {k: slot_status(s) for k, s in self.rooms.items()},
            "previews": {k: slot_status(s) for k, s in self.previews.items()},
        }

    def stop_all(self) -> None:
        for slots in (self.rooms, self.previews):
            for slot in slots.values():
                self._drop(slot)
            slots.clear()
