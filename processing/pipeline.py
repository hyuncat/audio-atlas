"""Plan selections, score windows in threads and analyze full recordings in processes."""
import hashlib
import os
from contextlib import contextmanager
from dataclasses import dataclass, field
from fractions import Fraction
from collections import defaultdict

from processing.audio.windows import Window, NisqaWindowPlanner
from processing.datasets.sources import SourceRecording
from processing.workers import WorkerPool


@dataclass(frozen=True)
class RecordingInput:
    source: SourceRecording
    frames: int
    samplerate: int
    channels: int
    stamp: tuple

    @staticmethod
    def file_stamp(stream):
        stat = os.fstat(stream.fileno())
        return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns

    @classmethod
    def inspect(cls, source):
        from soundfile import SoundFile

        with source.path.open("rb") as stream:
            stamp = cls.file_stamp(stream)
            with SoundFile(stream) as audio:
                if audio.frames <= 0:
                    raise ValueError(f"Empty audio: {source.path}")
                recording = cls(source, audio.frames, audio.samplerate, audio.channels, stamp)
            recording.check(stream)
            return recording

    @contextmanager
    def open(self):
        with self.source.path.open("rb") as stream:
            self.check(stream)
            yield stream
            self.check(stream)

    @contextmanager
    def open_audio(self):
        from soundfile import SoundFile

        # Each worker needs its own seek position on the verified recording.
        with self.open() as stream, SoundFile(stream) as audio:
            yield audio

    def check(self, stream):
        if self.file_stamp(stream) != self.stamp:
            raise ValueError(f"Source changed during import: {self.source.path}. Run the command again.")

    def digest(self):
        with self.open() as stream:
            return hashlib.file_digest(stream, "sha256").hexdigest()


@dataclass(frozen=True)
class ScoreJob:
    dataset: str
    recording: RecordingInput
    window: Window
    segment_id: int


@dataclass
class ImportStats:
    seconds: Fraction = Fraction(0)
    recordings: int = 0
    skipped_recordings: int = 0
    processed_windows: int = 0
    reused_windows: int = 0
    unavailable_windows: int = 0


@dataclass(frozen=True)
class RecordingJob:
    dataset: str
    recording: RecordingInput
    revision: int
    digest: str


@dataclass(frozen=True)
class AcousticTask:
    job: RecordingJob
    cached: bool
    summary_version: str | None
    clips: list[ScoreJob]


@dataclass
class DatasetSelection:
    dataset: str
    version: str
    metadata: list = field(default_factory=list)
    windows: list[int] = field(default_factory=list)
    stats: ImportStats = field(default_factory=ImportStats)
    pending: list[ScoreJob] = field(default_factory=list)
    recordings: list[RecordingJob] = field(default_factory=list)
    clip_summaries: list[ScoreJob] = field(default_factory=list)


class DatasetPipeline:
    def __init__(self, catalog, estimator, workers=1, acoustics=None, reports=None):
        self.catalog = catalog
        self.estimator = estimator
        self.acoustics = acoustics
        self.reports = reports
        self.workers = WorkerPool(workers)

    def prepare(self, dataset, seconds) -> DatasetSelection:
        """Plan and score a single dataset for callers using the original API."""
        selection = self.plan(dataset, seconds)
        errors = self.score([selection])
        if errors:
            raise errors[dataset.key]
        return selection

    def plan(self, dataset, seconds):
        budget = Fraction(str(seconds))
        if budget <= 0:
            raise ValueError("The duration budget must be positive")
        selection = DatasetSelection(dataset.key, self.estimator.version)
        selected = []
        seen = set()
        for source in dataset.recordings():
            if source.key in seen:
                raise ValueError(f"Duplicate {dataset.key} recording key: {source.key}")
            seen.add(source.key)
            recording = RecordingInput.inspect(source)
            available = (budget - selection.stats.seconds) * recording.samplerate
            if dataset.key == "librispeech" and recording.frames > available:
                # The transcript covers the entire utterance. Stop before a partial one.
                break
            remaining = round(available)
            frames = min(recording.frames, remaining)
            if frames == 0:
                break
            selected.append((recording, frames))
            selection.stats.seconds += Fraction(frames, recording.samplerate)
            if frames == remaining:
                break
        if not selected and not (dataset.key == "librispeech" and seen):
            raise ValueError(f"No {dataset.key} recordings found in {dataset.root}")

        # Hash only recordings inside the budget. Retain source order for catalog IDs.
        digests = {recording.source.key: future.result() for recording, future in
                   self.workers.completed(RecordingInput.digest, (r for r, _ in selected))}
        for recording, frames in selected:
            self._plan_recording(selection, recording, frames, digests[recording.source.key])
        return selection

    def _plan_recording(self, selection, recording, frames, digest):
        source = recording.source
        record_id, revision = self.catalog.revision(selection.dataset, source, digest, recording, selection.version)
        selection.recordings.append(RecordingJob(selection.dataset, recording, revision, digest))
        windows = list(NisqaWindowPlanner.windows(frames, recording.samplerate))
        acoustic_done = self.catalog.acoustic_checkpoints(revision, self.acoustics.version) if self.acoustics else set()
        pending_before = len(selection.pending)
        for window, key, finished in self.catalog.plan_windows(revision, selection.version, windows):
            selection.windows.append(key)
            if self.acoustics and key not in acoustic_done:
                selection.clip_summaries.append(ScoreJob(selection.dataset, recording, window, key))
            if finished:
                selection.stats.reused_windows += 1
            else:
                selection.pending.append(ScoreJob(selection.dataset, recording, window, key))
        selection.stats.skipped_recordings += int(len(selection.pending) == pending_before)
        selection.stats.recordings += 1
        selection.metadata.append((record_id, str(source.path.resolve()), source.subset, source.transcript))

    def score(self, selections):
        by_dataset = {s.dataset: s for s in selections}
        errors = {}
        jobs = (job for selection in selections for job in selection.pending if job.dataset not in errors)
        for job, future in self.workers.completed(self._score_window, jobs):
            try:
                scores, reason = future.result()
            except (OSError, ValueError, RuntimeError) as exc:
                errors.setdefault(job.dataset, exc)
                continue
            selection = by_dataset[job.dataset]
            self.catalog.checkpoint(job.segment_id, selection.version, scores, reason)
            selection.stats.processed_windows += 1
            selection.stats.unavailable_windows += int(reason is not None)
        if self.acoustics:
            self._recording_profiles([s for s in selections if s.dataset not in errors], errors)
        return errors

    def _recording_profiles(self, selections, errors):
        version = self.acoustics.profile_version
        if self.reports:
            self.catalog.stage_reports()
        clips = defaultdict(list)
        for selection in selections:
            for clip in selection.clip_summaries:
                clips[clip.recording].append(clip)

        tasks = []
        for selection in selections:
            for job in selection.recordings:
                cached = self.catalog.has_profile(job.revision, version)
                key = self.reports.version(job) if self.reports else None
                ready = not self.reports or self.catalog.select_summary(job.revision, key)
                windows = clips[job.recording]
                if not cached or not ready:
                    tasks.append(AcousticTask(job, cached, key, windows))
                elif windows:
                    data = self.catalog.recording_profile(job.revision, version)
                    self._save_clips(job, data, windows, errors)
        if not tasks:
            return

        pending = (task for task in tasks if task.job.dataset not in errors)
        if self.reports:
            for task, future in self.workers.completed(self.reports.analyze, pending, processes=True):
                try:
                    data, summary, values = future.result()
                except (OSError, ValueError, RuntimeError, ImportError) as exc:
                    errors.setdefault(task.job.dataset, exc)
                    continue
                self.catalog.save_profile(task.job.revision, version, data, summary_version=task.summary_version,
                                          summary=summary, clips=values)
        else:
            # Profile-only callers do not request transcript or annotation processing.
            for job, future in self.workers.completed(self.acoustics.analyze, (t.job for t in pending), processes=True):
                try:
                    data = future.result()
                except (OSError, ValueError, RuntimeError, ImportError) as exc:
                    errors.setdefault(job.dataset, exc)
                    continue
                self.catalog.save_profile(job.revision, version, data)
                self._save_clips(job, data, clips[job.recording], errors)

    def _save_clips(self, job, data, clips, errors):
        try:
            profile = self.acoustics.unpack(data)
            for clip in clips:
                values = self.acoustics.measure(profile, clip.window, job.recording.samplerate)
                self.catalog.save_acoustics(clip.segment_id, self.acoustics.version, values)
        except (OSError, ValueError, RuntimeError) as exc:
            errors.setdefault(job.dataset, exc)

    def _score_window(self, job):
        with job.recording.open_audio() as audio:
            return self.estimator.score(audio, job.window)
