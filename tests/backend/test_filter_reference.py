import json
import sqlite3
import unittest
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

from processing.web.filter_reference import filter_reference


class FilterReferenceTest(unittest.TestCase):
    def test_pooled_baseline_searchable_extents_and_scope_units(self):
        with TemporaryDirectory() as folder:
            assets = Path(folder)
            with closing(sqlite3.connect(assets / "audio_metadata.sqlite")) as db:
                db.execute("CREATE TABLE clips(dataset, source_id, start_ms, end_ms, pitch_hz, speaking_rate_wpm)")
                db.executemany("INSERT INTO clips VALUES (?,?,?,?,?,?)", [
                    ("ami", "M1", 0, 10000, 100, 170),
                    ("librispeech", "L1", 0, 3000, 200, 120),
                    ("retired", "X", 0, 90000, 900, 900),
                ])
                db.commit()
            units = [
                {"section": "excerpt", "start_ms": 500, "end_ms": 750, "metrics": {"pitch": 300, "rate": 180}},
                {"section": "clause", "start_ms": 500, "end_ms": 580, "metrics": {"pitch": 320}},
                {"section": "conversation", "start_ms": 0, "end_ms": 20000, "metrics": {"gap": 1}},
                {"section": "meeting", "start_ms": 0, "end_ms": 90000, "metrics": {"gap": 3}},
                {"section": "laughter", "start_ms": 0, "end_ms": 1000, "metrics": {"event_ms": None}},
            ]
            (assets / "meetings.json").write_text(json.dumps({"meetings": [{"meeting": {"id": "M1"}, "units": units}]}))
            data = filter_reference(assets)

        pitch = data["metrics"]["pitch"]
        self.assertEqual([pitch[k] for k in ("count", "mean", "sd", "min", "max")], [2, 150, 50, 100, 320])
        self.assertEqual((pitch["p01"], pitch["p99"]), (101, 199))
        self.assertEqual(data["metrics"]["rate"]["mean"], 150)
        self.assertEqual(data["metrics"]["duration"]["min"], 0.08)
        self.assertEqual(data["metrics"]["duration"]["max"], 10)
        self.assertEqual(data["metrics"]["snr"]["count"], 0)
        self.assertIsNone(data["metrics"]["snr"]["sd"])
        self.assertIsNone(data["metrics"]["snr"]["p99"])
        self.assertEqual(data["scopes"]["conversation"]["duration"]["min"], 20)
        self.assertEqual(data["scopes"]["meeting"]["duration"]["max"], 90)
        self.assertEqual(data["scopes"]["meeting"]["gap"]["sd"], 0)
        self.assertEqual(data["scopes"]["meeting"]["gap"]["p01"], 3)
        self.assertEqual(data["scopes"]["laughter"]["duration"]["count"], 0)
