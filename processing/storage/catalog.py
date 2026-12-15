"""Store verified window results and atomically activate each dataset's selection."""
import gzip
import json
from io import BytesIO
import sqlite3
from contextlib import closing
from pathlib import Path

from processing.audio.windows import Window
from processing.storage.files import atomic_output, audio_metadata_path


class SQLiteCatalog:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.name == "audio_metadata.sqlite":
            path = audio_metadata_path(path.parent)
        self.db = sqlite3.connect(path, timeout=30)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA foreign_keys = ON")
        self.db.execute("PRAGMA journal_mode = WAL")
        # Serialize first-time initialization as well as schema version checks.
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            version = self.db.execute("PRAGMA user_version").fetchone()[0]
            migrations = [
                "001_catalog.sql", "002_acoustics.sql", "003_nisqa.sql", "004_attune.sql",
                "005_recordings.sql", "006_reports.sql", "007_summary_checkpoints.sql",
                "008_retire_corpus.sql", "009_acoustic_units.sql", "010_native_noise_mos.sql",
            ]
            if version > len(migrations):
                raise ValueError(f"Unsupported catalog schema version {version}")
            for name in migrations[version:]:
                statement = ""
                for line in Path(__file__).with_name(name).read_text().splitlines(True):
                    statement += line
                    if sqlite3.complete_statement(statement):
                        self.db.execute(statement)
                        statement = ""
                if name == "009_acoustic_units.sql":
                    self._upgrade_acoustics()
                    self._meeting_transcripts()

    def _upgrade_acoustics(self):
        """Use stored F0 samples only. No audio decoding or detector calls are needed."""
        import numpy as np
        from processing.audio.attune import grid
        from processing.meetings.prosody import upgrade_ranges

        rows = self.db.execute("""SELECT v.id, v.sample_rate, p.profile FROM audio_revisions v
            LEFT JOIN recording_profiles p ON p.revision_id=v.id AND p.version='attune-native-hmm-50ms-20ms-v2'""")
        for revision, rate, packed in rows:
            hz = None
            if packed:
                with np.load(BytesIO(packed), allow_pickle=False) as data:
                    hz = data["hz"]
            frame, hop = grid(rate)

            def spread(samples):
                if samples is None:
                    return None
                voiced = samples[np.isfinite(samples)]
                if len(voiced) >= 5:
                    return round(float(np.ptp(np.percentile(voiced, [10, 90]))), 2)

            if hz is not None:
                windows = self.db.execute("""SELECT id,start_frame,end_frame FROM segments
                    WHERE revision_id=?""", (revision,))
                for key, start, end in windows:
                    first, stop = (start + hop - 1) // hop, (end - frame) // hop + 1
                    width = spread(hz[first:stop]) if stop > first else None
                    self.db.execute("""UPDATE clip_acoustics SET pitch_range_hz=?,
                        version='attune-native-hmm-50ms-20ms-hz-v2'
                        WHERE segment_id=? AND version='attune-native-hmm-50ms-20ms-v1'""", (width, key))

            summaries = self.db.execute("""SELECT version,summary,meeting_report FROM summary_checkpoints
                WHERE revision_id=?""", (revision,)).fetchall()
            for version, text, blob in summaries:
                summary = json.loads(text)
                for old, new in (("level_dbfs", "volume_dbfs"), ("level_range_db", "volume_range_db")):
                    if old in summary:
                        summary[new] = summary.pop(old)
                if "pitch_range_semitones" in summary:
                    del summary["pitch_range_semitones"]
                    summary["pitch_range_hz"] = spread(hz)
                if blob:
                    report = json.loads(gzip.decompress(blob))
                    upgrade_ranges(report, hz)
                    blob = gzip.compress(json.dumps(report, allow_nan=False).encode(), mtime=0)
                self.db.execute("""UPDATE summary_checkpoints SET summary=?, meeting_report=?
                    WHERE revision_id=? AND version=?""", (json.dumps(summary), blob, revision, version))

    def _meeting_transcripts(self):
        rows = self.db.execute("""SELECT DISTINCT v.recording_id, c.meeting_report
            FROM published_summaries p JOIN summary_checkpoints c USING(revision_id, version)
            JOIN audio_revisions v ON v.id=c.revision_id
            WHERE c.meeting_report IS NOT NULL AND EXISTS (
                SELECT 1 FROM segments s JOIN active_windows w ON s.id=w.segment_id WHERE s.revision_id=v.id)""")
        for recording, blob in rows:
            records = json.loads(gzip.decompress(blob))["records"]
            turns = sorted((r for r in records if r["scope"] == "excerpt" and not r.get("source_excerpt")),
                           key=lambda r: (r["start_ms"], r["speaker_ids"][0], r["end_ms"], r["id"]))
            transcript = "\n".join(f'{r["speaker_ids"][0]}: {r["transcript"]}' for r in turns if r.get("transcript"))
            if transcript:
                self.db.execute("UPDATE recording_metadata SET transcript=? WHERE recording_id=? AND transcript IS NOT ?",
                                (transcript, recording, transcript))

    def stage_reports(self):
        # Connection-local staging keeps incomplete runs invisible to readers.
        for table in ("published_summaries", "topic_annotations", "active_embeddings"):
            self.db.execute(f"CREATE TEMP TABLE IF NOT EXISTS pending_{table} AS SELECT * FROM {table} WHERE 0")
            self.db.execute(f"DELETE FROM pending_{table}")
        self.db.commit()

    def has_profile(self, revision, version):
        return self.db.execute("SELECT 1 FROM recording_profiles WHERE revision_id=? AND version=?",
                               (revision, version)).fetchone() is not None

    def recording_profile(self, revision, version):
        row = self.db.execute("SELECT profile FROM recording_profiles WHERE revision_id=? AND version=?",
                              (revision, version)).fetchone()
        return row[0] if row else None

    def select_summary(self, revision, version):
        with self.db:
            self.db.execute("INSERT INTO pending_published_summaries VALUES (?,?)", (revision, version))
        return self.db.execute("SELECT 1 FROM summary_checkpoints WHERE revision_id=? AND version=?",
                               (revision, version)).fetchone() is not None

    def topic_inputs(self, revision):
        row = self.db.execute("""SELECT topics FROM pending_published_summaries
            JOIN summary_checkpoints USING(revision_id,version) WHERE revision_id=?""", (revision,)).fetchone()
        if row is None:
            raise ValueError(f"Missing summary for audio revision {revision}")
        return json.loads(row[0])

    def save_profile(self, revision, version, profile, *, summary_version=None, summary=None, clips=()):
        with self.db:
            if profile is not None:
                self.db.execute("INSERT OR IGNORE INTO recording_profiles VALUES (?,?,?)",
                                (revision, version, profile))
            if summary is not None:
                self.db.execute("INSERT OR IGNORE INTO summary_checkpoints VALUES (?,?,?,?,?)",
                                (revision, summary_version, *summary))
            self.db.executemany("INSERT OR IGNORE INTO clip_acoustics VALUES (?,?,?,?,?,?,?,?)", clips)

    def acoustic_checkpoints(self, revision, version):
        return {row[0] for row in self.db.execute("""
            SELECT a.segment_id FROM clip_acoustics a JOIN segments s ON s.id=a.segment_id
            WHERE s.revision_id=? AND a.version=?""", (revision, version))}

    def save_acoustics(self, segment_id, version, values):
        with self.db:
            self.db.execute("INSERT OR IGNORE INTO clip_acoustics VALUES (?,?,?,?,?,?,?,?)",
                            (segment_id, version, *values))

    def close(self):
        self.db.close()

    def revision(self, dataset, source, digest, info, version):
        with self.db:
            self.db.execute("INSERT OR IGNORE INTO feature_versions VALUES (?, 'nisqa')", (version,))
            self.db.execute("INSERT OR IGNORE INTO recordings(dataset,native_key) VALUES (?,?)",
                            (dataset, source.key))
            recording_id = self.db.execute("SELECT id FROM recordings WHERE dataset=? AND native_key=?",
                                           (dataset, source.key)).fetchone()[0]
            self.db.execute("""INSERT OR IGNORE INTO audio_revisions
                (recording_id,sha256,sample_rate,frames,channels) VALUES (?,?,?,?,?)""",
                            (recording_id, digest, info.samplerate, info.frames, info.channels))
            revision_id = self.db.execute("SELECT id FROM audio_revisions WHERE recording_id=? AND sha256=?",
                                          (recording_id, digest)).fetchone()[0]
        return recording_id, revision_id

    def plan_windows(self, revision_id, version, windows):
        """Assign IDs in source order, independently of worker completion order."""
        query = """SELECT s.start_frame, s.end_frame, s.id, m.segment_id IS NOT NULL
            FROM segments s LEFT JOIN measurements m ON m.segment_id=s.id AND m.version=?
            WHERE s.revision_id=?"""
        existing = {Window(start, end): (key, finished) for start, end, key, finished
                    in self.db.execute(query, (version, revision_id))}
        missing = [w for w in windows if w not in existing]
        if missing:
            with self.db:
                self.db.executemany("""INSERT OR IGNORE INTO segments(revision_id,start_frame,end_frame)
                    VALUES (?,?,?)""", ((revision_id, w.start, w.end) for w in missing))
            existing = {Window(start, end): (key, finished) for start, end, key, finished
                        in self.db.execute(query, (version, revision_id))}
        return [(window, *existing[window]) for window in windows]

    def checkpoint(self, key, version, scores, reason):
        with self.db:
            self.db.execute("""INSERT INTO measurements(
                segment_id,version,unavailable_reason,raw_quality_mos,raw_noisiness_mos,
                raw_discontinuity_mos,raw_coloration_mos,raw_loudness_mos)
                VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(segment_id,version) DO NOTHING""",
                            (key, version, reason, *(scores if scores is not None else (None,) * 5)))

    def activate(self, selections):
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            for selection in selections:
                self._activate_dataset(selection)
            if self.db.execute("SELECT 1 FROM sqlite_temp_master WHERE name='pending_published_summaries'").fetchone():
                self.db.execute("DELETE FROM topic_annotations WHERE revision_id IN (SELECT revision_id FROM pending_published_summaries)")
                for table in ("published_summaries", "topic_annotations", "active_embeddings"):
                    self.db.execute(f"INSERT OR REPLACE INTO {table} SELECT * FROM pending_{table}")
                    self.db.execute(f"DELETE FROM pending_{table}")
                self._meeting_transcripts()

    def _activate_dataset(self, selection):
        dataset = selection.dataset
        version = selection.version
        active = self.db.execute("""SELECT a.segment_id, a.version FROM active_windows a
            JOIN segments s ON s.id=a.segment_id JOIN audio_revisions v ON v.id=s.revision_id
            JOIN recordings r ON r.id=v.recording_id WHERE r.dataset=?""", (dataset,))
        if {tuple(row) for row in active} != {(key, version) for key in selection.windows}:
            self._select_windows(dataset, version, selection.windows)
        previous = self.db.execute("""SELECT md.* FROM recording_metadata md
            JOIN recordings r ON r.id=md.recording_id WHERE r.dataset=?""", (dataset,))
        saved = {row[0]: tuple(row) for row in previous}
        changed_metadata = [row for row in selection.metadata if saved.get(row[0]) != row]
        self.db.executemany("""INSERT INTO recording_metadata(recording_id,source_path,subset,transcript)
            VALUES (?,?,?,?) ON CONFLICT(recording_id) DO UPDATE SET
            source_path=excluded.source_path, subset=excluded.subset, transcript=excluded.transcript""",
                            changed_metadata)

    def _select_windows(self, dataset, version, windows):
        self.db.execute("""DELETE FROM active_windows WHERE segment_id IN (
            SELECT s.id FROM segments s JOIN audio_revisions v ON v.id=s.revision_id
            JOIN recordings r ON r.id=v.recording_id WHERE r.dataset=?)""", (dataset,))
        self.db.executemany("INSERT INTO active_windows VALUES (?,?)", ((key, version) for key in windows))

    @staticmethod
    def open_readonly(path: Path) -> sqlite3.Connection:
        if not path.is_file():
            raise FileNotFoundError(
                f"Missing audio catalog at {path}. Run python process_dataset.py from the repository root to build it."
            )
        return sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)

    @staticmethod
    def noisy_cutoff(db):
        # Read-only catalogs may still store the preset on the inverted scale.
        native = db.execute("PRAGMA user_version").fetchone()[0] >= 10
        field = "max_noisiness_mos" if native else "5.0 - 4.0 * min_noise_score"
        row = db.execute(f"SELECT {field} FROM filter_presets WHERE name='noisy'").fetchone()
        if not row or not 1 <= row[0] <= 5:
            raise ValueError("Missing noisy filter preset")
        return row[0]

    @staticmethod
    def saved_summary(db, dataset, recording, digest):
        if not db.execute("SELECT 1 FROM sqlite_schema WHERE name='recording_summaries'").fetchone():
            return {}
        row = db.execute("""SELECT s.summary FROM recording_summaries s
            JOIN audio_revisions v ON v.id=s.revision_id JOIN recordings r ON r.id=v.recording_id
            WHERE r.dataset=? AND r.native_key=? AND v.sha256=?""", (dataset, recording, digest)).fetchone()
        return json.loads(row[0]) if row else {}

    @staticmethod
    def acoustic_columns(db):
        """Read old catalogs without interpreting a semitone ratio as Hz."""
        if db.execute("PRAGMA user_version").fetchone()[0] >= 9:
            return "a.volume_dbfs, a.volume_range_db, a.pitch_hz, a.pitch_range_hz, a.snr_db, a.voiced_span_ms"
        return "a.level, a.level_range, a.pitch, NULL, a.snr, a.voiced_span_ms"

    @staticmethod
    def quality_columns(db):
        """Project the extra NISQA fields even when a read-only catalog predates migration 003."""
        available = db.execute("PRAGMA user_version").fetchone()[0] >= 3
        return ", ".join(
            f"m.raw_{field}_mos" if available else f"NULL AS raw_{field}_mos"
            for field in ("quality", "discontinuity", "coloration", "loudness")
        )

    @staticmethod
    def export_results(path: Path, results_dir: Path, datasets: list[str]) -> None:
        """Stream one row per active clip from the same database snapshot for all datasets."""
        with closing(SQLiteCatalog.open_readonly(path)) as db:
            db.row_factory = sqlite3.Row
            db.execute("BEGIN")
            quality = SQLiteCatalog.quality_columns(db)
            for dataset in datasets:
                rows = db.execute(f"""
                    SELECT r.dataset, r.native_key AS recording, md.subset, v.sha256,
                           s.start_frame, s.end_frame, v.sample_rate AS sample_rate_hz,
                           CAST(round(1000.0 * s.start_frame / v.sample_rate) AS INTEGER) AS start_ms,
                           CAST(round(1000.0 * s.end_frame / v.sample_rate) AS INTEGER) AS end_ms,
                           m.raw_noisiness_mos AS noise_score, m.raw_noisiness_mos, m.unavailable_reason, m.version AS noise_version,
                           a.volume_dbfs, a.volume_range_db, a.pitch_hz, a.pitch_range_hz, a.snr_db, a.voiced_span_ms,
                           a.version AS acoustics_version,
                           md.transcript AS recording_transcript, {quality}
                    FROM active_windows w JOIN segments s ON s.id=w.segment_id
                    JOIN measurements m ON m.segment_id=s.id AND m.version=w.version
                    JOIN audio_revisions v ON v.id=s.revision_id JOIN recordings r ON r.id=v.recording_id
                    JOIN recording_metadata md ON md.recording_id=r.id
                    LEFT JOIN searchable_acoustics a ON a.segment_id=s.id
                    WHERE r.dataset=? ORDER BY r.native_key, s.start_frame
                """, (dataset,))
                with atomic_output(results_dir / dataset / "measurements.jsonl") as output:
                    for row in rows:
                        line = json.dumps(dict(row), ensure_ascii=False, allow_nan=False)
                        output.write((line + "\n").encode("utf-8"))

    @staticmethod
    def search(path: Path, maximum: float | None, limit: int, dataset: str | None = None):
        with closing(SQLiteCatalog.open_readonly(path)) as db:
            db.execute("BEGIN")
            if maximum is None:
                maximum = SQLiteCatalog.noisy_cutoff(db)
            counts = db.execute("""SELECT d.dataset, count(s.segment_id) FROM datasets d
                LEFT JOIN searchable_noisiness s ON d.dataset=s.dataset AND s.raw_noisiness_mos <= ?
                WHERE (? IS NULL OR d.dataset=?) GROUP BY d.dataset ORDER BY d.dataset""",
                                (maximum, dataset, dataset)).fetchall()
            hits = db.execute("""SELECT dataset,native_key,start_ms,end_ms,raw_noisiness_mos,source_path
                FROM searchable_noisiness WHERE raw_noisiness_mos <= ? AND (? IS NULL OR dataset=?)
                ORDER BY raw_noisiness_mos ASC, segment_id LIMIT ?""", (maximum, dataset, dataset, limit)).fetchall()
        return maximum, counts, hits
