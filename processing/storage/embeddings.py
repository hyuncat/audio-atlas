"""Immutable vector generations. The audio catalog selects the published generation."""
from contextlib import closing
import hashlib
import json
from pathlib import Path
import sqlite3
import struct

from processing.datasets.sources import DATASETS

DEMO = Path(__file__).resolve().parents[2] / "src/data/embeddings.sqlite"
DEMO_CATALOG = DEMO.with_name("audio_metadata.sqlite")
TOPIC_SCHEMA = """CREATE TABLE topic_descriptions (
    dataset TEXT NOT NULL, passage_id TEXT NOT NULL, label TEXT, action TEXT, PRIMARY KEY(dataset,passage_id)
) STRICT, WITHOUT ROWID"""
SCHEMA = """
CREATE TABLE IF NOT EXISTS vectors (
    id TEXT PRIMARY KEY, data BLOB NOT NULL CHECK(length(data)=256)
);
CREATE TABLE IF NOT EXISTS indexes (
    dataset TEXT, generation TEXT, encoder TEXT, dimensions INTEGER, stop_words TEXT,
    PRIMARY KEY(dataset,generation)
);
CREATE TABLE IF NOT EXISTS entries (
    dataset TEXT, generation TEXT, passage_id TEXT, vector TEXT REFERENCES vectors,
    label_vector TEXT REFERENCES vectors, action_vector TEXT REFERENCES vectors,
    PRIMARY KEY(dataset,generation,passage_id),
    FOREIGN KEY(dataset,generation) REFERENCES indexes
);
"""


def save_index(path, dataset, index):
    path.parent.mkdir(parents=True, exist_ok=True)
    blobs = [struct.pack("<64f", *v) for v in index["vectors"]]
    keys = [hashlib.sha256(blob).hexdigest() for blob in blobs]
    rows = [(key, keys[e["vector"]], keys[e["labelVector"]] if "labelVector" in e else None,
             keys[e["actionVector"]] if "actionVector" in e else None)
            for key, e in index["entries"].items()]
    meta = (index["encoder"], index["dimensions"], json.dumps(index["stopWords"]))
    generation = hashlib.sha256(json.dumps([meta, rows]).encode()).hexdigest()
    with closing(sqlite3.connect(path, timeout=30)) as db:
        db.execute("PRAGMA foreign_keys=ON")
        db.executescript(SCHEMA)
        if any(row[1] == "label" for row in db.execute("PRAGMA table_info(entries)")):
            # Older indexes duplicated descriptions already stored in the audio catalog.
            with db:
                db.execute("BEGIN IMMEDIATE")
                db.execute("ALTER TABLE entries DROP COLUMN label")
                db.execute("ALTER TABLE entries DROP COLUMN action")
        with db:
            db.execute("INSERT OR IGNORE INTO indexes VALUES (?,?,?,?,?)", (dataset, generation, *meta))
            db.executemany("INSERT OR IGNORE INTO vectors VALUES (?,?)", zip(keys, blobs))
            db.executemany("INSERT OR IGNORE INTO entries VALUES (?,?,?,?,?,?)",
                           ((dataset, generation, *row) for row in rows))
    return generation


def browser_snapshot(source, path, target):
    """Project one published index per dataset and share identical vectors by integer ID."""
    target.executescript("""
        PRAGMA foreign_keys=ON;
        CREATE TABLE indexes (
            dataset TEXT PRIMARY KEY NOT NULL, encoder TEXT NOT NULL, dimensions INTEGER NOT NULL CHECK(dimensions=64),
            stop_words TEXT NOT NULL CHECK(json_valid(stop_words) AND json_type(stop_words)='array')
        ) STRICT;
        CREATE TABLE vectors (id INTEGER PRIMARY KEY, data BLOB NOT NULL CHECK(length(data)=256)) STRICT;
        CREATE TABLE entries (
            dataset TEXT NOT NULL REFERENCES indexes(dataset), passage_id TEXT NOT NULL,
            vector INTEGER NOT NULL REFERENCES vectors, label_vector INTEGER REFERENCES vectors,
            action_vector INTEGER REFERENCES vectors, PRIMARY KEY(dataset,passage_id)
        ) STRICT, WITHOUT ROWID;
    """)
    active = []
    if source.execute("SELECT 1 FROM sqlite_master WHERE name='active_embeddings'").fetchone():
        active = [tuple(row) for row in source.execute("SELECT dataset, generation FROM active_embeddings")
                  if row[0] in DATASETS]
    ids = {}
    for file, selections in ((DEMO, None), (path, active)):
        if selections == []:
            continue
        with closing(sqlite3.connect(file.resolve().as_uri() + "?mode=ro", uri=True)) as db, target:
            db.execute("BEGIN")
            if selections is None:
                selections = db.execute("SELECT dataset,generation FROM indexes").fetchall()
            for key in selections:
                meta = db.execute("SELECT dataset,encoder,dimensions,stop_words FROM indexes "
                                  "WHERE dataset=? AND generation=?", key).fetchone()
                if meta is None:
                    raise ValueError(f"Missing embedding generation for {key[0]}")
                target.execute("INSERT INTO indexes VALUES (?,?,?,?)", meta)
                vectors = db.execute("""SELECT id,data FROM vectors WHERE id IN (
                    SELECT vector FROM entries WHERE dataset=? AND generation=?
                    UNION SELECT label_vector FROM entries WHERE dataset=? AND generation=?
                    UNION SELECT action_vector FROM entries WHERE dataset=? AND generation=?) ORDER BY id""", key * 3)
                for digest, data in vectors:
                    if digest not in ids:
                        ids[digest] = target.execute("INSERT INTO vectors(data) VALUES (?)", (data,)).lastrowid
                entries = db.execute("""SELECT passage_id,vector,label_vector,action_vector FROM entries
                    WHERE dataset=? AND generation=? ORDER BY passage_id""", key)
                target.executemany("INSERT INTO entries VALUES (?,?,?,?,?)",
                                   ((key[0], uid, *(ids[v] if v is not None else None for v in refs))
                                    for uid, *refs in entries))


def write_demo_catalog(path, index):
    with closing(sqlite3.connect(path)) as db, db:
        db.execute(TOPIC_SCHEMA)
        db.executemany("INSERT INTO topic_descriptions VALUES ('demo',?,?,?)",
                       ((uid, entry.get("label"), entry.get("action")) for uid, entry in index["entries"].items()))


def demo_entries():
    with closing(sqlite3.connect(DEMO_CATALOG.as_uri() + "?mode=ro", uri=True)) as db:
        return {key: {k: v for k, v in (("label", label), ("action", action)) if v}
                for key, label, action in db.execute("SELECT passage_id,label,action FROM topic_descriptions")}


def browser_descriptions(source, web):
    web.execute(TOPIC_SCHEMA)
    web.executemany("INSERT INTO topic_descriptions VALUES ('demo',?,?,?)",
                    ((uid, e.get("label"), e.get("action")) for uid, e in demo_entries().items()))
    if source.execute("SELECT 1 FROM sqlite_master WHERE name='topic_annotations'").fetchone():
        rows = source.execute("""SELECT r.dataset,t.passage_id,t.label,t.action
            FROM topic_annotations t JOIN audio_revisions v ON v.id=t.revision_id
            JOIN recordings r ON r.id=v.recording_id
            WHERE EXISTS (SELECT 1 FROM segments s JOIN active_windows w ON s.id=w.segment_id
                          WHERE s.revision_id=t.revision_id)""")
        web.executemany("INSERT INTO topic_descriptions VALUES (?,?,?,?)",
                        (row for row in rows if row[0] in DATASETS))
