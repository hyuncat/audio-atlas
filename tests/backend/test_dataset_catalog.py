import io
import json
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

import numpy as np
import soundfile as sf

from process_dataset import DatasetProcessor
from processing.audio.noisiness import NisqaScores, NoisinessEstimator
from processing.audio.windows import Window
from processing.datasets.sources import AmiDataset, LibriSpeechDataset, media_path
from processing.meetings import annotation_archive
from processing.pipeline import DatasetPipeline
from processing.storage.catalog import SQLiteCatalog


class FixtureEstimator:
    """Return predictable scores so these storage regressions need no model download."""
    version = "catalog-test-v1"

    def __init__(self):
        self.calls = 0
        self.fail_on = None

    def score(self, audio, window):
        self.calls += 1
        if self.calls == self.fail_on:
            raise RuntimeError("interrupted inference")
        audio.seek(window.start)
        return NisqaScores(3.7, 2.0 if audio.read(1)[0] > 0 else 4.0, 3.2, 2.6, 4.1), None


class CatalogUpgradeTest(unittest.TestCase):
    def test_old_filename_and_semitone_ranges_upgrade_from_saved_frequencies(self):
        storage = Path(__file__).resolve().parents[2] / "processing/storage"
        with tempfile.TemporaryDirectory() as folder:
            old = Path(folder) / "audio-library.sqlite"
            new = Path(folder) / "audio_metadata.sqlite"
            samples = io.BytesIO()
            np.savez_compressed(samples, hz=np.array([100.] * 10 + [240.] * 10))
            with closing(sqlite3.connect(old)) as db, db:
                for migration in sorted(storage.glob("00[1-8]_*.sql")):
                    db.executescript(migration.read_text())
                db.execute("INSERT INTO recordings VALUES (1,'librispeech','7-123-0001')")
                db.execute("INSERT INTO audio_revisions VALUES (1,1,'hash',1000,430,1)")
                db.execute("INSERT INTO recording_profiles VALUES (1,'attune-native-hmm-50ms-20ms-v2',?)",
                           (samples.getvalue(),))
                db.execute("INSERT INTO segments VALUES (1,1,0,430)")
                db.execute("INSERT INTO clip_acoustics VALUES (1,'attune-native-hmm-50ms-20ms-v1',"
                           "-24,13,170,15.16,18,430)")
            for _ in range(2):
                with closing(SQLiteCatalog(new)) as catalog:
                    self.assertFalse(old.exists())
                    row = catalog.db.execute("SELECT volume_dbfs,volume_range_db,pitch_hz,pitch_range_hz "
                                             "FROM searchable_acoustics").fetchone()
                    self.assertEqual(tuple(row), (-24, 13, 170, 140))

    def test_v7_upgrade_removes_retired_audio_and_preserves_model_scores(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "audio_metadata.sqlite"
            storage = Path(__file__).resolve().parents[2] / "processing/storage"
            with closing(sqlite3.connect(path)) as db, db:
                db.execute("PRAGMA foreign_keys=ON")
                for migration in sorted(storage.glob("00[1-7]_*.sql")):
                    db.executescript(migration.read_text())
                self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], 7)
                db.execute("INSERT INTO datasets VALUES ('nisqa', 'retired')")
                db.execute("INSERT INTO feature_versions VALUES ('v', 'nisqa')")
                for i, dataset in enumerate(("ami", "librispeech", "nisqa"), 1):
                    db.execute("INSERT INTO recordings VALUES (?, ?, 'track')", (i, dataset))
                    db.execute("INSERT INTO recording_metadata(recording_id,source_path,subset,transcript) "
                               "VALUES (?, 'track.wav', 'test', 'words')", (i,))
                    db.execute("INSERT INTO audio_revisions VALUES (?, ?, 'hash', 8000, 8000, 1)", (i, i))
                    db.execute("INSERT INTO segments VALUES (?, ?, 0, 8000)", (i, i))
                    db.execute("INSERT INTO measurements(segment_id,version,raw_noisiness_mos) "
                               "VALUES (?, 'v', 3.5)", (i,))
                    db.execute("INSERT INTO active_windows VALUES (?, 'v')", (i,))
                    db.execute("INSERT INTO clip_acoustics(segment_id,version) VALUES (?, 'v')", (i,))
                    db.execute("INSERT INTO recording_profiles VALUES (?, 'v', X'01')", (i,))
                    db.execute("INSERT INTO summary_checkpoints VALUES (?, 'v', '{}', NULL, '[]')", (i,))
                    db.execute("INSERT INTO published_summaries VALUES (?, 'v')", (i,))
                    db.execute("INSERT INTO topic_annotations(revision_id,passage_id,verifier) "
                               "VALUES (?, 'passage', 'test')", (i,))
                    db.execute("INSERT INTO active_embeddings VALUES (?, 'generation')", (dataset,))

            # Reopening an already upgraded catalog must preserve the same selection.
            for _ in range(2):
                with closing(SQLiteCatalog(path)) as catalog:
                    db = catalog.db
                    self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], 10)
                    self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
                    self.assertEqual([r[1] for r in db.execute("PRAGMA table_info(recording_metadata)")],
                                     ["recording_id", "source_path", "subset", "transcript"])
                    self.assertEqual({r[0] for r in db.execute("SELECT dataset FROM datasets")},
                                     {"ami", "librispeech"})
                    scores = db.execute("SELECT dataset,feature,raw_noisiness_mos FROM searchable_noisiness "
                                        "JOIN feature_versions USING(version) ORDER BY dataset")
                    self.assertEqual([tuple(row) for row in scores],
                                     [("ami", "nisqa", 3.5), ("librispeech", "nisqa", 3.5)])
                    for table in ("recordings", "clip_acoustics", "recording_profiles", "summary_checkpoints",
                                  "published_summaries", "topic_annotations", "active_embeddings"):
                        self.assertEqual(db.execute(f"SELECT count(*) FROM {table}").fetchone()[0], 2, table)


class DatasetCatalogTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.path = self.root / "audio_metadata.sqlite"
        self.catalog = SQLiteCatalog(self.path)
        self.addCleanup(self.catalog.close)
        self.estimator = FixtureEstimator()
        self.pipeline = DatasetPipeline(self.catalog, self.estimator)
        self.ami = AmiDataset(self.root / "ami")
        self.libri = LibriSpeechDataset(self.root / "librispeech/dev-clean")
        self.ami_path = self.ami.root / "M1.Mix-Headset.wav"
        self.write_track(self.ami_path, 20)
        chapter = self.libri.root / "7/123"
        self.write_track(chapter / "7-123-0001.flac", 20)
        self.transcript = chapter / "7-123.trans.txt"
        self.transcript.write_text("7-123-0001 SOME WORDS\n")

    def process(self, dataset, seconds, pipeline=None):
        selection = (pipeline or self.pipeline).prepare(dataset, seconds)
        self.catalog.activate([selection])
        return selection.stats

    @staticmethod
    def write_track(path, seconds, sign=1):
        path.parent.mkdir(parents=True, exist_ok=True)
        pcm = np.full(8000 * seconds, 0.25 * sign, dtype="float32")
        pcm[80000:] *= -1
        sf.write(path, pcm, 8000)

    def test_same_query_all_corpora_and_no_inference_or_row_changes_on_rerun(self):
        for dataset in (self.ami, self.libri):
            self.assertEqual(self.process(dataset, 60).processed_windows, 2)
        threshold, counts, hits = self.catalog.search(self.path, None, 10)
        self.assertEqual(threshold, 3)
        self.assertEqual(counts, [("ami", 1), ("librispeech", 1)])
        self.assertTrue(all((start, end, score) == (0, 10000, 2.0)
                            for _, _, start, end, score, _ in hits))
        self.assertEqual(self.catalog.search(self.path, 1.8, 10)[2], [])
        changes = self.catalog.db.total_changes
        for dataset in (self.ami, self.libri):
            stats = self.process(dataset, 60)
            self.assertEqual((stats.processed_windows, stats.reused_windows, stats.skipped_recordings), (0, 2, 1))
        self.assertEqual(self.estimator.calls, 4)
        self.assertEqual(self.catalog.db.total_changes, changes)

    def test_all_model_predictions_survive_export(self):
        self.process(self.libri, 20)
        SQLiteCatalog.export_results(self.path, self.root, ["librispeech"])
        clips = [json.loads(line) for line in (self.root / "librispeech/measurements.jsonl").read_text().splitlines()]
        fields = ("quality", "noisiness", "discontinuity", "coloration", "loudness")
        for clip, noise in zip(clips, (2, 4), strict=True):
            self.assertEqual([clip[f"raw_{key}_mos"] for key in fields], [3.7, noise, 3.2, 2.6, 4.1])
            self.assertFalse(any(key.startswith("human_") for key in clip))
        self.assertEqual(self.estimator.calls, 2)

    def test_interrupted_replacement_resumes_and_old_selection_stays_complete(self):
        self.process(self.ami, 60)
        self.write_track(self.ami_path, 30, sign=-1)
        self.estimator.fail_on = 4
        with self.assertRaisesRegex(RuntimeError, "interrupted"):
            self.process(self.ami, 60)
        self.assertEqual(self.catalog.search(self.path, 2, 10)[2][0][2:4], (0, 10000))
        self.assertEqual(self.catalog.db.execute("SELECT COUNT(*) FROM measurements").fetchone()[0], 3)
        stats = self.process(self.ami, 60)
        self.assertEqual((stats.reused_windows, stats.processed_windows), (1, 2))
        self.assertEqual([h[2] for h in self.catalog.search(self.path, 2, 10)[2]], [10000, 20000])
        self.assertEqual(self.catalog.db.execute("PRAGMA integrity_check").fetchone()[0], "ok")

    def test_duration_budget_metadata_changes_and_model_version(self):
        self.assertEqual(self.process(self.ami, 13.5).seconds, 13.5)
        self.assertEqual(self.process(self.libri, 13.5).recordings, 0)
        self.assertEqual(self.process(self.libri, 20).seconds, 20)
        self.transcript.write_text("7-123-0001 CORRECTED\n")
        self.assertEqual(self.process(self.libri, 20).processed_windows, 0)
        self.assertEqual(self.catalog.db.execute(
            "SELECT transcript FROM recording_metadata WHERE subset='dev-clean'").fetchone()[0], "CORRECTED")
        stats = self.process(self.libri, 20)
        self.assertEqual((stats.reused_windows, stats.processed_windows), (2, 0))
        self.assertEqual(self.catalog.search(self.path, 5, 20)[1][1], ("librispeech", 2))
        self.estimator.version = "catalog-test-v2"
        self.assertEqual(self.process(self.libri, 20).processed_windows, 2)
        self.assertEqual(self.catalog.search(self.path, 5, 20)[1][1], ("librispeech", 2))

    def test_silence_is_checkpointed_but_omitted_from_search(self):
        sf.write(self.ami_path, np.zeros(16000), 8000)
        estimator = NoisinessEstimator(self.root / "models")
        with patch.object(estimator, "_load", side_effect=AssertionError("Unexpected model load")):
            with sf.SoundFile(self.ami_path) as audio:
                self.assertEqual(estimator.score(audio, Window(0, 4000)), (None, "digital_silence"))
            pipeline = DatasetPipeline(self.catalog, estimator)
            self.assertEqual(self.process(self.ami, 10, pipeline).unavailable_windows, 1)
            self.assertEqual(self.process(self.ami, 10, pipeline).reused_windows, 1)
        self.assertEqual(self.catalog.search(self.path, 0, 10)[2], [])

    def test_help_lists_only_processing_options_without_audio_dependencies(self):
        script = Path(__file__).resolve().parents[2] / "process_dataset.py"
        result = subprocess.run(
            [sys.executable, "-E", "-S", str(script), "--help"],
            cwd=self.root, capture_output=True, text=True, check=True,
        )
        self.assertEqual(set(re.findall(r"--[\w-]+", result.stdout)), {"--help", "--mpd", "--workers"})

    def test_processing_overrides_apply_to_one_run(self):
        processor = DatasetProcessor(self.root)
        with patch("process_dataset.WorkerPool.available_cpus", return_value=3), \
                patch.object(processor, "process", return_value=0) as process:
            self.assertEqual(processor.run(["--mpd", "5.5", "--workers", "2"]), 0)
            process.assert_called_once_with(5.5, 2)
            self.assertEqual(processor.run([]), 0)
            process.assert_called_with(60, 3)

    def test_bad_arguments_never_start_processing(self):
        processor = DatasetProcessor(self.root)
        with patch.object(processor, "process") as process, redirect_stderr(io.StringIO()):
            for args in (["--mpd", "0"], ["--mpd", "-1"], ["--mpd", "nan"], ["--mpd", "inf"],
                         ["--workers", "0"], ["--workers", "1.5"], ["--search-noisy"], ["--export-results"]):
                with self.subTest(args=args), self.assertRaises(SystemExit) as error:
                    processor.run(args)
                self.assertEqual(error.exception.code, 2)
            process.assert_not_called()

    def test_processors_have_independent_paths_and_readers_do_not_create_missing_catalogs(self):
        first = DatasetProcessor(self.root / "first")
        second = DatasetProcessor(self.root / "second")
        root = (self.root / "first").resolve()
        self.assertEqual(first.paths, {
            "project_root": root,
            "models": root / "resources/models",
            "results": root / "results",
            "cache": root / "work/cache",
            "site": root / "work/site",
            "database": root / "results/audio_metadata.sqlite",
            "nisqa_model": root / "resources/models/nisqa",
            "ami": root / "resources/datasets/ami",
            "librispeech": root / "resources/datasets/librispeech/dev-clean",
        })
        self.assertNotEqual(first.paths["database"], second.paths["database"])
        with self.assertRaisesRegex(FileNotFoundError, "Run python process_dataset.py"):
            SQLiteCatalog.search(first.paths["database"], None, 10)
        with self.assertRaisesRegex(FileNotFoundError, "Run python process_dataset.py"):
            SQLiteCatalog.export_results(first.paths["database"], first.paths["results"], ["ami"])
        self.assertFalse(root.exists())

    def test_export_reads_active_clips_without_audio_or_inference(self):
        self.process(self.ami, 15)
        self.process(self.libri, 20)
        self.ami_path.rename(self.ami_path.with_suffix(".moved"))
        results = self.root / "results"
        SQLiteCatalog.export_results(self.path, results, ["ami", "librispeech"])
        ami = results / "ami/measurements.jsonl"
        clips = [json.loads(line) for line in ami.read_text().splitlines()]
        self.assertEqual([(row["start_ms"], row["end_ms"]) for row in clips], [(0, 7500), (7500, 15000)])
        self.assertTrue(all(row["recording"] == "M1" and row["dataset"] == "ami" for row in clips))
        self.assertIsNone(clips[0]["pitch_hz"])
        book = json.loads((results / "librispeech/measurements.jsonl").read_text().splitlines()[0])
        self.assertEqual(book["recording_transcript"], "SOME WORDS")
        self.assertEqual(book["dataset"], "librispeech")

    def test_renamed_datasets_support_previous_catalog_paths_and_shared_annotations(self):
        paths = DatasetProcessor(self.root).paths
        base = paths["ami"].parent
        for dataset, previous, current in (
            ("ami", "M1.Mix-Headset.wav", "ami/M1.Mix-Headset.wav"),
            ("librispeech", "LibriSpeech/dev-clean/a/book.flac", "librispeech/dev-clean/a/book.flac"),
        ):
            self.assertEqual(media_path(paths, dataset, base / previous), base / current)
            self.assertEqual(media_path(paths, dataset, base / current), base / current)
        with self.assertRaisesRegex(ValueError, "Unexpected media path"):
            media_path(paths, "ami", self.root / "outside.wav")
        paths["ami"].mkdir(parents=True)
        (base / "annotations.zip").touch()
        self.assertEqual(annotation_archive(paths["ami"]), base / "annotations.zip")
        (paths["ami"] / "annotations.zip").touch()
        self.assertEqual(annotation_archive(paths["ami"]), paths["ami"] / "annotations.zip")

    def test_command_keeps_both_selections_consistent_after_failed_import(self):
        processor = DatasetProcessor(self.root)
        processor.min_per_dataset = 1
        processor.paths.update(database=self.path, ami=self.ami.root, librispeech=self.libri.root)
        with patch("processing.audio.noisiness.NoisinessEstimator", return_value=self.estimator), \
                patch("processing.workers.ProcessPoolExecutor", side_effect=lambda max_workers, **kw: ThreadPoolExecutor(max_workers)), \
                patch("processing.audio.clip_acoustics.ClipAcoustics.compute", return_value={"info": {}, "scores": np.zeros((2, 500))}) as analyze, \
                patch("processing.audio.clip_acoustics.ClipAcoustics.unpack", return_value={"info": {}, "scores": np.zeros((2, 500))}), \
                patch("processing.audio.clip_acoustics.ClipAcoustics.measure", return_value=(None,) * 6), \
                patch("processing.reports.build_topic_index") as topics, \
                redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            def check_stage(rows, db, *args, **kwargs):
                self.assertEqual(db.execute("SELECT count(*) FROM pending_published_summaries").fetchone()[0], 2)
                return dict(encoder="test", dimensions=64, stopWords=[], vectors=[[1]*64],
                            entries={row["id"]: dict(vector=0, label="book", labelVector=0) for row in rows}, labeler=None, verifier="test")

            topics.side_effect = check_stage
            self.assertEqual(processor.run(["--workers", "4"]), 0)
            self.assertEqual(topics.call_count, 2)
            self.assertEqual(analyze.call_count, 2)
            book = self.catalog.db.execute("SELECT summary FROM active_recording_summaries WHERE dataset='librispeech'").fetchone()
            self.assertEqual(json.loads(book[0])["topics"][0]["label"], "book")
            self.assertFalse(list(processor.paths["results"].rglob("*.json*")))
            self.assertTrue((processor.paths["results"] / "embeddings.sqlite").is_file())
            def active():
                return self.catalog.db.execute("""SELECT DISTINCT summary FROM recording_summaries
                    JOIN segments USING(revision_id) JOIN active_windows ON segment_id=segments.id
                    ORDER BY summary""").fetchall()
            previous = active()
            self.assertEqual(len(previous), 2)
            self.assertEqual(self.catalog.db.execute("SELECT count(*) FROM active_recording_summaries").fetchone()[0], 2)
            self.assertEqual(self.catalog.db.execute("SELECT transcript FROM topic_annotations").fetchone()[0], "SOME WORDS")
            published = self.catalog.db.execute("SELECT * FROM active_embeddings ORDER BY dataset").fetchall()
            self.assertEqual(len(published), 2)
            # Failure after one vector generation is durable must leave the old selection visible.
            def interrupted(rows, db, *args, **kwargs):
                if rows:
                    raise RuntimeError("interrupted during indexing")
                return dict(check_stage(rows, db), encoder="changed")
            topics.side_effect = interrupted
            self.transcript.write_text("7-123-0001 REVISED TRANSCRIPT\n")
            self.assertEqual(processor.run([]), 1)
            self.assertEqual(self.catalog.db.execute("SELECT * FROM active_embeddings ORDER BY dataset").fetchall(), published)
            self.assertEqual(self.catalog.db.execute("SELECT transcript FROM topic_annotations").fetchone()[0], "SOME WORDS")
            self.assertEqual(active(), previous)
            self.assertEqual(analyze.call_count, 2)
            self.assertEqual(self.catalog.db.execute("SELECT count(*) FROM summary_checkpoints").fetchone()[0], 3)
            topics.side_effect = check_stage
            self.write_track(self.ami_path, 20, sign=-1)
            self.estimator.version = "new-scorer"
            metadata = self.transcript
            backup = metadata.with_suffix(".backup")
            metadata.rename(backup)
            self.assertEqual(processor.run([]), 1)
            self.assertEqual(active(), previous)
            versions = self.catalog.db.execute("SELECT DISTINCT version FROM searchable_noisiness").fetchall()
            self.assertEqual([r[0] for r in versions], ["catalog-test-v1"])
            backup.rename(metadata)
            calls = self.estimator.calls
            self.assertEqual(processor.run([]), 0)
            self.assertNotEqual(active(), previous)
            self.assertEqual(self.estimator.calls - calls, 2)
            # Search is read-only and independent of the corpus inputs and model cache.
            shutil.rmtree(self.libri.root)
            _, counts, _ = SQLiteCatalog.search(self.path, None, 10, "librispeech")
            self.assertEqual(counts, [("librispeech", 1)])
