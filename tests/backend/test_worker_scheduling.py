"""Scheduling checks using synthetic jobs; no audio decoding or model inference."""
import os
import sqlite3
import tempfile
import unittest
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from threading import Barrier, get_ident
from types import SimpleNamespace
from unittest.mock import Mock, patch

from processing.audio.noisiness import NisqaScores, NoisinessEstimator
from processing.audio.windows import Window
from processing.datasets.sources import SourceRecording
from processing.pipeline import DatasetPipeline, DatasetSelection, RecordingInput, ScoreJob
from processing.storage.catalog import SQLiteCatalog
from processing.workers import WorkerPool


class RecordingDouble:
    version = "synthetic-full-track"
    profile_version = "synthetic-profile"

    def analyze(self, job):
        return f"{os.getpid()}:{job.recording.frames}".encode()

    def unpack(self, payload):
        return payload.decode().split(":")

    def measure(self, profile, window, rate):
        assert int(profile[0]) != os.getpid()
        assert int(profile[1]) == 3000
        return (None, None, 220, None, None, None)


class WorkerSchedulingTest(unittest.TestCase):
    scores = NisqaScores(4, 1.5, 3.2, 2.1, 4.5)

    @staticmethod
    def selection(dataset, keys):
        jobs = [ScoreJob(dataset, Mock(), Window(i, i + 1), i) for i in keys]
        return DatasetSelection(dataset, "test", pending=jobs)

    def test_windows_overlap_across_datasets_and_checkpoints_use_one_writer(self):
        caller = get_ident()
        gate = Barrier(3)
        catalog = Mock()
        catalog.checkpoint.side_effect = lambda *args: self.assertEqual(get_ident(), caller)
        pipeline = DatasetPipeline(catalog, Mock(), workers=3)
        selections = [self.selection("ami", [0, 1]), self.selection("librispeech", [2])]
        thread_ids = set()

        def score(job):
            thread_ids.add(get_ident())
            gate.wait(timeout=5)
            return self.scores, None

        with patch.object(pipeline, "_score_window", side_effect=score):
            self.assertEqual(pipeline.score(selections), {})
        self.assertEqual(len(thread_ids), 3)
        self.assertNotIn(caller, thread_ids)
        self.assertEqual({call.args[0] for call in catalog.checkpoint.call_args_list}, {0, 1, 2})
        self.assertEqual([s.stats.processed_windows for s in selections], [2, 1])

    def test_errors_keep_good_checkpoints_and_cached_windows_schedule_no_jobs(self):
        catalog = Mock()
        pipeline = DatasetPipeline(catalog, Mock(), workers=1)
        bad = self.selection("ami", [1, 2, 3])
        good = self.selection("librispeech", [4])
        cached = self.selection("ami", [])
        with patch.object(pipeline, "_score_window", side_effect=[(self.scores, None), ValueError("bad file"), (self.scores, None)]) as score:
            errors = pipeline.score([bad, good])
            self.assertEqual(list(errors), ["ami"])
            self.assertEqual([call.args[0].segment_id for call in score.call_args_list], [1, 2, 4])
            self.assertEqual([call.args[0] for call in catalog.checkpoint.call_args_list], [1, 4])
            self.assertEqual(pipeline.score([cached]), {})
            self.assertEqual(score.call_count, 3)

    def test_out_of_order_results_preserve_window_ids_and_resume_only_missing_scores(self):
        with tempfile.TemporaryDirectory() as tmp, closing(SQLiteCatalog(Path(tmp) / "test.sqlite")) as catalog:
            info = SimpleNamespace(samplerate=100, frames=300, channels=1)
            _, revision = catalog.revision("ami", SimpleNamespace(key="fixture"), "fake", info, "v1")
            windows = [Window(start, start + 100) for start in (0, 100, 200)]
            planned = catalog.plan_windows(revision, "v1", windows)
            keys = [key for _, key, _ in planned]
            self.assertEqual(keys, sorted(keys))
            catalog.checkpoint(keys[2], "v1", self.scores, None)
            catalog.checkpoint(keys[0], "v1", self.scores, None)
            self.assertEqual(catalog.plan_windows(revision, "v1", windows),
                             list(zip(windows, keys, [True, False, True])))

    def test_shared_predictor_initializes_once_under_contention(self):
        estimator = NoisinessEstimator(Path("unused"))
        gate = Barrier(4)
        estimator.torch = SimpleNamespace(from_numpy=lambda data: data)
        estimator.predict = Mock(return_value=(4, 1.5, 3.2, 2.1, 4.5))

        def invoke(value):
            gate.wait(timeout=5)
            return estimator._prediction(value)

        with patch.object(estimator, "_load") as load, ThreadPoolExecutor(4) as pool:
            self.assertEqual(list(pool.map(invoke, range(4))), [self.scores] * 4)
        load.assert_called_once()
        self.assertEqual(estimator.predict.call_count, 4)

    def test_noise_only_upgrade_resumes_all_scores_without_repeating_acoustics(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / "pilot.sqlite"
            estimator = NoisinessEstimator(root / "unused")
            old_version = estimator.version.removesuffix("/all-scores-v1")
            with closing(sqlite3.connect(path)) as db:
                for name in ("001_catalog.sql", "002_acoustics.sql"):
                    db.executescript((Path(__file__).resolve().parents[2] / "processing/storage" / name).read_text())
                db.execute("INSERT INTO feature_versions VALUES (?, 'noisiness')", (old_version,))
                db.execute("INSERT INTO recordings VALUES (1,'ami','sample')")
                db.execute("INSERT INTO recording_metadata VALUES (1,'old.wav','',NULL,NULL,NULL)")
                db.execute("INSERT INTO audio_revisions VALUES (1,1,'digest',100,2000,1)")
                for key in (1, 2):
                    db.execute("INSERT INTO segments VALUES (?,1,?,?)", (key, (key-1)*1000, key*1000))
                    db.execute("INSERT INTO measurements VALUES (?,?,3,NULL)", (key, old_version))
                    db.execute("INSERT INTO active_windows VALUES (?,?)", (key, old_version))
                    db.execute("INSERT INTO clip_acoustics VALUES (?, 'existing', 1,2,3,4,5,6)", (key,))
                db.commit()
            source = SourceRecording("sample", root / "sample.wav")
            dataset = SimpleNamespace(key="ami", root=root, recordings=lambda: iter([source]))
            with closing(SQLiteCatalog(path)) as catalog, \
                    patch.object(RecordingInput, "inspect", return_value=RecordingInput(source, 2000, 100, 1, ())), \
                    patch.object(RecordingInput, "digest", return_value="digest"):
                catalog.save_profile(1, "existing", b"profile")
                pipeline = DatasetPipeline(catalog, estimator, acoustics=SimpleNamespace(version="existing", profile_version="existing"))
                first = pipeline.plan(dataset, 20)
                self.assertEqual(len(first.pending), 2)
                self.assertEqual(first.clip_summaries, [])
                with patch.object(pipeline, "_score_window", side_effect=[(self.scores, None), RuntimeError("stop")]):
                    self.assertIn("ami", pipeline.score([first]))
                self.assertEqual({r[0] for r in catalog.db.execute("SELECT version FROM active_windows")}, {old_version})
                retry = pipeline.plan(dataset, 20)
                self.assertEqual([job.segment_id for job in retry.pending], [2])
                with patch.object(pipeline, "_score_window", return_value=(self.scores, None)) as score:
                    self.assertEqual(pipeline.score([retry]), {})
                    score.assert_called_once()
                catalog.activate([retry])
                rows = catalog.db.execute("""SELECT raw_quality_mos, raw_noisiness_mos, raw_discontinuity_mos,
                    raw_coloration_mos, raw_loudness_mos FROM measurements JOIN active_windows USING(segment_id,version)""")
                self.assertEqual([tuple(row) for row in rows], [self.scores] * 2)
                done = pipeline.plan(dataset, 20)
                self.assertEqual((done.pending, done.clip_summaries), ([], []))

    def test_planning_preserves_budget_and_reuses_completed_windows(self):
        with tempfile.TemporaryDirectory() as tmp, closing(SQLiteCatalog(Path(tmp) / "test.sqlite")) as catalog:
            sources = [SourceRecording(key, Path(tmp) / key) for key in ("a", "b", "unused")]
            dataset = SimpleNamespace(key="ami", root=Path(tmp), recordings=lambda: iter(sources))
            estimator = SimpleNamespace(version="test")
            pipeline = DatasetPipeline(catalog, estimator, workers=3)
            # Supply only header sizes and digests. No source files or model are used.
            def inspect(source):
                return RecordingInput(source, 1100, 100, 1, ())

            with patch.object(RecordingInput, "inspect", side_effect=inspect) as headers, \
                    patch.object(RecordingInput, "digest", lambda r: r.source.key):
                first = pipeline.plan(dataset, seconds=15)
                self.assertEqual([j.window for j in first.pending], [Window(0, 1100), Window(0, 400)])
                self.assertEqual(headers.call_count, 2)
                with patch.object(pipeline, "_score_window", return_value=(self.scores, None)):
                    self.assertEqual(pipeline.score([first]), {})
                second = pipeline.plan(dataset, seconds=15)
                self.assertEqual(second.windows, first.windows)
                self.assertEqual(second.pending, [])
                self.assertEqual(second.stats.skipped_recordings, 2)

                dataset.key = "librispeech"
                for budget, expected in [(10.999, []), (11, ["a"]), (21.5, ["a"]), (22, ["a", "b"])]:
                    with self.subTest(budget=budget):
                        plan = pipeline.plan(dataset, seconds=budget)
                        self.assertEqual([j.recording.source.key for j in plan.recordings], expected)
                        self.assertEqual(plan.stats.seconds, 11 * len(expected))
                        self.assertEqual([j.window for j in plan.pending], [Window(0, 1100)] * len(expected))

    def test_backfills_only_missing_acoustics_and_resumes_without_rescoring_noise(self):
        with tempfile.TemporaryDirectory() as tmp, closing(SQLiteCatalog(Path(tmp) / "db")) as catalog:
            source = SourceRecording("clip", Path(tmp) / "clip")
            dataset = SimpleNamespace(key="ami", root=Path(tmp), recordings=lambda: iter([source]))
            original = DatasetPipeline(catalog, SimpleNamespace(version="noise-v1"))
            updated = DatasetPipeline(catalog, original.estimator, workers=1, acoustics=SimpleNamespace(version="test", profile_version="profile"))
            with patch.object(RecordingInput, "inspect", return_value=RecordingInput(source, 2000, 100, 1, ())), \
                    patch.object(RecordingInput, "digest", return_value="hash"):
                selection = original.plan(dataset, 20)
                with patch.object(original, "_score_window", return_value=(self.scores, None)):
                    self.assertEqual(original.score([selection]), {})
                catalog.activate([selection])
                fill = updated.plan(dataset, 20)
                self.assertEqual((len(fill.pending), len(fill.clip_summaries)), (0, 2))
                updated.acoustics.unpack = Mock(return_value="profile")
                updated.acoustics.measure = Mock(side_effect=[(None,) * 6, ValueError("interrupted")])
                updated.acoustics.analyze = Mock(return_value=b"profile")
                with patch("processing.workers.ProcessPoolExecutor", side_effect=lambda max_workers, **kw: ThreadPoolExecutor(max_workers)):
                    self.assertIn("ami", updated.score([fill]))
                resume = updated.plan(dataset, 20)
                self.assertEqual((len(resume.pending), len(resume.clip_summaries)), (0, 1))
                updated.acoustics.measure = Mock(return_value=(-32, 6, 200, 1, 18, 8000))
                self.assertEqual(updated.score([resume]), {})
                updated.acoustics.analyze.assert_called_once()
                updated.acoustics.measure.assert_called_once_with("profile", Window(1000, 2000), 100)
                done = updated.plan(dataset, 20)
                self.assertEqual((done.pending, done.clip_summaries), ([], []))

    def test_full_recording_profile_is_reused_when_budget_grows(self):
        with tempfile.TemporaryDirectory() as tmp, closing(SQLiteCatalog(Path(tmp) / "db")) as catalog:
            source = SourceRecording("sample", Path(tmp) / "audio")
            dataset = SimpleNamespace(key="ami", root=Path(tmp), recordings=lambda: iter([source]))
            pipeline = DatasetPipeline(catalog, SimpleNamespace(version="test"), acoustics=RecordingDouble())
            with patch.object(RecordingInput, "inspect", return_value=RecordingInput(source, 3000, 100, 1, ())), \
                    patch.object(RecordingInput, "digest", return_value="hash"), \
                    patch.object(pipeline, "_score_window", return_value=(self.scores, None)):
                first = pipeline.prepare(dataset, 5)
                self.assertEqual(len(first.windows), 1)
                with patch("processing.workers.ProcessPoolExecutor", side_effect=AssertionError("rescored")):
                    second = pipeline.prepare(dataset, 30)
                self.assertEqual(len(second.windows), 3)
                self.assertEqual(catalog.db.execute("SELECT count(*) FROM recording_profiles").fetchone()[0], 1)
                self.assertEqual(catalog.db.execute("SELECT count(*) FROM clip_acoustics").fetchone()[0], 4)

    def test_results_are_durable_before_the_next_track_finishes(self):
        with tempfile.TemporaryDirectory() as tmp, closing(SQLiteCatalog(Path(tmp) / "db")) as catalog, \
                closing(SQLiteCatalog.open_readonly(Path(tmp) / "db")) as reader:
            sources = [SourceRecording(key, Path(tmp) / key) for key in ("first", "second")]
            dataset = SimpleNamespace(key="ami", root=Path(tmp), recordings=lambda: iter(sources))
            reports = SimpleNamespace(version=lambda job: "summary-v1", analyze=Mock())
            pipeline = DatasetPipeline(catalog, SimpleNamespace(version="test"), acoustics=RecordingDouble(),
                                       workers=2, reports=reports)
            with patch.object(RecordingInput, "inspect", side_effect=lambda s: RecordingInput(s, 1000, 100, 1, ())), \
                    patch.object(RecordingInput, "digest", return_value="hash"):
                selection = pipeline.plan(dataset, 20)

            stages = []
            def completed(fn, jobs, *, processes=False):
                stages.append(processes)
                first, second = jobs
                for i, item in enumerate((first, second)):
                    future = Future()
                    if processes:
                        self.assertEqual(reader.execute("SELECT count(*) FROM measurements").fetchone()[0], 2)
                        clip, = item.clips
                        future.set_result((b"track", ("{}", None, "[]"),
                                           [(clip.segment_id, "test", *((None,) * 6))]))
                    else:
                        future.set_result((self.scores, None))
                    yield item, future
                    # A separate connection observes each commit before the next result arrives.
                    tables = ("recording_profiles", "summary_checkpoints", "clip_acoustics") if processes else ("measurements",)
                    for table in tables:
                        self.assertEqual(reader.execute(f"SELECT count(*) FROM {table}").fetchone()[0], i+1)
                    self.assertEqual(reader.execute("SELECT count(*) FROM active_windows").fetchone()[0], 0)

            with patch.object(pipeline.workers, "completed", side_effect=completed):
                self.assertEqual(pipeline.score([selection]), {})
            self.assertEqual(stages, [False, True])

    def test_native_limits_are_restored_without_setting_cache_paths(self):
        with patch.dict(os.environ, {"OPENBLAS_NUM_THREADS": "8"}, clear=True):
            with WorkerPool.processing_environment():
                self.assertEqual(os.environ["OPENBLAS_NUM_THREADS"], "1")
                self.assertEqual(os.environ["VECLIB_MAXIMUM_THREADS"], "1")
                self.assertNotIn("NUMBA_CACHE_DIR", os.environ)
                self.assertNotIn("MPLCONFIGDIR", os.environ)
            self.assertEqual(dict(os.environ), {"OPENBLAS_NUM_THREADS": "8"})

    def test_custom_cache_paths_survive_processing_errors(self):
        custom = {"NUMBA_CACHE_DIR": "custom", "MPLCONFIGDIR": "plots"}
        with patch.dict(os.environ, custom, clear=True):
            with self.assertRaisesRegex(RuntimeError, "interrupted"):
                with WorkerPool.processing_environment():
                    for name, path in custom.items():
                        self.assertEqual(os.environ[name], path)
                    raise RuntimeError("interrupted")
            self.assertEqual(dict(os.environ), custom)
