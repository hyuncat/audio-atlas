"""Project the active selection into the public schema shared by both website builds."""
import base64
import sqlite3
from contextlib import closing, contextmanager
from dataclasses import dataclass
from pathlib import Path

from processing.datasets.sources import DATASETS, media_path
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

    def populate(self, source, web, *, publishing=False, noisiness_only=False):
        """Keep each transcript once and expose measurements through a lightweight view."""
        recordings = {}
        cutoff, = source.execute("SELECT min_noise_score FROM filter_presets WHERE name='noisy'").fetchone() or (None,)
        if not isinstance(cutoff, (int, float)) or not 0 <= cutoff <= 1:
            raise ValueError("Missing noisy filter preset")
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
                UNIQUE(dataset, source_id)
            ) STRICT;
            CREATE TABLE segments (
                id INTEGER PRIMARY KEY, recording_id INTEGER NOT NULL REFERENCES recordings,
                start_ms INTEGER NOT NULL CHECK(start_ms>=0), end_ms INTEGER NOT NULL CHECK(end_ms>start_ms),
                noisiness_mos REAL, volume_dbfs REAL, volume_range_db REAL, pitch_hz REAL, pitch_range_hz REAL,
                snr_db REAL, voiced_span_ms INTEGER, speaking_rate_wpm REAL, speakers INTEGER{definitions},
                UNIQUE(recording_id, start_ms)
            ) STRICT;
            CREATE VIEW clips AS
                SELECT s.id, r.dataset, r.source_id, s.start_ms, s.end_ms,
                       (5.0-min(5.0,max(1.0,s.noisiness_mos)))/4.0 AS noise_score,
                       -- Search timed meeting passages separately from the full meeting transcript.
                       CASE WHEN r.dataset='ami' AND s.end_ms-s.start_ms<r.duration_ms
                            THEN NULL ELSE r.transcript END AS transcript,
                       r.media, s.volume_dbfs, s.volume_range_db, s.pitch_hz, s.pitch_range_hz,
                       s.snr_db, s.speaking_rate_wpm, s.speakers,
                       (s.start_ms=0 AND s.end_ms=r.duration_ms) AS whole_recording,
                       s.noisiness_mos, s.voiced_span_ms{fields}
                FROM segments s JOIN recordings r ON s.recording_id=r.id;
            CREATE VIEW settings AS SELECT {float(cutoff)} AS noisy_cutoff;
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
        placeholders = ",".join("?" for _ in range(13 + len(ratings)))
        for (key, track, dataset, recording, start, end, transcript,
             volume, volume_range, pitch, pitch_range, snr, voiced_span, digest, local_path,
             raw_mos, sample_rate, frames, selected, contiguous, *predictions) in rows:
            if dataset not in DATASETS:
                continue
            if publishing and (not contiguous or not 0 < selected <= frames):
                raise ValueError(f"Incomplete active selection for {recording}")
            if track not in recordings:
                path = media_path(self.paths, dataset, local_path)
                asset = RecordingAsset(dataset, recording, path, digest, sample_rate, frames, selected)
                if not transcript or not transcript.strip():
                    raise ValueError(f"Missing transcript for {dataset}/{recording}")
                recordings[track] = asset
                web.execute("INSERT INTO recordings VALUES (?,?,?,?,?,?)",
                            (track, dataset, recording, asset.key, asset.milliseconds(frames), transcript))
            asset = recordings[track]
            if asset.digest != digest:
                raise ValueError(f"Multiple active audio revisions for {recording}")
            whole = start == 0 and end == frames
            rate = round(60000 * len(transcript.split()) / voiced_span, 2) if whole and voiced_span else None
            speakers = 1 if dataset == "librispeech" and (whole or pitch is not None) else None
            web.execute(f"INSERT INTO segments VALUES ({placeholders})",
                        (key, track, asset.milliseconds(start), asset.milliseconds(end), raw_mos,
                         volume, volume_range, pitch, pitch_range, snr, voiced_span, rate, speakers, *predictions))
        browser_descriptions(source, web)
        web.commit()
        return list(recordings.values())
