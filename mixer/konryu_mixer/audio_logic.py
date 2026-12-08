"""Ducking, auto-gain and handover logic, ported from the vMix scripts.

Everything here is pure: each controller is driven by `tick(now_ms, ...)` calls on the
50 ms control loop and returns what the pipeline should do. No GStreamer imports, so the
behaviour is unit-tested without media.

Sources: vmix-master/vmix-scripts/translator.vb (1.3.2) and auto-gain.vb (1.6.0).
"""

from __future__ import annotations

import math
from dataclasses import dataclass, replace

LOOP_MS = 50
SILENT_DB = -120.0


def db_to_amp(db: float) -> float:
    return 0.0 if db <= SILENT_DB else 10 ** (db / 20)


def amp_to_db(amp: float) -> float:
    return SILENT_DB if amp <= 0 else max(SILENT_DB, 20 * math.log10(amp))


# vMix fades move linearly in its "Volume" scale, Volume = 100 * 10^(dB/80). Fading in that
# scale sounds smoother than linear amplitude and is what the operators are used to.
def _db_to_vmix(db: float) -> float:
    return 0.0 if db <= SILENT_DB else 10 ** (db / 80)


def _vmix_to_db(v: float) -> float:
    return SILENT_DB if v <= 0 else max(SILENT_DB, 80 * math.log10(v))


@dataclass
class Fader:
    """A gain that fades from one level to another over time, in vMix volume scale."""

    level_db: float = 0.0
    _from_db: float = 0.0
    _to_db: float = 0.0
    _start_ms: float = 0.0
    _duration_ms: float = 0.0

    def __post_init__(self) -> None:
        self._from_db = self._to_db = self.level_db

    @property
    def target_db(self) -> float:
        return self._to_db

    def fade_to(self, now_ms: float, target_db: float, duration_ms: float) -> None:
        self.update(now_ms)
        self._from_db = self.level_db
        self._to_db = target_db
        self._start_ms = now_ms
        self._duration_ms = max(0.0, duration_ms)
        self.update(now_ms)

    def update(self, now_ms: float) -> float:
        if self._duration_ms <= 0 or now_ms >= self._start_ms + self._duration_ms:
            self.level_db = self._to_db
        else:
            t = (now_ms - self._start_ms) / self._duration_ms
            a, b = _db_to_vmix(self._from_db), _db_to_vmix(self._to_db)
            self.level_db = _vmix_to_db(a + (b - a) * t)
        return self.level_db


@dataclass(frozen=True)
class AudioSettings:
    """A Room's Audio settings. Defaults are the vMix script defaults."""

    translator_delay_ms: int = 800
    voice_threshold_db: float = -20.0
    # Ducking (translator.vb)
    duck_db: float = -24.0
    duck_ms: int = 900
    silence_ms: int = 2000
    restore_db: float = -6.0
    restore_ms: int = 2000
    no_translator_db: float = 0.0
    # Auto-gain (auto-gain.vb)
    autogain_enabled: bool = True
    peak_low_db: float = -6.0
    peak_high_db: float = -5.0
    peak_window_ms: int = 5000
    clip_db: float = -1.0
    clip_down_ms: int = 1000
    voice_duration_ms: int = 250
    voice_wait_ms: int = 5000
    gain_min_db: int = 0
    gain_max_db: int = 24
    # Noise suppression and handover
    noise_suppression: bool = True
    handover_ms: int = 300

    # Fade used when the Producer changes a level while it is in effect.
    SETTING_CHANGE_MS = 300

    def merged(self, changes: dict) -> "AudioSettings":
        known = {k: v for k, v in changes.items() if k in self.__dataclass_fields__}
        unknown = set(changes) - set(known)
        if unknown:
            raise ValueError(f"unknown audio settings: {', '.join(sorted(unknown))}")
        for k, v in known.items():
            current = getattr(self, k)
            if isinstance(current, bool):
                if not isinstance(v, bool):
                    raise ValueError(f"{k} must be true or false")
            elif not isinstance(v, (int, float)) or isinstance(v, bool):
                raise ValueError(f"{k} must be a number")
        merged = replace(self, **known)
        merged.validate()
        return merged

    def validate(self) -> None:
        if not 0 <= self.translator_delay_ms <= 5000:
            raise ValueError("translator_delay_ms must be 0..5000")
        if self.peak_low_db > self.peak_high_db:
            raise ValueError("peak_low_db must not exceed peak_high_db")
        if self.gain_min_db > self.gain_max_db:
            raise ValueError("gain_min_db must not exceed gain_max_db")
        for k in ("duck_ms", "silence_ms", "restore_ms", "peak_window_ms", "clip_down_ms",
                  "voice_duration_ms", "voice_wait_ms", "handover_ms"):
            if getattr(self, k) < 0:
                raise ValueError(f"{k} must not be negative")
        for k in ("duck_db", "restore_db", "no_translator_db"):
            if not -60 <= getattr(self, k) <= 12:
                raise ValueError(f"{k} must be -60..12 dB")

    def to_dict(self) -> dict:
        return {k: getattr(self, k) for k in self.__dataclass_fields__}


class DuckController:
    """Source level for one Room: no one on-air, on-air but silent, or speaking.

    Port of translator.vb, plus the no-Translator state: with no one on-air the Source
    plays at full level (0 dB), not at the restore level.
    """

    NO_TRANSLATOR, RESTING, DUCKED = "no_translator", "resting", "ducked"

    def __init__(self, settings: AudioSettings, now_ms: float = 0.0) -> None:
        self.settings = settings
        self.state = self.NO_TRANSLATOR
        self.fader = Fader(settings.no_translator_db)
        self._last_voice_ms = -math.inf
        self._fade_down_ms = -math.inf

    def _level_for(self, state: str) -> float:
        s = self.settings
        return {self.NO_TRANSLATOR: s.no_translator_db, self.RESTING: s.restore_db,
                self.DUCKED: s.duck_db}[state]

    def set_settings(self, now_ms: float, settings: AudioSettings) -> None:
        old_level = self._level_for(self.state)
        self.settings = settings
        new_level = self._level_for(self.state)
        if new_level != old_level and self.fader.target_db == old_level:
            self.fader.fade_to(now_ms, new_level, AudioSettings.SETTING_CHANGE_MS)

    def tick(self, now_ms: float, on_air: bool, voice_peak_db: float | None,
             muted: bool = False) -> float:
        """Advance one loop; returns the Source gain in dB to apply now."""
        s = self.settings
        if not on_air:
            if self.state != self.NO_TRANSLATOR:
                self.state = self.NO_TRANSLATOR
                self.fader.fade_to(now_ms, s.no_translator_db, s.restore_ms)
            return self.fader.update(now_ms)

        if self.state == self.NO_TRANSLATOR:
            # Someone just went on-air: settle at the restore level until they speak.
            self.state = self.RESTING
            self.fader.fade_to(now_ms, s.restore_db, s.restore_ms)

        speaking = (not muted and voice_peak_db is not None
                    and voice_peak_db > s.voice_threshold_db)
        if speaking:
            self._last_voice_ms = now_ms
            if self.state != self.DUCKED:
                self.state = self.DUCKED
                self.fader.fade_to(now_ms, s.duck_db, s.duck_ms)
                self._fade_down_ms = now_ms
        elif self.state == self.DUCKED and now_ms - self._last_voice_ms > s.silence_ms:
            self.state = self.RESTING
            self.fader.fade_to(now_ms, s.restore_db, s.restore_ms)
        return self.fader.update(now_ms)


class AutoGain:
    """Translator input gain in whole dB, port of auto-gain.vb.

    `peak_db` is the post-gain peak of the last loop (vMix meterF1 is post-gain too).
    Returns the gain in dB to apply.
    """

    def __init__(self, settings: AudioSettings, gain_db: int | None = None) -> None:
        self.settings = settings
        self.gain_db = settings.gain_min_db if gain_db is None else gain_db
        self._reset_window()
        self._voice_threshold_ms: float | None = None
        self._voice_ms = -math.inf
        self._clip_down_ms = -math.inf

    def _reset_window(self) -> None:
        self._window_start_ms: float | None = None
        self._window_max_db = SILENT_DB

    def set_settings(self, settings: AudioSettings) -> None:
        self.settings = settings
        self.gain_db = min(max(self.gain_db, settings.gain_min_db), settings.gain_max_db)

    def tick(self, now_ms: float, peak_db: float | None, muted: bool = False) -> int:
        s = self.settings
        if not s.autogain_enabled:
            return self.gain_db
        if muted or peak_db is None:
            self._voice_threshold_ms = None
            self._reset_window()
            return self.gain_db

        if self._window_start_ms is None:
            self._window_start_ms = now_ms
        self._window_max_db = max(self._window_max_db, peak_db)
        window_peak: float | None = None
        if now_ms - self._window_start_ms >= s.peak_window_ms:
            window_peak = self._window_max_db
            self._window_max_db = SILENT_DB
            self._window_start_ms = now_ms

        if peak_db > s.voice_threshold_db:
            if self._voice_threshold_ms is None:
                self._voice_threshold_ms = now_ms
            elif now_ms - self._voice_threshold_ms > s.voice_duration_ms:
                self._voice_ms = now_ms
        else:
            self._voice_threshold_ms = None

        if now_ms - self._voice_ms > s.voice_wait_ms:
            return self.gain_db

        change = 0
        if peak_db > s.clip_db and now_ms - self._clip_down_ms > s.clip_down_ms:
            change = -1
            self._clip_down_ms = now_ms
        elif window_peak is not None:
            if window_peak > s.peak_high_db:
                change = -1
            elif window_peak < s.peak_low_db:
                change = 1

        if change:
            new_gain = min(max(self.gain_db + change, s.gain_min_db), s.gain_max_db)
            if new_gain != self.gain_db:
                self.gain_db = new_gain
                self._reset_window()
        return self.gain_db


class Handover:
    """Crossfades the Translators of a Room so only the on-air one is heard.

    Who is on-air is decided by the control plane; this only applies it smoothly.
    """

    def __init__(self, settings: AudioSettings) -> None:
        self.settings = settings
        self.on_air: str | None = None
        self.faders: dict[str, Fader] = {}

    def sync(self, now_ms: float, translator_ids: list[str], on_air: str | None) -> None:
        for tid in list(self.faders):
            if tid not in translator_ids:
                del self.faders[tid]  # its audio is gone already; nothing to fade
        for tid in translator_ids:
            self.faders.setdefault(tid, Fader(SILENT_DB))
        if on_air not in self.faders:
            on_air = None
        if on_air != self.on_air:
            if self.on_air in self.faders:
                self.faders[self.on_air].fade_to(now_ms, SILENT_DB, self.settings.handover_ms)
            if on_air is not None:
                self.faders[on_air].fade_to(now_ms, 0.0, self.settings.handover_ms)
            self.on_air = on_air

    def gains(self, now_ms: float) -> dict[str, float]:
        return {tid: f.update(now_ms) for tid, f in self.faders.items()}
