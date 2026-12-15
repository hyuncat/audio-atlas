"""Prepare the same dated notes, aligned evidence and measurements as the local API."""
import json
import sqlite3
from contextlib import closing
from zipfile import ZipFile

from processing.meetings.notes import AmiNotes, MeetingClips, PASSAGE_SCHEMA, SCHEMA
from processing.meetings.search import DiscussionSearch, MeetingSearch


class MeetingExporter:
    def __init__(self, source, archive):
        self.source = source
        self.archive = archive

    def write(self, path, recordings, cutoff):
        selected = [(r.recording, r.key, r.duration_ms) for r in recordings if r.dataset == "ami"]
        with closing(sqlite3.connect(":memory:")) as db:
            db.row_factory = sqlite3.Row
            db.executescript(SCHEMA + PASSAGE_SCHEMA)
            if selected and self.archive.is_file():
                with ZipFile(self.archive) as archive:
                    AmiNotes(archive).store(db, selected, self.source)
            # Recordings without annotations still have a playable meeting timeline.
            db.executemany("INSERT OR IGNORE INTO meetings VALUES (?,NULL,NULL,?,?,0)", selected)
            rows = db.execute("""SELECT * FROM meetings ORDER BY recorded_date IS NULL,
                               recorded_date DESC, start_time IS NULL, start_time DESC, id""")
            data = {"noisyMaxMos": cutoff, "generic": sorted(DiscussionSearch.generic),
                    "meetings": [self.meeting(db, row) for row in rows]}
            path.write_text(json.dumps(data, allow_nan=False, ensure_ascii=False, separators=(",", ":")))

    def meeting(self, db, meeting):
        key = meeting["id"]
        clips = MeetingClips(db, self.source, meeting)
        notes = db.execute("""SELECT * FROM notes WHERE meeting=?
                            ORDER BY start_ms IS NOT NULL, start_ms, rowid""", (key,))
        links = db.execute("SELECT summary,origin FROM summary_evidence WHERE meeting=?", (key,))
        units = []
        for scope in ("excerpt", "clause", "conversation", "meeting", "overlap", "laughter"):
            for row in MeetingSearch.units(db, key, scope):
                card = clips.card(row)
                card.update({k: row[k] for k in ("parent", "action", "whole_id") if row[k]})
                units.append(card)
        units.extend(clips.card(row) for row in MeetingSearch.catalog_windows(self.source, meeting))
        return {"meeting": clips.metadata, "entries": [clips.card(dict(row)) for row in notes],
                "units": units, "links": [tuple(row) for row in links]}
