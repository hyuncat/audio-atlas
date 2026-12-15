import hashlib
import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

import numpy as np
import soundfile as sf

from processing.web.catalog import WebCatalog
from processing.web.export import StaticLibrary


class StaticExportTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.frontend = self.root / "frontend"
        self.site = self.root / "site"
        self.assets = self.site / "library-assets"
        (self.frontend / "audio").mkdir(parents=True)
        (self.frontend / "audio/legacy.wav").write_bytes(b"excluded")
        (self.frontend / "index.html").write_text('<main data-static-library="1">')
        self.catalog = WebCatalog({"database": self.root / "source.sqlite", "ami": self.root / "ami",
                                   "librispeech": self.root / "books"})
        self.library = StaticLibrary(self.catalog, self.frontend, self.site)
        with closing(sqlite3.connect(self.catalog.paths["database"])) as db:
            migrations = Path(__file__).resolve().parents[2] / "processing/storage"
            for name in ("001_catalog.sql", "002_acoustics.sql"):
                db.executescript((migrations / name).read_text())
            db.execute("INSERT INTO feature_versions VALUES ('test','noise')")
            self.meeting = self.track(db, 1, "ami", "M1", "", "mix.wav", 32, 30.375)
            self.book = self.track(db, 2, "librispeech", "reader", "clean", "book.flac", 3, 1.5)
            self.whole = self.track(db, 3, "librispeech", "other", "clean", "other.flac", 2, 2)
            db.commit()
        with ZipFile(self.root / "ami/annotations.zip", "w") as z:
            z.writestr("corpusResources/meetings.xml",
                       '<root><meeting observation="M1" dateOnly="01-02-2005"><speaker nxt_agent="A"/></meeting></root>')
            xml = '<root xmlns:nite="http://nite.sourceforge.net/">{}</root>'
            z.writestr("words/M1.A.words.xml", xml.format(
                '<w nite:id="a" starttime="9" endtime="11">Hello</w>'))
            z.writestr("segments/M1.A.segments.xml", xml.format(
                '<segment nite:id="t" transcriber_start="9" transcriber_end="11">'
                '<nite:child href="words.xml#id(a)"/></segment>'))

    def track(self, db, uid, dataset, key, subset, name, seconds, selected):
        folder = self.catalog.paths[dataset]
        path = folder / name
        path.parent.mkdir(parents=True, exist_ok=True)
        rate = 8000
        frames = rate * seconds
        samples = np.arange(frames, dtype=np.int16) + uid
        sf.write(path, samples, rate, subtype="PCM_16")
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        db.execute("INSERT INTO recordings VALUES (?,?,?)", (uid, dataset, key))
        db.execute("INSERT INTO recording_metadata VALUES (?,?,?,'fixture words',NULL,NULL)", (uid, str(path), subset))
        db.execute("INSERT INTO audio_revisions VALUES (?,?,?,?,?,1)", (uid, uid, digest, rate, frames))
        limit = int(rate * selected)
        for start in range(0, limit, rate * 10):
            segment = db.execute("INSERT INTO segments(revision_id,start_frame,end_frame) VALUES (?,?,?)",
                                 (uid, start, min(limit, start + rate * 10))).lastrowid
            db.execute("INSERT INTO measurements VALUES (?, 'test', 3, NULL)", (segment,))
            db.execute("INSERT INTO active_windows VALUES (?, 'test')", (segment,))
        return path, digest + path.suffix

    def test_public_files_follow_the_selection_and_keep_sample_boundaries(self):
        with closing(sqlite3.connect(self.catalog.paths["database"])) as db:
            migration = Path(__file__).resolve().parents[2] / "processing/storage/003_nisqa.sql"
            db.executescript(migration.read_text())
            db.execute("""UPDATE measurements SET raw_quality_mos=4.1, raw_discontinuity_mos=3.7,
                          raw_coloration_mos=2.9, raw_loudness_mos=4.3""")
            db.commit()
        _, recordings = self.library.build()
        self.assertEqual(recordings, 2)
        self.assertFalse((self.site / "audio").exists())
        self.assertEqual({f.name for f in (self.assets / "media").iterdir()},
                         {self.meeting[1], self.whole[1]})
        self.assertEqual((self.assets / "media" / self.whole[1]).read_bytes(), self.whole[0].read_bytes())
        media = self.assets / "media" / self.meeting[1]
        manifest = json.loads((media / "segments.json").read_text())
        self.assertEqual([(m["start"], m["end"]) for m in manifest],
                         [(0, 10000), (10000, 20000), (20000, 30000), (30000, 30375)])
        decoded = np.concatenate([sf.read(media / m["file"], dtype="int16")[0] for m in manifest])
        np.testing.assert_array_equal(decoded, sf.read(self.meeting[0], dtype="int16")[0][:243000])
        tiles = self.assets / "waveform" / self.meeting[1]
        self.assertEqual([len(json.loads((tiles / name).read_text())) for name in ("0.json", "1.json")], [1200, 15])
        notes = json.loads((self.assets / "meetings.json").read_text())["meetings"][0]
        self.assertEqual(notes["meeting"]["duration_ms"], 30375)
        self.assertEqual(notes["entries"][0]["body"], "Hello")
        self.assertEqual(notes["entries"][0]["metrics"]["score"], 3.0)
        self.assertAlmostEqual(notes["entries"][0]["metrics"]["qualityMos"], 4.1)
        self.assertAlmostEqual(notes["entries"][0]["metrics"]["colorationMos"], 2.9)
        self.assertIn("excerpt", [u["section"] for u in notes["units"]])
        with closing(sqlite3.connect(self.assets / "embeddings.sqlite")) as embeddings:
            self.assertGreater(embeddings.execute("SELECT count(*) FROM entries").fetchone()[0], 0)
            self.assertEqual(embeddings.execute("SELECT DISTINCT length(data) FROM vectors").fetchall(), [(256,)])
        snapshot = self.assets / "audio_metadata.sqlite"
        self.assertNotIn(str(self.root).encode(), snapshot.read_bytes())
        with closing(sqlite3.connect(snapshot)) as db:
            self.assertEqual(db.execute("""SELECT DISTINCT quality_mos,noisiness_mos,discontinuity_mos,coloration_mos,loudness_mos
                FROM clips""").fetchall(), [(4.1,3,3.7,2.9,4.3)])
            self.assertEqual(set(db.execute("SELECT DISTINCT dataset FROM clips")), {("ami",), ("librispeech",)})
            self.assertFalse(any(col[1].startswith("human") for col in db.execute("PRAGMA table_info(clips)")))
            self.assertEqual(db.execute("SELECT word_count FROM clips WHERE dataset='ami' ORDER BY start_ms").fetchall(),
                             [(0,), (1,), (0,), (0,)])

    def test_complete_utterance_uses_all_windows_and_keeps_missing_ratings(self):
        with closing(sqlite3.connect(self.catalog.paths["database"])) as db, db:
            self.track(db, 4, "librispeech", "long", "clean", "long.flac", 15, 15)
            migration = Path(__file__).resolve().parents[2] / "processing/storage/003_nisqa.sql"
            db.executescript(migration.read_text())
            db.execute("""UPDATE measurements SET raw_quality_mos=4, raw_loudness_mos=1 WHERE segment_id IN
                          (SELECT id FROM segments WHERE revision_id=4 AND start_frame=0)""")
            db.execute("""UPDATE measurements SET raw_quality_mos=1, raw_noisiness_mos=4.5 WHERE segment_id IN
                          (SELECT id FROM segments WHERE revision_id=4 AND start_frame>0)""")
        with self.catalog.open() as source, closing(sqlite3.connect(":memory:")) as web:
            self.catalog.populate(source, web, publishing=True)
            self.assertEqual(web.execute("""SELECT start_ms,end_ms,whole_recording,transcript,word_count,
                speaking_rate_wpm,noisiness_mos,quality_mos,loudness_mos FROM clips WHERE source_id='long'""").fetchall(),
                [(0, 15000, 1, "fixture words", 2, 8.0, 3.5, 3.0, None)])
            self.assertEqual(web.execute("SELECT count(*) FROM recordings WHERE source_id='reader'").fetchone()[0], 0)

    def test_replacement_removes_stale_files_and_failed_build_keeps_previous_site(self):
        self.library.build()
        stale = self.assets / "media/stale.wav"
        stale.write_bytes(b"old file")
        self.library.build()
        self.assertFalse(stale.exists())
        target = self.assets / "media" / self.whole[1]
        expected = target.read_bytes()
        with patch.object(StaticLibrary, "max_files", 1), self.assertRaisesRegex(ValueError, "limit"):
            self.library.build()
        with patch.object(StaticLibrary, "max_bytes", 128), self.assertRaisesRegex(ValueError, "25 MiB"):
            self.library.build()
        self.whole[0].write_bytes(b"changed audio")
        with self.assertRaisesRegex(ValueError, "Audio changed"):
            self.library.build()
        self.assertEqual(target.read_bytes(), expected)

    def test_old_catalog_skips_retired_source_before_resolving_media(self):
        with closing(sqlite3.connect(self.catalog.paths["database"])) as db, db:
            db.execute("INSERT INTO datasets VALUES ('retired', 'old')")
            db.execute("UPDATE recordings SET dataset='retired' WHERE id=3")
            db.execute("UPDATE recording_metadata SET source_path='missing.wav' WHERE recording_id=3")
        with self.catalog.open() as source, closing(sqlite3.connect(":memory:")) as web:
            assets = self.catalog.populate(source, web, publishing=True)
            self.assertEqual(len(assets), 1)
            self.assertEqual(set(web.execute("SELECT DISTINCT dataset FROM clips")),
                             {("ami",)})

    def test_mislabeled_audio_fails_closed(self):
        with closing(sqlite3.connect(self.catalog.paths["database"])) as db:
            db.execute("UPDATE recording_metadata SET source_path=? WHERE recording_id=3", (str(self.meeting[0]),))
            db.commit()
        with self.assertRaisesRegex(ValueError, "Unexpected media path"):
            self.library.build()
        self.assertFalse(self.site.exists())

    def test_gaps_in_active_audio_are_never_filled_from_the_source(self):
        with closing(sqlite3.connect(self.catalog.paths["database"])) as db:
            db.execute("DELETE FROM active_windows WHERE segment_id=2")
            db.commit()
        with self.assertRaisesRegex(ValueError, "Incomplete active selection"):
            self.library.build()
        self.assertFalse(self.site.exists())
