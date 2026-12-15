"""Index the cached AMI notes and transcripts for the localhost meeting browser."""

from collections import defaultdict
import gzip
import json
import re
import sqlite3
from contextlib import closing
from datetime import datetime
from functools import cached_property
from pathlib import Path
from xml.etree import ElementTree
from zipfile import ZipFile

from processing.meetings import annotation_archive
from processing.meetings.alignment import SpeakerTimeline, count_words, word_midpoints
from processing.meetings.mix import MixProsody
from processing.meetings.passages import AmiPassages, NITE, SCHEMA as PASSAGE_SCHEMA, passage_features
from processing.meetings.search import MeetingSearch, NoiseWindows
from processing.storage.catalog import SQLiteCatalog
from processing.storage.embeddings import demo_entries

DATA = Path(__file__).resolve().parents[2] / "src/data"
SCHEMA = """
    CREATE TABLE IF NOT EXISTS meetings (
        id TEXT PRIMARY KEY, recorded_date TEXT, start_time TEXT, media TEXT NOT NULL,
        duration_ms INTEGER NOT NULL, speakers INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS meeting_chronology ON meetings(recorded_date DESC, start_time DESC, id);
    CREATE TABLE IF NOT EXISTS notes (
        meeting TEXT NOT NULL REFERENCES meetings ON DELETE CASCADE,
        id TEXT NOT NULL, section TEXT NOT NULL, speaker TEXT,
        start_ms INTEGER, end_ms INTEGER, body TEXT NOT NULL,
        PRIMARY KEY(meeting, id)
    );
    CREATE INDEX IF NOT EXISTS note_chronology ON notes(meeting, start_ms);
    CREATE TABLE IF NOT EXISTS cache (signature TEXT NOT NULL);
"""


class AmiNotes:
    def __init__(self, archive):
        self.archive = archive
        self.roster = {m.get("observation"): m for m in self.xml("corpusResources/meetings.xml")}

    def xml(self, path):
        return ElementTree.fromstring(self.archive.read(path))

    @staticmethod
    def date(value):
        for fmt in ("%d-%m-%Y", "%d-%m-%y"):
            try:
                return datetime.strptime(value or "", fmt).date().isoformat()
            except ValueError:
                continue
        return None

    def summaries(self, key):
        summary = f"abstractive/{key}.abssumm.xml"
        if summary in self.archive.NameToInfo:
            for section in self.xml(summary):
                for sentence in section.findall("sentence"):
                    body = " ".join("".join(sentence.itertext()).split())
                    if body:
                        yield (key, sentence.attrib[NITE + "id"], section.tag, None, None, None, body)

    def store(self, db, recordings, source):
        reports = source.execute("SELECT 1 FROM sqlite_master WHERE name='recording_summaries'").fetchone()
        measured = json.loads((DATA / "measured-meeting.json").read_text())
        for key, media, duration in recordings:
            roster = self.roster.get(key)
            if roster is None:
                continue
            passages = AmiPassages(self, key, roster, duration)
            turns = list(passages.turns())
            rows = list(self.summaries(key))
            rows.extend(
                (key, uid, "transcript", speaker, a, b, passages.body(words))
                for uid, speaker, a, b, words in turns
            )
            if not rows:
                continue
            time = roster.get("startTime") or ""
            start = (
                datetime.strptime(time, "%Hh%M").strftime("%H:%M")
                if re.fullmatch(r"\d{2}h\d{2}", time)
                else None
            )
            db.execute(
                "INSERT INTO meetings VALUES (?,?,?,?,?,?)",
                (
                    key,
                    self.date(roster.get("dateOnly")),
                    start,
                    media,
                    duration,
                    len(roster.findall("speaker")),
                ),
            )
            db.executemany("INSERT INTO notes VALUES (?,?,?,?,?,?,?)", rows)
            values, events, labels = {}, {}, {}
            saved = reports and source.execute("""SELECT rs.revision_id,rs.meeting_report
                FROM recording_summaries rs JOIN audio_revisions v ON v.id=rs.revision_id
                JOIN recordings r ON r.id=v.recording_id
                WHERE r.dataset='ami' AND r.native_key=? AND v.sha256=?""",
                (key, media.removesuffix(".wav"))).fetchone()
            if saved and saved[1]:
                report = json.loads(gzip.decompress(saved[1]))
                timeline = SpeakerTimeline(passages.lexical)
                values = {r["id"]: passage_features(r, timeline) for r in report["records"]}
                labels = {uid: {"label": label, "action": action} for uid, label, action in
                          source.execute("SELECT passage_id,label,action FROM topic_annotations WHERE revision_id=?", (saved[0],))}
                events = {e["id"]: e for e in report["laughter"]["events"] if e["source"] != "AMI"}
            elif key == measured["id"] and media == measured["sourceHash"] + ".wav":
                values = {
                    r["id"]: r
                    for r in json.loads((DATA / "features.json").read_text())
                }
                labels = demo_entries()
                events = {
                    e["id"]: e
                    for e in json.loads((DATA / "laughter.json").read_text())["events"]
                    if e["source"] != "AMI"
                }
            passages.store(db, turns, values, events, labels)


class MeetingClips:
    fields = ("speakers", "gap", "pitch", "level", "rate", "pitchRange", "levelRange", "snr",
              "tier", "event_ms", "detectorScore", "wordCount", "rateTimeMs", "voicedMs")

    def __init__(self, db, source, meeting):
        self.db, self.source, self.meeting = db, source, meeting

    @cached_property
    def metadata(self):
        meeting = dict(self.meeting)
        summary = SQLiteCatalog.saved_summary(self.source, "ami", meeting["id"], meeting["media"].removesuffix(".wav"))
        if summary.get("speech_intervals_ms") is not None:
            meeting["speechIntervals"] = summary["speech_intervals_ms"]
        if self.word_tracks:
            meeting["timedWords"] = self.word_tracks
        return meeting

    @cached_property
    def noise(self):
        return NoiseWindows(self.source, self.meeting)

    @cached_property
    def word_tracks(self):
        row = self.db.execute("SELECT tracks FROM meeting_words WHERE meeting=?", (self.meeting["id"],)).fetchone()
        return json.loads(row[0]) if row else {}

    @cached_property
    def word_times(self):
        tracks = self.word_tracks
        if not tracks:
            return {}
        return {"":word_midpoints(tracks), **{s:word_midpoints({s:words}) for s, words in tracks.items()}}

    @cached_property
    def mix(self):
        if self.source.execute("SELECT 1 FROM sqlite_schema WHERE name='recording_summaries'").fetchone():
            row = self.source.execute("""SELECT rs.meeting_report FROM recording_summaries rs
                JOIN audio_revisions v ON v.id=rs.revision_id JOIN recordings r ON r.id=v.recording_id
                WHERE r.dataset='ami' AND r.native_key=? AND v.sha256=?""",
                (self.meeting["id"], self.meeting["media"].removesuffix(".wav"))).fetchone()
            if row and row[0]:
                return MixProsody(json.loads(gzip.decompress(row[0])))
        return MixProsody({})

    def add_mix(self, metrics, start, end):
        missing = {k: v for k, v in self.mix.between(start, end).items() if metrics.get(k) is None}
        if missing:
            metrics.update(missing, mixFields=list(missing))

    @cached_property
    def annotated_topics(self):
        return {r["id"]: r for r in self.db.execute(
            """SELECT id, start_ms, end_ms, body FROM units WHERE meeting=? AND section='conversation'
               AND body NOT IN ('', 'Conversation') ORDER BY end_ms-start_ms, id""", (self.meeting["id"],))}

    def annotation(self, row):
        linked = self.annotated_topics.get(row.get("parent") or row["id"])
        if linked:
            return linked["body"]
        return next((t["body"] for t in self.annotated_topics.values()
                     if t["start_ms"] <= row["start_ms"] and row["end_ms"] <= t["end_ms"]), None)

    @cached_property
    def by_turn(self):
        by_turn = defaultdict(list)
        for row in self.db.execute(
            """SELECT u.*, d.topic, d.wordCount, d.rateTimeMs FROM units u
               LEFT JOIN unit_details d USING (meeting, id)
               WHERE meeting=? AND section IN ('excerpt','clause') ORDER BY start_ms""", (self.meeting["id"],)
        ):
            by_turn[row["origin"]].append(dict(row))
        return by_turn

    @classmethod
    def measurements(cls, row):
        return {k: row[k] for k in cls.fields if row.get(k) is not None}

    def card(self, row):
        public = {k: row[k] for k in ("id", "section", "speaker", "start_ms", "end_ms", "body",
                                      "context", "origin", "tier", "topic") if k in row}
        start, end = row["start_ms"], row["end_ms"]
        if start is None:
            return public
        if annotation := self.annotation(row):
            public["annotatedTopic"] = annotation
        metrics = self.measurements(row)
        if row["section"] == "transcript":
            units = self.by_turn[row["id"]]
            topics = dict.fromkeys(u["topic"] for u in units if u["topic"] and u["start_ms"] < end and start < u["end_ms"])
            if topics:
                public["topic"] = " · ".join(topics)
            aligned = [u for u in units if u["section"] == "excerpt"]
            for u in aligned:
                if (u["start_ms"], u["end_ms"]) == (start, end):
                    metrics.update(self.measurements(u))
                else:
                    public.setdefault("aligned", []).append(self.evidence(u))
        if row.get("evidence"):
            public["aligned"] = [self.evidence(row["evidence"])]
        self.add_mix(metrics, start, end)
        times = self.word_times.get(row.get("speaker") or "")
        if times is not None and metrics.get("rate") is None and end > start:
            words = count_words(times, start, end)
            metrics.update(wordCount=words, rateTimeMs=end - start, rate=round(60000 * words / (end - start), 2))
        metrics.update(self.noise.measurements(start, end))
        public["metrics"] = metrics
        return public

    def evidence(self, row):
        metrics = self.measurements(row)
        self.add_mix(metrics, row["start_ms"], row["end_ms"])
        return {"start":row["start_ms"], "end":row["end_ms"], "metrics":metrics}


class MeetingNotes:
    def __init__(self, catalog: Path, *, ami_root: Path, cache_dir: Path):
        self.catalog = catalog
        self.archive = annotation_archive(ami_root)
        self.cache = cache_dir / "meeting-notes.sqlite"

    def sync(self, db):
        with closing(SQLiteCatalog.open_readonly(self.catalog)) as source:
            source.execute("BEGIN")
            generation = None
            if source.execute("SELECT 1 FROM sqlite_master WHERE name='active_embeddings'").fetchone():
                generation = source.execute("SELECT generation FROM active_embeddings WHERE dataset='ami'").fetchone()
            recordings = source.execute(
                """
                SELECT DISTINCT r.native_key, v.sha256 || '.wav', CAST(round(1000.0*v.frames/v.sample_rate) AS INTEGER)
                FROM recordings r JOIN audio_revisions v ON v.recording_id=r.id
                JOIN segments s ON s.revision_id=v.id JOIN active_windows w ON w.segment_id=s.id
                WHERE r.dataset='ami' ORDER BY r.native_key
                """
            ).fetchall()
            self._refresh(db, source, recordings, generation)

    def _refresh(self, db, source, recordings, generation):
        archive_version = None
        if recordings:
            stat = self.archive.stat()
            archive_version = (str(self.archive), stat.st_size, stat.st_mtime_ns)
        bundled = [
            (DATA / name).stat().st_mtime_ns
            for name in ("measured-meeting.json", "features.json", "laughter.json", "audio_metadata.sqlite")
        ]
        signature = json.dumps([10, archive_version, recordings, bundled, generation])
        db.executescript(SCHEMA + PASSAGE_SCHEMA)
        with db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute("SELECT 1 FROM cache WHERE signature=?", (signature,)).fetchone():
                return
            db.execute("DELETE FROM meetings")
            if recordings:
                with ZipFile(self.archive) as archive:
                    AmiNotes(archive).store(db, recordings, source)
            db.execute("DELETE FROM cache")
            db.execute("INSERT INTO cache VALUES (?)", (signature,))

    @staticmethod
    def search(db, source, key, query, date, plan, noise, direction):
        has_preset = source.execute("SELECT 1 FROM sqlite_schema WHERE name='filter_presets'").fetchone()
        cutoff = SQLiteCatalog.noisy_cutoff(source) if has_preset else 3.0
        search = MeetingSearch(plan, query, cutoff if noise == "preset" else noise, direction)
        active = bool(plan.get("scope") or search.topic or search.filtered)
        meetings = db.execute(
            """
            SELECT * FROM meetings WHERE (?='' OR id=?) AND (? IS NULL OR recorded_date=?)
            ORDER BY recorded_date IS NULL, recorded_date DESC, start_time IS NULL, start_time DESC, id
        """,
            (key, key, None if key else date, date),
        )
        groups = []
        for meeting in meetings:
            clips = MeetingClips(db, source, meeting)
            if not active and not key:
                first = db.execute(
                    """SELECT * FROM notes WHERE meeting=?
                    ORDER BY start_ms IS NOT NULL, start_ms, rowid LIMIT 1""",
                    (meeting["id"],),
                ).fetchone()
                if first:
                    count = db.execute(
                        "SELECT COUNT(*) FROM notes WHERE meeting=?", (meeting["id"],)
                    ).fetchone()[0]
                    groups.append({**clips.metadata, "count": count, "excerpts": [clips.card(dict(first))]})
                continue
            notes = [
                dict(r)
                for r in db.execute(
                    """
                SELECT * FROM notes WHERE meeting=? ORDER BY start_ms IS NOT NULL, start_ms, rowid
            """,
                    (meeting["id"],),
                )
            ]
            hits = search.hits(db, source, meeting, notes, clips.noise) if active else []
            if key:
                return {
                    "meeting": clips.metadata,
                    "entries": [clips.card(n) for n in notes],
                    "matches": [h["id"] for h in (hits if active else notes)],
                    "hits": [clips.card(h) for h in hits],
                    "cutoff": cutoff,
                }
            if hits:
                previews = hits[:3] if active else hits[:1]
                if previews and all(n["start_ms"] is None for n in previews):
                    timed = next((n for n in hits if n["start_ms"] is not None), None)
                    if timed:
                        previews[-1] = timed
                groups.append({**clips.metadata, "count": len(hits), "excerpts": [clips.card(h) for h in previews]})
        return {"meeting": None} if key else {"meetings": groups, "cutoff": cutoff}

    def read(self, key, query, date=None, plan=None, noise=None, direction="min"):
        self.cache.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.cache, timeout=15)) as db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA foreign_keys=ON")
            self.sync(db)
            db.execute("BEGIN")
            with closing(SQLiteCatalog.open_readonly(self.catalog)) as source:
                source.execute("BEGIN")
                return self.search(db, source, key, query, date, plan or {}, noise, direction)
