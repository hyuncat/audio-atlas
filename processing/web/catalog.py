"""Project the active selection into the public schema shared by both website builds."""
import base64
import gzip
import json
import sqlite3
from collections import defaultdict
from contextlib import closing, contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import NamedTuple

from processing.datasets.sources import DATASETS, media_path
from processing.meetings import annotation_archive
from processing.meetings.alignment import SpeakerTimeline, count_words, word_midpoints
from processing.meetings.mix import MixProsody
from processing.storage.catalog import SQLiteCatalog
from processing.storage.embeddings import browser_descriptions


@dataclass(frozen=True)
class RecordingAsset:
    dataset: str
    recording: str
    path: Path
    digest: str
    rate: int
    frames: int
    selected_frames: int

    @property
    def key(self):
        return self.digest + self.path.suffix.lower()

    @property
    def duration_ms(self):
        return self.milliseconds(self.selected_frames)

    def milliseconds(self, frame):
        # Match SQLite's round() at positive half-millisecond boundaries.
        return (frame * 2000 + self.rate) // (2 * self.rate)


class ScoredWindow(NamedTuple):
    start: int
    end: int
    key: int
    scores: tuple
    acoustics: tuple


def utterance_segment(asset, track, windows, summary, transcript):
    windows.sort(key=lambda w: w.start)
    if windows[0].start != 0 or windows[-1].end != asset.frames or any(
        left.end != right.start for left, right in zip(windows, windows[1:])
    ):
        raise ValueError(f"Incomplete active selection for {asset.recording}")
    scores = []
    for values in zip(*(window.scores for window in windows)):
        score = None
        if all(value is not None for value in values):
            score = sum(value * (w.end - w.start) for value, w in zip(values, windows)) / asset.frames
        scores.append(score)
    # Medians, ranges and dB ratios must be measured over the whole recording.
    fields = ("volume_dbfs", "volume_range_db", "pitch_hz", "pitch_range_hz", "snr_db", "voiced_span_ms")
    acoustics = windows[0].acoustics if len(windows) == 1 else tuple(summary.get(f) for f in fields)
    words = len(transcript.split())
    span = acoustics[-1] or asset.duration_ms
    return (windows[0].key, track, 0, asset.duration_ms, scores[0], *acoustics,
            round(60000 * words / span, 2), 1, words, *scores[1:])


class WebCatalog:
    def __init__(self, paths: dict[str, Path]):
        self.paths = paths

    @contextmanager
    def open(self):
        """Keep catalog rows, media and meeting metadata on one SQLite snapshot."""
        with closing(SQLiteCatalog.open_readonly(self.paths["database"])) as source:
            source.execute("BEGIN")
            yield source

    def snapshot(self):
        with self.open() as source, closing(sqlite3.connect(":memory:")) as web:
            recordings = self.populate(source, web)
            return {"snapshot": base64.b64encode(web.serialize()).decode("ascii"),
                    "media": {asset.key: str(asset.path) for asset in recordings}}

    @staticmethod
    def annotated_topics(source, web):
        web.execute("""CREATE TABLE ami_topics (
            media TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, topic TEXT NOT NULL,
            PRIMARY KEY(media,start_ms,end_ms,topic)
        ) STRICT, WITHOUT ROWID""")
        web.execute("""CREATE TABLE ami_mix (
            media TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL,
            level REAL, levelRange REAL, pitch REAL, pitchRange REAL, PRIMARY KEY(media,start_ms,end_ms)
        ) STRICT, WITHOUT ROWID""")
        if not source.execute("SELECT 1 FROM sqlite_schema WHERE name='recording_summaries'").fetchone():
            return
        rows = source.execute("""SELECT v.sha256, rs.meeting_report FROM recording_summaries rs
            JOIN audio_revisions v ON v.id=rs.revision_id JOIN recordings r ON r.id=v.recording_id
            WHERE r.dataset='ami' AND rs.meeting_report IS NOT NULL AND EXISTS (
                SELECT 1 FROM active_windows w JOIN segments s ON w.segment_id=s.id WHERE s.revision_id=v.id)""")
        for digest, report in rows:
            report = json.loads(gzip.decompress(report))
            records = report["records"]
            web.executemany("INSERT OR IGNORE INTO ami_topics VALUES (?,?,?,?)",
                            ((digest + ".wav", r["start_ms"], r["end_ms"], r["topic"])
                             for r in records if r.get("topic")))
            mix = MixProsody(report)
            bounds = {(r["start_ms"], r["end_ms"]) for r in records}
            bounds.update((r["start"], r["end"]) for r in report.get("overlaps", []))
            duration = max((end for _, end in bounds), default=0)
            for event in report.get("laughter", {}).get("events", []):
                a, b = event["start"], event["end"]
                bounds.add((a, b) if a < b else (max(0, a - 1000), min(duration, b + 1000)))
            for start, end in sorted(bounds):
                values = mix.between(start, end)
                if values:
                    web.execute("INSERT INTO ami_mix VALUES (?,?,?,?,?,?,?)", (digest + ".wav", start, end,
                                *(values.get(k) for k in ("level", "levelRange", "pitch", "pitchRange"))))

    def populate(self, source, web, *, publishing=False, noisiness_only=False):
        """Keep each transcript once and expose measurements through a lightweight view."""
        recordings = {}
        metadata = {}
        meeting_words = {}
        utterances = defaultdict(list)
        cutoff = SQLiteCatalog.noisy_cutoff(source)
        # The downloadable preview keeps just noisiness. The website also serves four quality filters.
        ratings = () if noisiness_only else ("quality_mos", "discontinuity_mos", "coloration_mos", "loudness_mos")
        definitions = "".join(f", {name} REAL" for name in ratings)
        fields = "".join(f", s.{name}" for name in ratings)
        web.executescript(f"""
            PRAGMA foreign_keys=ON;
            CREATE TABLE recordings (
                id INTEGER PRIMARY KEY, dataset TEXT NOT NULL, source_id TEXT NOT NULL,
                media TEXT NOT NULL, duration_ms INTEGER NOT NULL CHECK(duration_ms>0),
                transcript TEXT NOT NULL CHECK(length(trim(transcript,char(9,10,11,12,13,32,160)))>0),
                speech_intervals_ms TEXT, timed_words TEXT,
                UNIQUE(dataset, source_id)
            ) STRICT;
            CREATE TABLE segments (
                id INTEGER PRIMARY KEY, recording_id INTEGER NOT NULL REFERENCES recordings,
                start_ms INTEGER NOT NULL CHECK(start_ms>=0), end_ms INTEGER NOT NULL CHECK(end_ms>start_ms),
                noisiness_mos REAL, volume_dbfs REAL, volume_range_db REAL, pitch_hz REAL, pitch_range_hz REAL,
                snr_db REAL, voiced_span_ms INTEGER, speaking_rate_wpm REAL, speakers INTEGER, word_count INTEGER{definitions},
                UNIQUE(recording_id, start_ms)
            ) STRICT;
            CREATE VIEW clips AS
                SELECT s.id, r.dataset, r.source_id, s.start_ms, s.end_ms,
                       s.noisiness_mos AS noise_score,
                       -- Search timed meeting passages separately from the full meeting transcript.
                       CASE WHEN r.dataset='ami' AND s.end_ms-s.start_ms<r.duration_ms
                            THEN NULL ELSE r.transcript END AS transcript,
                       r.media, s.volume_dbfs, s.volume_range_db, s.pitch_hz, s.pitch_range_hz,
                       s.snr_db, s.speaking_rate_wpm, s.speakers, s.word_count,
                       (s.start_ms=0 AND s.end_ms=r.duration_ms) AS whole_recording,
                       s.noisiness_mos, s.voiced_span_ms{fields},
                       coalesce((SELECT d.label FROM topic_descriptions d
                                 WHERE d.dataset=r.dataset AND d.passage_id=r.source_id
                                   AND (r.dataset='librispeech' OR (s.start_ms=0 AND s.end_ms=r.duration_ms))),
                                (SELECT a.topic FROM ami_topics a WHERE a.media=r.media
                                   AND a.start_ms<=s.start_ms AND s.end_ms<=a.end_ms
                                 ORDER BY a.end_ms-a.start_ms, a.topic LIMIT 1)) AS topic
                FROM segments s JOIN recordings r ON s.recording_id=r.id;
            CREATE VIEW settings AS SELECT {float(cutoff)} AS noisy_max_mos;
        """)
        has_acoustics = source.execute(
            "SELECT 1 FROM sqlite_schema WHERE type='view' AND name='searchable_acoustics'").fetchone()
        values = SQLiteCatalog.acoustic_columns(source) if has_acoustics else "NULL,NULL,NULL,NULL,NULL,NULL"
        join = "LEFT JOIN searchable_acoustics a ON a.segment_id=s.id" if has_acoustics else ""
        quality = ", " + SQLiteCatalog.quality_columns(source) if ratings else ""
        rows = source.execute(f"""
            SELECT s.id, r.id, r.dataset, r.native_key, s.start_frame, s.end_frame, md.transcript,
                   {values}, v.sha256, md.source_path, m.raw_noisiness_mos,
                   v.sample_rate, v.frames, max(s.end_frame) OVER recording,
                   s.start_frame = lag(s.end_frame, 1, 0) OVER (recording ORDER BY s.start_frame){quality}
            FROM active_windows w JOIN segments s ON s.id=w.segment_id
            JOIN measurements m ON m.segment_id=s.id AND m.version=w.version
            JOIN audio_revisions v ON v.id=s.revision_id JOIN recordings r ON r.id=v.recording_id
            JOIN recording_metadata md ON md.recording_id=r.id {join}
            WINDOW recording AS (PARTITION BY s.revision_id)
        """)
        placeholders = ",".join("?" for _ in range(14 + len(ratings)))
        for (key, track, dataset, recording, start, end, transcript,
             volume, volume_range, pitch, pitch_range, snr, voiced_span, digest, local_path,
             raw_mos, sample_rate, frames, selected, contiguous, *predictions) in rows:
            if dataset not in DATASETS:
                continue
            if publishing and (not contiguous or not 0 < selected <= frames):
                raise ValueError(f"Incomplete active selection for {recording}")
            if dataset == "librispeech" and selected != frames:
                # Older catalogs may have stopped in the middle of the final utterance.
                continue
            if track not in recordings:
                path = media_path(self.paths, dataset, local_path)
                asset = RecordingAsset(dataset, recording, path, digest, sample_rate, frames, selected)
                if not transcript or not transcript.strip():
                    raise ValueError(f"Missing transcript for {dataset}/{recording}")
                recordings[track] = asset
                summary = SQLiteCatalog.saved_summary(source, dataset, recording, digest)
                metadata[track] = summary, transcript
                intervals = summary.get("speech_intervals_ms")
                timed_words = None
                if dataset == "ami":
                    timed_words = SpeakerTimeline.recording_words(annotation_archive(self.paths["ami"]), recording)
                    meeting_words[track] = word_midpoints(timed_words) if timed_words is not None else None
                web.execute("INSERT INTO recordings VALUES (?,?,?,?,?,?,?,?)",
                            (track, dataset, recording, asset.key, asset.milliseconds(frames), transcript,
                             json.dumps(intervals, separators=(",", ":")) if intervals is not None else None,
                             json.dumps(timed_words, separators=(",", ":")) if timed_words is not None else None))
            asset = recordings[track]
            if asset.digest != digest:
                raise ValueError(f"Multiple active audio revisions for {recording}")
            if dataset == "librispeech":
                utterances[track].append(ScoredWindow(start, end, key, (raw_mos, *predictions),
                                                      (volume, volume_range, pitch, pitch_range, snr, voiced_span)))
                continue
            start_ms, end_ms = asset.milliseconds(start), asset.milliseconds(end)
            words = None
            if meeting_words[track] is not None:
                words = count_words(meeting_words[track], start_ms, end_ms)
            elif start == 0 and end == frames:
                words = len(transcript.split())
            rate = round(60000 * words / (end_ms - start_ms), 2) if words is not None else None
            web.execute(f"INSERT INTO segments VALUES ({placeholders})",
                        (key, track, start_ms, end_ms, raw_mos,
                         volume, volume_range, pitch, pitch_range, snr, voiced_span, rate, None, words, *predictions))
        for track, windows in utterances.items():
            web.execute(f"INSERT INTO segments VALUES ({placeholders})",
                        utterance_segment(recordings[track], track, windows, *metadata[track]))
        browser_descriptions(source, web)
        self.annotated_topics(source, web)
        web.commit()
        return list(recordings.values())
