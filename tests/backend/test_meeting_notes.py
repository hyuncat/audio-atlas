import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

from processing.meetings.notes import AmiNotes, MeetingNotes
from processing.meetings.search import DiscussionSearch


class MeetingNotesTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        self.catalog = MeetingNotes(root / "source.sqlite", ami_root=root, cache_dir=root / "work/cache")
        with closing(sqlite3.connect(self.catalog.catalog)) as db:
            db.executescript("""
                CREATE TABLE recordings(id, dataset, native_key);
                CREATE TABLE audio_revisions(id, recording_id, sha256, frames, sample_rate);
                CREATE TABLE segments(id, revision_id);
                CREATE TABLE active_windows(segment_id);
            """)
            for i, key in enumerate(["A", "B", "C"], start=1):
                db.execute("INSERT INTO recordings VALUES (?, 'ami', ?)", (i, key))
                db.execute("INSERT INTO audio_revisions VALUES (?, ?, ?, 45000, 1000)", (i, i, str(i)*64))
                db.execute("INSERT INTO segments VALUES (?,?)", (i, i))
            db.executemany("INSERT INTO active_windows VALUES (?)", [(1,), (2,)])
            db.commit()
        with ZipFile(self.catalog.archive, "w") as z:
            z.writestr("corpusResources/meetings.xml", '<root>' + ''.join(
                f'<meeting observation="{key}" dateOnly="13-12-04" startTime="{time}"><speaker nxt_agent="A"/></meeting>'
                for key, time in [("A", ""), ("B", "14h05"), ("C", "09h29")]) + '</root>')
            for key in ["A", "B", "C"]:
                self.xml(z, f"abstractive/{key}.abssumm.xml",
                         f'<abstract><sentence nite:id="s1">A shared idea by team {key}.</sentence></abstract>')
                self.xml(z, f"words/{key}.A.words.xml",
                         '<w nite:id="w1">Shared</w><w nite:id="w2">discussion</w><w nite:id="w3" punc="true">.</w>')
                self.xml(z, f"segments/{key}.A.segments.xml",
                         '<segment nite:id="turn1" transcriber_start="12.5" transcriber_end="13.25">'
                         '<nite:child href="words.xml#id(w1)..id(w3)"/></segment>')

    @staticmethod
    def xml(archive, path, body):
        archive.writestr(path, '<root xmlns:nite="http://nite.sourceforge.net/">' + body + '</root>')

    def test_collection_and_detail_use_the_same_notes_and_source_times(self):
        groups = self.catalog.read("", "shared")["meetings"]
        self.assertEqual([g["id"] for g in groups], ["B", "A"])
        self.assertEqual([g["count"] for g in groups], [2, 2])
        self.assertEqual([(g["recorded_date"], g["start_time"]) for g in groups],
                         [("2004-12-13", "14:05"), ("2004-12-13", None)])
        self.assertEqual(len(self.catalog.read("", "shared", "2004-12-13")["meetings"]), 2)
        self.assertEqual(self.catalog.read("", "shared", "2005-12-13")["meetings"], [])
        detail = self.catalog.read("A", "shared discussion")
        self.assertEqual(detail["matches"], ["turn1"])
        self.assertEqual(len(detail["entries"]), 2)
        turn = detail["entries"][1]
        self.assertEqual((turn["speaker"], turn["start_ms"], turn["end_ms"], turn["body"]),
                         ("A", 12500, 13250, "Shared discussion."))
        self.assertNotIn("team B", json.dumps(detail))
        self.assertEqual(self.catalog.read("C", ""), {"meeting": None})
        no_hits = self.catalog.read("B", "%'_")
        self.assertEqual(no_hits["matches"], [])
        self.assertEqual(len(no_hits["entries"]), 2)
        self.assertEqual(self.catalog.read("", "%'_")["meetings"], [])

    def test_missing_notes_cache_is_rebuilt_without_changing_the_catalog(self):
        path = self.catalog.cache
        self.assertEqual(path, self.catalog.catalog.parent.resolve() / "work/cache/meeting-notes.sqlite")
        before = self.catalog.catalog.read_bytes()
        expected = self.catalog.read("", "shared")
        path.rename(path.with_suffix(".old"))
        self.assertEqual(self.catalog.read("", "shared"), expected)
        self.assertTrue(path.is_file())
        self.assertEqual(self.catalog.catalog.read_bytes(), before)

    def test_repeated_reads_reuse_index_and_catalog_changes_remove_stale_notes(self):
        self.catalog.read("", "")
        with patch.object(AmiNotes, "store", side_effect=AssertionError("unnecessary rebuild")):
            self.catalog.read("B", "shared")
        with closing(sqlite3.connect(self.catalog.catalog)) as db:
            db.execute("DELETE FROM active_windows WHERE segment_id=1")
            db.commit()
        self.assertEqual([g["id"] for g in self.catalog.read("", "")["meetings"]], ["B"])
        with closing(sqlite3.connect(self.catalog.cache)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM notes WHERE meeting='A'").fetchone(), (0,))

class MeetingPassageTest(unittest.TestCase):
    """Small annotation archive with identical speaker letters in two recordings."""
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.notes = MeetingNotes(root / "audio_metadata.sqlite", ami_root=root, cache_dir=root / "work/cache")
        with closing(sqlite3.connect(self.notes.catalog)) as db:
            migrations = Path(__file__).resolve().parents[2] / "processing/storage"
            db.executescript((migrations / "001_catalog.sql").read_text())
            db.executescript((migrations / "002_acoustics.sql").read_text())
            db.execute("INSERT INTO feature_versions VALUES ('test','noise')")
            for i, key in enumerate(("M1","M2"), 1):
                db.execute("INSERT INTO recordings VALUES (?, 'ami', ?)", (i,key))
                db.execute("INSERT INTO audio_revisions VALUES (?,?,?,1000,30000,1)",(i,i,key))
                db.execute("INSERT INTO recording_metadata VALUES (?, ?, '', NULL,NULL,NULL)",(i,key))
                db.execute("INSERT INTO segments VALUES (?,?,0,30000)",(i,i))
                db.execute("INSERT INTO measurements(segment_id,version,raw_noisiness_mos) VALUES (?,'test',?)",(i,i+1))
                db.execute("INSERT INTO active_windows VALUES (?,'test')",(i,))
                db.execute("""INSERT INTO clip_acoustics(segment_id,version,pitch) VALUES
                           (?, 'pyin-8k-64ms-20ms-rms-v1', ?)""",(i,100*i))
            db.commit()
        with ZipFile(self.notes.archive,"w") as z:
            z.writestr("corpusResources/meetings.xml", "<root>"+"".join(
                f'<meeting observation="{k}" dateOnly="{i+1:02}-01-2005"><speaker nxt_agent="A"/><speaker nxt_agent="B"/></meeting>'
                for i,k in enumerate(("M1","M2")))+"</root>")
            for k in ("M1","M2"):
                for speaker, words in [("A",[("Opening",1,2),("Favourite",7,8),("animal",8,10),("Bye",22,23)]),
                                       ("B",[("Beagles",8,9.5),("are",9.5,9.75),("loyal",9.75,10.5)])]:
                    stem = f"{k}.{speaker}"
                    MeetingNotesTest.xml(z,f"words/{stem}.words.xml","".join(
                        f'<w nite:id="{stem}{i}" starttime="{a}" endtime="{b}">{word}</w>'
                        for i,(word,a,b) in enumerate(words)))
                    spans = [(0,0,1,6),(1,2,6,14),(3,3,21,25)] if speaker=="A" else [(0,2,5,16)]
                    MeetingNotesTest.xml(z,f"segments/{stem}.segments.xml","".join(
                        f'<segment nite:id="{stem}.s{i}" transcriber_start="{a}" transcriber_end="{b}">'
                        f'<nite:child href="{stem}.words.xml#id({stem}{first})..id({stem}{last})"/></segment>'
                        for i,(first,last,a,b) in enumerate(spans)))
                MeetingNotesTest.xml(z,f"topics/{k}.topic.xml",
                    f'<topic nite:id="pets" other_description="drawing animals"><nite:child href="{k}.A.words.xml#id({k}.A1)..id({k}.A2)"/>'
                    f'<nite:child href="{k}.B.words.xml#id({k}.B0)..id({k}.B2)"/></topic>')
                MeetingNotesTest.xml(z,f"abstractive/{k}.abssumm.xml",
                    '<abstract><sentence nite:id="summary">They discussed their favorite animal.</sentence>'
                    '<sentence nite:id="dogs">They explained their canine preferences.</sentence></abstract>')
                MeetingNotesTest.xml(z,f"dialogueActs/{k}.B.dialog-act.xml",
                    f'<dact nite:id="answer"><nite:child href="{k}.B.words.xml#id({k}.B0)..id({k}.B2)"/></dact>')
                MeetingNotesTest.xml(z,f"extractive/{k}.summlink.xml",
                    '<summlink><nite:pointer role="abstractive" href="summary.xml#id(dogs)"/>'
                    '<nite:pointer role="extractive" href="acts.xml#id(answer)"/></summlink>')

    def test_overlap_scope_date_noise_and_drilldown_use_same_word_intervals(self):
        plan = dict(scope="overlap",rules=[dict(field="speakers",op="gte",value=2),dict(field="duration",op="gt",value=1)])
        groups = self.notes.read("","",plan=plan)["meetings"]
        self.assertEqual([(g["id"],g["count"]) for g in groups],[("M2",1),("M1",1)])
        for group in groups:
            hits = self.notes.read(group["id"],"",plan=plan)["hits"]
            self.assertEqual(hits,group["excerpts"])
            self.assertEqual((hits[0]["start_ms"],hits[0]["end_ms"]),(8000,10000))
            self.assertEqual(hits[0]["metrics"]["tier"], 2)
            self.assertIn("rawMos", hits[0]["metrics"])
        self.assertEqual([g["id"] for g in self.notes.read("","","2005-01-01",plan=plan)["meetings"]],["M1"])
        self.assertEqual([g["id"] for g in self.notes.read("","",plan=plan,noise=2.2,direction="max")["meetings"]],["M1"])
        plan["rules"][0]["value"] = 3
        self.assertEqual(self.notes.read("","",plan=plan)["meetings"],[])

    def test_explicit_scope_without_other_filters(self):
        self.assertEqual(self.notes.read("M1", "")["hits"], [])
        for scope in ("excerpt", "conversation", "meeting"):
            with self.subTest(scope=scope):
                hits = self.notes.read("M1", "", plan={"scope": scope})["hits"]
                self.assertTrue(hits)
                self.assertEqual({hit["section"] for hit in hits}, {scope})
                if scope == "meeting":
                    self.assertEqual([(hit["start_ms"], hit["end_ms"]) for hit in hits], [(0, 30000)])

    def test_discussion_includes_indirect_replies_and_excludes_unrelated_turns(self):
        hits = self.notes.read("M1","Favorite animal")["hits"]
        self.assertEqual([h["id"] for h in hits],["summary","M1.A.s1","M1.B.s0"])
        self.assertEqual(hits[-1]["body"],"Beagles are loyal")
        self.assertEqual(hits[-1]["context"],"drawing animals")
        self.assertEqual(hits[-1]["annotatedTopic"], "drawing animals")
        plan = dict(scope="excerpt",topic="Favorite animal",speaker="B")
        self.assertEqual([r["id"] for r in self.notes.read("M2","",plan=plan)["hits"]],["M2.B.s0"])
        plan.update(scope="conversation")
        group = self.notes.read("M2","",plan=plan)["hits"][0]
        self.assertEqual((group["start_ms"], group["end_ms"]),(7000,10500))
        self.assertEqual(self.notes.read("","pianos")["meetings"],[])

    def test_chapter_membership_alone_does_not_make_a_topic_match(self):
        chapter = [dict(id="pets", body="drawing animals on the whiteboard")]
        def clip(key, body, label=None, action=None):
            return dict(id=key, origin=key, parent="pets", start_ms=1000, end_ms=1500,
                        body=body, topic=label, action=action)
        rows = [clip("prompt", "What's your favourite animal?"),
                clip("answer", "A beagle.", "animal description", "describing a dog breed"),
                clip("followup", "My family's beagle."),
                clip("filler", "Very good."),
                clip("aside", "Let's take a break and come back after lunch.")]
        result = DiscussionSearch("favorite animal", [], rows, chapter, [])
        self.assertEqual(result.direct | set(result.context), {"prompt", "answer", "followup"})
        self.assertIn("filler", DiscussionSearch("very good", [], rows, chapter, []).direct)

    def test_summary_links_find_the_spoken_answer_without_matching_words(self):
        hits = self.notes.read("M1","canine preferences")["hits"]
        self.assertEqual([r["id"] for r in hits], ["dogs","M1.B.s0"])
        self.assertEqual(hits[-1]["context"], "Linked AMI summary")

    def test_window_metrics_keep_their_source_and_combine_with_noisiness(self):
        plan = dict(scope="excerpt", rules=[dict(field="pitch",op="gte",value=180)])
        hits = self.notes.read("M2","",plan=plan,noise=2.8,direction="min")["hits"]
        self.assertEqual([(r["section"], r["start_ms"], r["end_ms"]) for r in hits],[("window",0,30000)])
        self.assertEqual(self.notes.read("M1","",plan=plan)["hits"],[])
        plan["speaker"] = "A"
        self.assertEqual(self.notes.read("M2","",plan=plan)["hits"],[])

    def test_quality_filters_require_full_coverage_and_weight_the_playback_interval(self):
        with closing(sqlite3.connect(self.notes.catalog)) as db:
            migration = Path(__file__).resolve().parents[2] / "processing/storage/003_nisqa.sql"
            db.executescript(migration.read_text())
            db.execute("UPDATE segments SET end_frame=8500 WHERE id=1")
            db.execute("INSERT INTO segments VALUES (3,1,8500,30000)")
            db.execute("""INSERT INTO measurements(segment_id,version,raw_noisiness_mos)
                          VALUES (3,'test',2)""")
            db.execute("INSERT INTO active_windows VALUES (3,'test')")
            db.execute("""UPDATE measurements SET raw_quality_mos=segment_id+1, raw_discontinuity_mos=4.5,
                          raw_coloration_mos=2.2, raw_loudness_mos=3.5 WHERE segment_id IN (1,3)""")
            db.commit()
        plan = dict(scope="overlap", rules=[dict(field="speakers",op="gte",value=2),
                                            dict(field="qualityMos",op="gte",value=3.5)])
        hits = self.notes.read("M1","",plan=plan,noise=2.2,direction="max")["hits"]
        self.assertEqual(len(hits), 1)
        self.assertEqual(hits[0]["metrics"]["qualityMos"], 3.5)
        self.assertEqual(hits[0]["metrics"]["discontinuityMos"], 4.5)
        self.assertEqual(self.notes.read("M2","",plan=plan)["hits"], [])
        plan["rules"][1]["op"] = "gt"
        self.assertEqual(self.notes.read("M1","",plan=plan)["hits"], [])
