"""Exercise sequential topic requests without contacting Ollama."""
from processing.storage.catalog import SQLiteCatalog
import tempfile
import unittest
from pathlib import Path
from threading import get_ident
from unittest.mock import patch

from processing.topics import labels


class TopicSchedulingTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        catalog = SQLiteCatalog(Path(tmp.name) / "audio_metadata.sqlite")
        self.addCleanup(catalog.close)
        self.cache = catalog.db
        tags = {"models": [{"name": labels.MODEL, "digest": "test"}]}
        self.request = self.enterContext(patch.object(labels, "request", return_value=tags))

    def test_each_label_is_saved_before_the_next_request(self):
        caller = get_ident()
        texts = ["first", "second", "first"]

        def describe(text):
            self.assertEqual(get_ident(), caller)
            if text == "second":
                saved = [r[0] for r in self.cache.execute("SELECT text_hash FROM semantic_labels")]
                self.assertIn(labels.digest("first"), saved)
            return {"label": text, "action": "talking"}

        with patch.object(labels, "describe", side_effect=describe) as generate:
            result = labels.label_passages(texts, self.cache)
            self.assertEqual(list(result[1]), texts[:2])
            self.assertEqual(labels.label_passages(texts, self.cache), result)
            self.assertEqual(generate.call_count, 2)
            self.request.assert_called_once_with("tags")

    def test_retry_resumes_at_failed_request(self):
        texts = ["first", "second"]
        first = {"label": "first", "action": "talking"}
        with patch.object(labels, "describe", side_effect=[first, ConnectionError("offline")]):
            with self.assertRaisesRegex(ConnectionError, "offline"):
                labels.label_passages(texts, self.cache)
        with patch.object(labels, "describe", return_value={"label": "fixed", "action": "talking"}) as retry:
            _, result = labels.label_passages(texts, self.cache)
            retry.assert_called_once_with("second")
            self.assertEqual(result["first"], first)

    def test_verification_reuses_both_decisions_without_loading_model(self):
        from processing.topics.grounding import VERIFIER, supported_descriptions
        descriptions = {"yes": {"label": "yes", "action": "agreeing"},
                        "no": {"label": "no", "action": "agreeing"}}
        with self.cache:
            self.cache.executemany("INSERT INTO verification_results VALUES (?,?,?,?)",
                                   [(VERIFIER, labels.digest(text), "agreeing", int(text == "yes"))
                                    for text in descriptions])
        with patch("processing.topics.grounding.urlopen", side_effect=AssertionError("model download")), \
                patch("processing.topics.grounding.ort.InferenceSession", side_effect=AssertionError("model load")):
            verified = supported_descriptions(descriptions, Path("unused"), self.cache)
        self.assertEqual(verified, {"yes": descriptions["yes"], "no": {}})

    def test_legacy_labels_import_once_and_work_offline(self):
        import json
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "legacy.json"
            desc = {"label": "meeting", "action": "greeting"}
            path.write_text(json.dumps(dict(metadata=dict(model=labels.MODEL, digest="old",
                                                          prompt=labels.digest(labels.PROMPT)),
                                            labels={labels.digest("hello"): desc})))
            for _ in range(2):
                labels.import_legacy_labels(self.cache, path)
            self.assertEqual(labels.label_passages(["hello"], self.cache)[1], {"hello": desc})
            self.request.assert_not_called()
            self.assertEqual(self.cache.execute("SELECT count(*) FROM semantic_labels").fetchone()[0], 1)

    def test_snapshot_excludes_unpublished_vectors_and_private_caches(self):
        from contextlib import closing
        import sqlite3
        import struct
        from processing.storage.embeddings import browser_snapshot, save_index
        with tempfile.TemporaryDirectory() as tmp, closing(sqlite3.connect(":memory:")) as target:
            path = Path(tmp) / "embeddings.sqlite"
            index = dict(encoder="test", dimensions=64, stopWords=[], vectors=[[0.25]*64],
                         entries={"clip": dict(vector=0, label="published", labelVector=0)})
            generation = save_index(path, "ami", index)
            self.assertEqual(save_index(path, "ami", index), generation)
            with self.cache:
                self.cache.execute("INSERT INTO active_embeddings VALUES ('ami',?)", (generation,))
                # An older catalog may still refer to an index that is no longer on disk.
                self.cache.execute("INSERT INTO datasets VALUES ('retired','old')")
                self.cache.execute("INSERT INTO active_embeddings VALUES ('retired','missing')")
            index["vectors"] = [[0.5]*64]
            index["entries"]["clip"]["label"] = "unpublished"
            save_index(path, "ami", index)
            browser_snapshot(self.cache, path, target)
            self.assertIsNone(target.execute("SELECT 1 FROM indexes WHERE dataset='retired'").fetchone())
            self.assertEqual(target.execute("""SELECT data FROM entries JOIN vectors ON vector=id
                WHERE dataset='ami'""").fetchall(), [(struct.pack("<64f", *([.25]*64)),)])
            self.assertEqual(target.execute("PRAGMA foreign_key_check").fetchall(), [])
            self.assertNotIn(b"unpublished", target.serialize())
            self.assertNotIn(b"published", target.serialize())
            self.assertNotIn(b"semantic_labels", target.serialize())
