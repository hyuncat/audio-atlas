"""Build the example meeting's richer passage index from a saved acoustic report."""
import gzip
import json
from contextlib import closing
from pathlib import Path
from statistics import fmean, pstdev
from tempfile import TemporaryDirectory
from zipfile import ZipFile

from processing.meetings import annotation_archive
from processing.meetings.alignment import SpeakerTimeline
from processing.meetings.annotations import read_meeting
from processing.meetings.passages import passage_features
from processing.meetings.speech_timing import add_speech_timing
from processing.storage.catalog import SQLiteCatalog
from processing.storage.embeddings import save_index, write_demo_catalog


class MeetingFeatureIndex:
    def __init__(self, *, ami_root: Path, models_dir: Path, report_path: Path, database: Path):
        self.ami_root = ami_root
        self.models_dir = models_dir
        self.database = database
        with closing(SQLiteCatalog(database)) as catalog:
            row = catalog.db.execute("""SELECT meeting_report FROM recording_summaries rs
                JOIN audio_revisions v ON v.id=rs.revision_id JOIN recordings r ON r.id=v.recording_id
                JOIN segments s ON s.revision_id=v.id JOIN active_windows w ON w.segment_id=s.id
                WHERE r.dataset='ami' AND r.native_key='ES2002a' LIMIT 1""").fetchone()
        self.report = json.loads(gzip.decompress(row[0])) if row and row[0] else json.loads(report_path.read_text())
        annotations = annotation_archive(ami_root)
        if "laughter" not in self.report:
            self.refresh_timing(annotations)
        with ZipFile(annotations) as archive:
            self.timeline = SpeakerTimeline.from_archive(archive, "ES2002a", self.report["speakers"])

    def refresh_timing(self, annotations):
        # Older acoustic reports can reuse their existing pitch measurements.
        from scipy.io import wavfile

        rate, pcm = wavfile.read(self.ami_root / self.report["sources"]["wav"], mmap=True)
        _, units, _, laughs = read_meeting(annotations, "ES2002a", round(1000 * len(pcm) / rate))
        add_speech_timing(self.report, units, laughs, pcm, rate, self.models_dir / "efficientsed")

    @staticmethod
    def reference(rows):
        reference = {}
        for field in ("level", "pitch", "pitchRange", "levelRange", "rate", "snr"):
            values = [r["values"][field] for r in rows if r["scope"] == "excerpt"
                      and not r.get("sourceExcerpt") and r["values"][field] is not None]
            if len(values) < 2:
                raise ValueError(f"At least two measured excerpts are needed for relative {field} filters")
            mean, sd = fmean(values), pstdev(values)
            reference[field] = {"count": len(values), "mean": mean, "sd": sd,
                                "low": round(mean - sd, 2), "high": round(mean + sd, 2)}
        return reference

    def write(self, directory: Path):
        from processing.topics.index import build_topic_index
        from processing.topics.labels import import_legacy_labels

        rows = [passage_features(record, self.timeline) for record in self.report["records"]]
        reference = self.reference(rows)
        with closing(SQLiteCatalog(self.database)) as catalog:
            import_legacy_labels(catalog.db, self.database.parents[1] / "work/cache/semantic-labels.json")
            index = build_topic_index(rows, catalog.db, self.models_dir / "passage-nli", model=directory / "topic-model")
        with TemporaryDirectory(dir=directory) as tmp:
            staged = Path(tmp) / "embeddings.sqlite"
            save_index(staged, "demo", index)
            descriptions = Path(tmp) / "audio_metadata.sqlite"
            write_demo_catalog(descriptions, index)
            descriptions.replace(directory / descriptions.name)
            staged.replace(directory / staged.name)
        (directory / "laughter.json").write_text(json.dumps(self.report["laughter"], indent=2) + "\n")
        (directory / "features.json").write_text("[\n" + ",\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n]\n")
        (directory / "feature-reference.json").write_text(json.dumps(reference, indent=2) + "\n")
