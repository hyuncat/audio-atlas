"""Synthetic detector outputs and an isolated SQLite upgrade."""
import json
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import numpy as np

from processing.audio.clip_acoustics import ClipAcoustics
from processing.audio.windows import Window
from processing.storage.catalog import SQLiteCatalog


class AttuneTest(unittest.TestCase):
    def test_catalog_uses_attune_frame_grid_and_voicing(self):
        from contextlib import nullcontext
        from processing.audio import attune

        detector, tracker, voicing = Mock(), Mock(), Mock()
        cfg = SimpleNamespace(midi_to_freq=lambda value: 220 if value == 57 else 440,
                              fmin=60, fmax=500, posthoc_unv_thresh=.98, posthoc_min_volume=.06)
        config = Mock(return_value=cfg)
        modules = {
            "algorithms.Config": SimpleNamespace(Config=config),
            "algorithms.PitchDetector": SimpleNamespace(PitchDetector=detector),
            "algorithms.PitchSmoother": SimpleNamespace(PitchSmoother=tracker, VoicingSmoother=voicing),
        }
        for rate in (8000, 16000, 22050, 44100, 48000):
            size, hop = round(rate * .05), round(rate * .02)
            count = 1 + (rate * 20 - size) // hop
            raw = [SimpleNamespace(unvoiced_prob=.1)] * count
            detector.return_value.detect_pitches.return_value = raw
            tracked = [SimpleNamespace(value=57, volume=.1)] * count
            tracker.return_value.smooth.return_value = tracked
            voicing.return_value.smooth.return_value = [
                SimpleNamespace(value=57 if i * hop < rate * 10 else 69, volume=.1) for i in range(count)]
            audio = Mock(samplerate=rate, subtype="PCM_16")
            audio.read.return_value = np.full((rate * 20, 2), .25, dtype=np.float32)
            source = SimpleNamespace(path=Path("unused"))
            rec = SimpleNamespace(frames=rate*20, source=source, open_audio=lambda: nullcontext(audio))
            analyzer = ClipAcoustics(Path("unused"))
            with patch.dict(sys.modules, modules), patch.object(attune, "revision", return_value="test"), \
                    patch("processing.audio.acoustic.integrated_lufs", return_value=-18), \
                    patch("processing.audio.acoustic.spectral_edge", return_value=1000), \
                    patch("processing.meetings.speech_timing.classify", return_value=np.zeros((2,500))) as classify:
                profile = analyzer.unpack(analyzer.analyze(SimpleNamespace(recording=rec)))
                empty, _ = attune.detect(np.zeros(size - 1), rate)
                self.assertTrue(all(len(curve) == 0 for curve in empty))
            config.assert_called_with(sr=rate, w1=size, h1=hop, fmin=60, fmax=500)
            detector.assert_called_with(config=cfg, center=False)
            self.assertEqual(detector.return_value.detect_pitches.call_args.args[0].shape, (rate*20,))
            self.assertIs(tracker.return_value.smooth.call_args.args[0], raw)
            self.assertIs(voicing.return_value.smooth.call_args.args[0], tracked)
            self.assertEqual(classify.call_args.args[0].shape, (320000,))
            self.assertEqual(profile["level_dbfs"].shape, (count,))
            np.testing.assert_allclose(profile["level_dbfs"], 20 * np.log10(.25))
            # A complete frame spans the 10 s boundary between two search clips.
            self.assertLess(499 * hop, 10 * rate)
            self.assertGreater(499 * hop + size, 10 * rate)
            self.assertEqual(profile["hz"][499], 220)
            self.assertEqual(analyzer.measure(profile, Window(0, rate*10), rate)[2], 220)
            self.assertEqual(analyzer.measure(profile, Window(rate*10, rate*20), rate)[2], 440)
            self.assertEqual(analyzer.measure(profile, Window(0, rate*20), rate)[3], 220)
            self.assertEqual(analyzer.measure(profile, Window(0, 10), rate), (None,) * 6)
        self.assertEqual(detector.return_value.detect_pitches.call_count, 5)

    def test_annotated_meeting_uses_checkpointed_pitch_and_speech(self):
        from processing.meetings.annotations import Unit, Word
        from processing.meetings.report import MeetingAnalyzer
        words = [Word("w1", "A", 0, 650, "test"), Word("w2", "B", 500, 970, "reply")]
        units = [Unit("ami/OTHER", "meeting", None, 0, 1000, words)]
        profile = dict(dbfs=np.full(48, -30.), hz=np.full(48, 200.), confidence=np.ones(48),
                       scores=np.ones((2, 25)), info={"attune": {"revision": "test"}, "integrated_lufs": -21})
        with tempfile.TemporaryDirectory() as tmp:
            wav = Path(tmp) / "OTHER.Mix-Headset.wav"
            wav.touch()
            archive = Path(tmp) / "annotations.zip"
            archive.touch()
            with patch("processing.meetings.report.wavfile.read", return_value=(44100, np.ones(44100, np.int16))), \
                    patch("processing.meetings.report.read_meeting", return_value=({"A": {}, "B": {}}, units, "v", [])) as read, \
                    patch("processing.audio.attune.detect", side_effect=AssertionError("duplicate pitch")), \
                    patch("processing.meetings.speech_timing.classify", side_effect=AssertionError("duplicate speech")):
                report = MeetingAnalyzer(wav, archive, profile=profile).report(Path(tmp))
            read.assert_called_once_with(archive, "OTHER", 1000)
            self.assertEqual(report["speakers"]["A"]["prosody"]["median_f0_hz"], 200)
            self.assertEqual(report["overlaps"][0]["start"], 500)
            self.assertEqual(report["records"][0]["mix_acoustics"]["integrated_lufs"], -21)

    def test_topic_vectors_survive_unavailable_label_service(self):
        from processing.topics.index import build_topic_index
        rows = [{"id": "book", "text": "Blue boats", "topicEvidence": True, "topic": None}]
        fake = SimpleNamespace(token_to_id=lambda _: 0, encode=lambda *a, **kw: SimpleNamespace(ids=[1]))
        with tempfile.TemporaryDirectory() as tmp, \
                patch("processing.topics.index.Tokenizer") as tokenizer, \
                patch("processing.topics.index.np.fromfile", return_value=np.ones((2, 64))), \
                patch("processing.topics.labels.request", side_effect=ConnectionError("offline")), \
                patch("processing.topics.index.supported_descriptions") as verify, \
                patch("sys.stderr"):
            tokenizer.from_file.return_value = fake
            root = Path(tmp)
            with closing(SQLiteCatalog(root / "audio_metadata.sqlite")) as catalog:
                index = build_topic_index(rows, catalog.db, root / "verifier", model=root, allow_text_only=True)
            self.assertEqual(index["entries"]["book"], {"words": 2, "vector": 0})
            self.assertEqual(len(index["vectors"][0]), 64)
            verify.assert_not_called()

    def test_upgrade_removes_only_librosa_checkpoints(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "audio_metadata.sqlite"
            migrations = Path(__file__).resolve().parents[2] / "processing/storage"
            with closing(sqlite3.connect(path)) as db:
                for name in ("001_catalog.sql", "002_acoustics.sql", "003_nisqa.sql"):
                    db.executescript((migrations / name).read_text())
                db.execute("INSERT INTO recordings VALUES (1,'ami','recording')")
                db.execute("INSERT INTO audio_revisions VALUES (1,1,'digest',16000,16000,1)")
                db.execute("INSERT INTO segments VALUES (1,1,0,16000)")
                db.execute("INSERT INTO feature_versions VALUES ('test','nisqa')")
                db.execute("INSERT INTO measurements(segment_id,version,raw_noisiness_mos) VALUES (1,'test',3)")
                db.execute("INSERT INTO active_windows VALUES (1,'test')")
                for version in ('pyin-8k-64ms-20ms-rms-v1', 'other'):
                    db.execute("INSERT INTO clip_acoustics(segment_id,version) VALUES (1,?)", (version,))
                db.commit()
            with closing(SQLiteCatalog(path)) as catalog:
                db = catalog.db
                self.assertEqual([r[0] for r in db.execute("SELECT version FROM clip_acoustics")], ["other"])
                self.assertEqual(db.execute("SELECT raw_noisiness_mos FROM active_windows JOIN measurements USING(segment_id,version)").fetchone()[0], 3)
                self.assertEqual(catalog.acoustic_checkpoints(1, ClipAcoustics.version), set())
                catalog.save_acoustics(1, ClipAcoustics.version, (None, None, 220, None, None, None))
                self.assertEqual(db.execute("SELECT pitch_hz FROM searchable_acoustics").fetchone()[0], 220)
