import unittest

from konryu_mixer.audio_logic import (
    SILENT_DB, AudioSettings, AutoGain, DuckController, Fader, Handover,
)

S = AudioSettings()


def run(ctrl_tick, start, end, step=50):
    out = None
    t = start
    while t <= end:
        out = ctrl_tick(t)
        t += step
    return out


class FaderTest(unittest.TestCase):
    def test_reaches_target_after_duration(self):
        f = Fader(0.0)
        f.fade_to(0, -24, 900)
        self.assertEqual(f.update(0), 0.0)
        mid = f.update(450)
        self.assertTrue(-24 < mid < 0)
        self.assertEqual(f.update(900), -24)

    def test_refade_starts_from_current_level(self):
        f = Fader(0.0)
        f.fade_to(0, -24, 1000)
        mid = f.update(500)
        f.fade_to(500, 0, 1000)
        self.assertAlmostEqual(f.update(500), mid)


class DuckTest(unittest.TestCase):
    def test_no_translator_plays_source_at_full_level(self):
        d = DuckController(S)
        self.assertEqual(d.tick(0, on_air=False, voice_peak_db=None), 0.0)

    def test_three_levels(self):
        d = DuckController(S)
        # On-air but silent: fades to restore level.
        self.assertEqual(run(lambda t: d.tick(t, True, -60), 0, 3000), S.restore_db)
        # Speaking: ducks within duck_ms.
        self.assertEqual(run(lambda t: d.tick(t, True, -10), 3050, 3050 + S.duck_ms), S.duck_db)
        # Short pause (< silence_ms) stays ducked.
        self.assertEqual(run(lambda t: d.tick(t, True, -60), 4000, 5500), S.duck_db)
        # Long silence restores.
        level = run(lambda t: d.tick(t, True, -60), 5550, 4000 + S.silence_ms + S.restore_ms + 200)
        self.assertEqual(level, S.restore_db)

    def test_translator_drop_fades_back_up_not_cut(self):
        d = DuckController(S)
        run(lambda t: d.tick(t, True, -10), 0, 3000)
        self.assertEqual(d.fader.level_db, S.duck_db)
        first = d.tick(3050, on_air=False, voice_peak_db=None)
        self.assertLess(first, -6)  # still fading, no jump
        self.assertEqual(run(lambda t: d.tick(t, False, None), 3100, 3050 + S.restore_ms), 0.0)

    def test_muted_translator_does_not_duck(self):
        d = DuckController(S)
        self.assertEqual(run(lambda t: d.tick(t, True, -3, muted=True), 0, 3000), S.restore_db)

    def test_live_duck_level_change_applies_with_short_fade(self):
        d = DuckController(S)
        run(lambda t: d.tick(t, True, -10), 0, 2000)
        d.set_settings(2000, S.merged({"duck_db": -30}))
        mid = d.tick(2100, True, -10)
        self.assertTrue(-30 < mid < -24)
        self.assertEqual(run(lambda t: d.tick(t, True, -10), 2150, 2400), -30)


class AutoGainTest(unittest.TestCase):
    def test_quiet_voice_raises_gain_once_per_window(self):
        g = AutoGain(S)
        # Voice at -15 dB, below the -6..-5 range.
        run(lambda t: g.tick(t, -15), 0, 5000)
        self.assertEqual(g.gain_db, 1)
        run(lambda t: g.tick(t, -14), 5050, 10050)
        self.assertEqual(g.gain_db, 2)

    def test_no_change_without_voice(self):
        g = AutoGain(S)
        run(lambda t: g.tick(t, -40), 0, 20000)
        self.assertEqual(g.gain_db, 0)

    def test_in_range_no_change(self):
        g = AutoGain(S, gain_db=10)
        run(lambda t: g.tick(t, -5.5), 0, 20000)
        self.assertEqual(g.gain_db, 10)

    def test_clip_lowers_immediately_at_most_once_per_second(self):
        g = AutoGain(S, gain_db=10)
        run(lambda t: g.tick(t, -10), 0, 400)  # establish voice
        run(lambda t: g.tick(t, -0.5), 450, 1400)
        self.assertEqual(g.gain_db, 9)

    def test_gain_clamped(self):
        g = AutoGain(S, gain_db=24)
        run(lambda t: g.tick(t, -18), 0, 30000)
        self.assertEqual(g.gain_db, 24)


class HandoverTest(unittest.TestCase):
    def test_only_on_air_is_heard(self):
        h = Handover(S)
        h.sync(0, ["a", "b"], "a")
        g = h.gains(1000)
        self.assertEqual((g["a"], g["b"]), (0.0, SILENT_DB))

    def test_handover_crossfades(self):
        h = Handover(S)
        h.sync(0, ["a", "b"], "a")
        h.gains(1000)
        h.sync(1000, ["a", "b"], "b")
        mid = h.gains(1150)
        self.assertTrue(SILENT_DB < mid["a"] < 0 and SILENT_DB < mid["b"] < 0)
        end = h.gains(1000 + S.handover_ms)
        self.assertEqual((end["a"], end["b"]), (SILENT_DB, 0.0))

    def test_departed_translator_is_dropped(self):
        h = Handover(S)
        h.sync(0, ["a", "b"], "a")
        h.sync(10, ["b"], "a")
        self.assertIsNone(h.on_air)
        self.assertEqual(list(h.gains(20)), ["b"])


class SettingsTest(unittest.TestCase):
    def test_rejects_unknown_and_bad_values(self):
        with self.assertRaises(ValueError):
            S.merged({"nope": 1})
        with self.assertRaises(ValueError):
            S.merged({"duck_db": "loud"})
        with self.assertRaises(ValueError):
            S.merged({"peak_low_db": 0})


if __name__ == "__main__":
    unittest.main()


class SharedSchemaTest(unittest.TestCase):
    """The dashboard's settings schema and the mixer's defaults must agree."""

    def test_defaults_match_shared_schema(self):
        import json
        from pathlib import Path
        schema = json.loads((Path(__file__).parents[2] / "shared/audio-settings.json").read_text())
        fields = {f["key"]: f for g in schema["groups"] for f in g["fields"]}
        self.assertEqual(set(fields), set(S.to_dict()))
        for key, f in fields.items():
            self.assertEqual(f["default"], getattr(S, key), key)
