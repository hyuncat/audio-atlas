"""Combine recording checkpoints with the metadata available for each source."""
from collections import Counter
from contextlib import closing
import gzip
import hashlib
import json
from zipfile import ZipFile

from processing.audio.windows import Window
from processing.meetings import annotation_archive, speech_timing
from processing.meetings.report import MeetingAnalyzer
from processing.storage.catalog import SQLiteCatalog
from processing.storage.embeddings import save_index
from processing.topics.index import build_topic_index
from processing.topics.labels import import_legacy_labels


def recording_summary(job, profile, acoustics):
    recording = job.recording
    source = recording.source
    duration = round(1000 * recording.frames / recording.samplerate)
    events, speech, _ = speech_timing.evidence(*profile["scores"], [], duration)
    speech_ms = sum(b - a for a, b in speech)
    values = acoustics.measure(profile, Window(0, recording.frames), recording.samplerate)
    metrics = dict(zip(("volume_dbfs", "volume_range_db", "pitch_hz", "pitch_range_hz",
                        "snr_db", "voiced_span_ms"), values, strict=True))
    words = len(source.transcript.split()) if source.transcript else None
    span = metrics["voiced_span_ms"]
    return {
        "dataset": job.dataset, "recording": source.key, "sha256": job.digest,
        "duration_ms": duration, "sample_rate_hz": recording.samplerate,
        "acoustics_version": acoustics.profile_version, **profile["info"], **metrics,
        "speech_ms": speech_ms, "non_speech_ms": duration - speech_ms,
        "speech_intervals_ms": speech, "laughter": events, "speech_model": speech_timing.REVISION,
        "speech_to_non_speech_ratio": round(speech_ms / (duration - speech_ms), 3) if duration > speech_ms else None,
        "vocabulary": dict(Counter(source.transcript.casefold().split())) if words else None,
        "elapsed_rate_wpm": round(60000 * words / duration, 2) if words and duration else None,
        "pauses_ms": [(b, c) for (_, b), (c, _) in zip(speech, speech[1:]) if c - b >= 250],
        "word_count": words, "speaking_rate_wpm": round(60000 * words / span, 2) if words and span else None,
        "speaker_count": 1 if job.dataset == "librispeech" else None,
    }


class RecordingReports:
    """Picklable inputs for computing a summary in the acoustic worker."""

    def __init__(self, paths, analyzer):
        self.database = paths["database"]
        self.analyzer = analyzer
        self.archive = annotation_archive(paths["ami"])
        self.names = set()
        self.archive_digest = None
        if self.archive.is_file():
            with self.archive.open("rb") as stream:
                self.archive_digest = hashlib.file_digest(stream, "sha256").hexdigest()
            with ZipFile(self.archive) as annotations:
                self.names = {name.rsplit(".", 3)[0] for name in annotations.namelist()
                              if name.startswith("words/") and name.endswith(".words.xml")}

    def annotated(self, job):
        return job.dataset == "ami" and f"words/{job.recording.source.key}" in self.names

    def version(self, job):
        inputs = ["summary-v1", self.analyzer.profile_version, speech_timing.REVISION,
                  job.recording.source.transcript, self.archive_digest if self.annotated(job) else None]
        return hashlib.sha256(json.dumps(inputs).encode()).hexdigest()

    def analyze(self, task):
        job = task.job
        if task.cached:
            with closing(SQLiteCatalog.open_readonly(self.database)) as reader:
                data = reader.execute("SELECT profile FROM recording_profiles WHERE revision_id=? AND version=?",
                                      (job.revision, self.analyzer.profile_version)).fetchone()[0]
            profile = self.analyzer.unpack(data)
            data = None
        else:
            profile = self.analyzer.compute(job)
            data = self.analyzer.pack(profile)
        summary = self.summarize(job, profile)
        clips = [(clip.segment_id, self.analyzer.version,
                  *self.analyzer.measure(profile, clip.window, job.recording.samplerate))
                 for clip in task.clips]
        return data, summary, clips

    def summarize(self, job, profile):
        analyzer = self.analyzer
        source = job.recording.source
        topics = []
        report = None
        summary = recording_summary(job, profile, analyzer)
        if source.transcript:
            topics.append(dict(id=source.key, text=source.transcript, topicEvidence=True, topic=None))
        if self.annotated(job):
            with job.recording.open():
                meeting = MeetingAnalyzer(source.path, self.archive, profile=profile)
                report = meeting.report(analyzer.timing_dir)
            if report["sources"]["wav_sha256"] != job.digest:
                raise ValueError(f"Recording changed during analysis: {source.path}")
            if report["sources"]["annotations_sha256"] != self.archive_digest:
                raise ValueError("AMI annotations changed during analysis")
            summary.update(speaker_count=len(report["speakers"]), laughter=report["laughter"]["events"],
                           word_count=report["records"][0]["word_count"],
                           vocabulary=report["records"][0]["vocabulary"],
                           elapsed_rate_wpm=report["records"][0]["temporal"]["speaking_rate_wpm"],
                           speaking_rate_wpm=report["records"][0]["temporal"]["speaking_rate_wpm"],
                           meeting_report=True)
            for row in report["records"]:
                if row.get("topic_evidence") or row.get("topic"):
                    topics.append(dict(id=row["id"], text=row.get("transcript", ""),
                                       topicEvidence=row.get("topic_evidence", False), topic=row["topic"]))
        packed = gzip.compress(json.dumps(report, allow_nan=False).encode(), mtime=0) if report else None
        return json.dumps(summary, allow_nan=False), packed, json.dumps(topics)


def write_topics(catalog, selections, paths):
    db = catalog.db
    import_legacy_labels(db, paths["cache"] / "semantic-labels.json")
    print("Building topic indexes sequentially", flush=True)
    for selection in selections:
        dataset = selection.dataset
        topics = [dict(row, revision=job.revision) for job in selection.recordings
                  for row in catalog.topic_inputs(job.revision)]
        index = build_topic_index(topics, db, paths["models"] / "passage-nli",
                                  model=paths["project_root"] / "src/data/topic-model", allow_text_only=True)
        generation = save_index(paths["results"] / "embeddings.sqlite", dataset, index)
        with db:
            db.execute("INSERT INTO pending_active_embeddings VALUES (?,?)", (dataset, generation))
            for row in topics:
                entry = index["entries"].get(row["id"], {})
                db.execute("INSERT INTO pending_topic_annotations VALUES (?,?,?,?,?,?,?,?)",
                           (row["revision"], row["id"], row["text"], row["topic"], entry.get("label"),
                            entry.get("action"), json.dumps(index["labeler"]), index["verifier"]))
