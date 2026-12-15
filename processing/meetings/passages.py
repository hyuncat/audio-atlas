"""Resolve AMI annotation pointers into searchable, recording-local intervals."""

import json
import re
from bisect import bisect_left, bisect_right
from collections import defaultdict
from itertools import groupby

from processing.meetings.alignment import SpeakerTimeline, timed_word

NITE = "{http://nite.sourceforge.net/}"
SCHEMA = """
    CREATE TABLE IF NOT EXISTS meeting_words (
        meeting TEXT PRIMARY KEY REFERENCES meetings ON DELETE CASCADE, tracks TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS units (
        meeting TEXT NOT NULL REFERENCES meetings ON DELETE CASCADE,
        id TEXT NOT NULL, section TEXT NOT NULL, body TEXT NOT NULL,
        start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL,
        speaker TEXT, parent TEXT, origin TEXT, tier INTEGER, speakers INTEGER,
        gap REAL, pitch REAL, level REAL, rate REAL, pitchRange REAL, levelRange REAL, snr REAL,
        event_ms INTEGER, PRIMARY KEY(meeting, id)
    );
    CREATE INDEX IF NOT EXISTS unit_scope ON units(meeting, section, start_ms);
    CREATE TABLE IF NOT EXISTS unit_details (
        meeting TEXT NOT NULL REFERENCES meetings ON DELETE CASCADE, id TEXT NOT NULL,
        whole_id TEXT, topic TEXT, action TEXT, wordCount INTEGER, rateTimeMs INTEGER,
        PRIMARY KEY(meeting, id)
    );
    CREATE TABLE IF NOT EXISTS laughter_scores (
        meeting TEXT NOT NULL REFERENCES meetings ON DELETE CASCADE, id TEXT NOT NULL, detectorScore REAL,
        PRIMARY KEY(meeting, id)
    );
    CREATE TABLE IF NOT EXISTS summary_evidence (
        meeting TEXT NOT NULL REFERENCES meetings ON DELETE CASCADE, summary TEXT, origin TEXT,
        PRIMARY KEY(meeting, summary, origin)
    );
"""


class AmiPassages:
    def __init__(self, source, key, roster, duration):
        self.source, self.key, self.duration = source, key, duration
        self.words, self.indices, self.segments = {}, {}, {}
        self.lexical, self.events = {}, {}
        for person in roster.findall("speaker"):
            speaker = person.get("nxt_agent")
            name = f"{key}.{speaker}.words.xml"
            if "words/" + name not in source.archive.NameToInfo:
                continue
            track = list(source.xml("words/" + name))
            self.words[name] = track
            self.indices[name] = {item.get(NITE + "id"): i for i, item in enumerate(track)}
            aligned = []
            for item in track:
                uid = item.get(NITE + "id")
                if (
                    item.tag == "vocalsound"
                    and item.get("type") == "laugh"
                    and item.get("starttime")
                    and item.get("endtime")
                ):
                    self.events[uid] = dict(
                        id=uid,
                        speaker=speaker,
                        source="AMI",
                        start=round(float(item.get("starttime")) * 1000),
                        end=round(float(item.get("endtime")) * 1000),
                    )
                word = timed_word(item) if item.tag == "w" else None
                if word and 0 <= word[0] < word[1] <= duration:
                    aligned.append(word)
            self.lexical[speaker] = sorted(aligned)
            self.segments[speaker] = self.optional(f"segments/{key}.{speaker}.segments.xml")
        self.spans = {
            s: (sorted(a for a, _, _ in words), sorted(b for _, b, _ in words))
            for s, words in self.lexical.items()
        }

    def optional(self, path):
        return self.source.xml(path) if path in self.source.archive.NameToInfo else ()

    def linked(self, node, speaker=None):
        for link in node.findall(NITE + "child"):
            name, _, fragment = link.get("href", "").partition("#")
            ids = re.findall(r"id\(([^)]+)\)", fragment)
            if name == "words.xml" and speaker:
                name = f"{self.key}.{speaker}.words.xml"
            ix = self.indices.get(name, {})
            if ids and ids[0] in ix and ids[-1] in ix:
                yield from self.words[name][ix[ids[0]] : ix[ids[-1]] + 1]

    @staticmethod
    def body(words):
        return re.sub(r"\s+([.,?!:;])", r"\1", " ".join(w.text for w in words if w.tag == "w" and w.text))

    def turns(self):
        for speaker, segments in self.segments.items():
            for segment in segments:
                words = [w for w in self.linked(segment, speaker) if w.tag == "w" and w.text]
                if not any(w.get("punc") != "true" for w in words):
                    continue
                start = max(0, round(float(segment.attrib["transcriber_start"]) * 1000))
                end = min(self.duration, round(float(segment.attrib["transcriber_end"]) * 1000))
                if end > start:
                    yield segment.attrib[NITE + "id"], speaker, start, end, words

    def speakers(self, start, end):
        return sum(bisect_left(starts, end) > bisect_right(ends, start) for starts, ends in self.spans.values())

    @staticmethod
    def gap(words):
        # Merge overlapping lexical intervals; count a silence only at a speaker change.
        last, last_voices, longest = None, set(), 0
        for start, group in groupby(sorted(words), key=lambda word: word[0]):
            group = list(group)
            if last is not None and start - last >= 250 and last_voices.isdisjoint(w[2] for w in group):
                longest = max(longest, start - last)
            for _, end, speaker in group:
                if last is None or end > last:
                    last, last_voices = end, {speaker}
                elif end == last:
                    last_voices.add(speaker)
        return longest / 1000

    def store(self, db, turns, measured, detected, labels):
        if self.lexical:
            db.execute("INSERT INTO meeting_words VALUES (?,?)", (self.key, json.dumps(self.lexical)))
        details, clauses = [], defaultdict(list)
        for feature in measured.values():
            if feature.get("sourceExcerpt"):
                clauses[feature["sourceExcerpt"]].append(feature)

        def describe(uid, feature, whole_id=None):
            label = labels.get(feature["id"], {})
            details.append((self.key, uid, whole_id, label.get("label"), label.get("action"),
                            feature.get("wordCount"), feature.get("rateTimeMs")))

        rows, parents, origins = [], {}, {}
        bounds = [(a, b, s) for s, t in self.lexical.items() for a, b, _ in t]

        def add(uid, scope, body, start, end, **data):
            rows.append(
                dict(meeting=self.key, id=uid, section=scope, body=body, start_ms=start, end_ms=end, **data)
            )

        add(
            "meeting",
            "meeting",
            self.key,
            0,
            self.duration,
            gap=self.gap(bounds),
            speakers=self.speakers(0, self.duration),
        )
        if (whole := measured.get(f"ami/{self.key}")) and whole["end"] == self.duration:
            rows[-1].update(whole["values"])
            describe("meeting", whole)
        ontology = {
            n.get(NITE + "id"): n.get("name")
            for root in self.optional("ontologies/default-topics.xml")
            for n in root.iter("topicname")
        }
        for node in self.optional(f"topics/{self.key}.topic.xml"):
            uid = node.get(NITE + "id")
            aligned = []
            for w in self.linked(node):
                parents[w.get(NITE + "id")] = uid
                word = timed_word(w) if w.tag == "w" else None
                if word and 0 <= word[0] < word[1] <= self.duration:
                    aligned.append(word)
            if not aligned:
                continue
            start, end = min(w[0] for w in aligned), max(w[1] for w in aligned)
            pointer = node.find(NITE + "pointer")
            ref = re.search(r"id\(([^)]+)\)", pointer.get("href", "")) if pointer is not None else None
            title = node.get("other_description") or (ontology.get(ref[1]) if ref else None) or "Conversation"
            add(
                uid,
                "conversation",
                title,
                start,
                end,
                speakers=self.speakers(start, end),
                gap=self.gap((a, b, s) for a, b, s in bounds if a < end and b > start),
            )
            feature = measured.get(f"ami/{self.key}/{uid}")
            if feature and (feature["start"], feature["end"]) == (start, end):
                rows[-1].update(feature["values"])
                describe(uid, feature)
        for uid, speaker, start, end, words in turns:
            lexical = [w for w in words if w.get("punc") != "true"]
            origins.update((w.get(NITE + "id"), uid) for w in lexical)
            # AMI can change discussion topic partway through a transcriber segment.
            aligned = [w for w in lexical if timed_word(w)]
            parts = [
                (parent, list(group))
                for parent, group in groupby(aligned, lambda w: parents.get(w.get(NITE + "id")))
            ]
            for i, (parent, group) in enumerate(parts or [(None, lexical)], 1):
                times = [t for w in group if (t := timed_word(w))]
                a, b = (
                    (max(0, min(t[0] for t in times)), min(self.duration, max(t[1] for t in times)))
                    if times
                    else (start, end)
                )
                if b <= a:
                    continue
                indexed = measured.get(f"ami/{self.key}/{uid}.{i}")
                values = indexed["values"] if indexed and (indexed["start"], indexed["end"]) == (a, b) else {}
                unit_id = uid if len(parts) <= 1 else f"{uid}.{i}"
                add(
                    unit_id,
                    "excerpt",
                    self.body(words if len(parts) <= 1 else group),
                    a,
                    b,
                    speaker=speaker,
                    origin=uid,
                    parent=parent,
                    speakers=self.speakers(a, b) or None,
                    **values,
                )
                if indexed and values:
                    describe(unit_id, indexed)
                    for clause in clauses[indexed["id"]]:
                        if not 0 <= clause["start"] < clause["end"] <= self.duration:
                            continue
                        clause_id = clause["id"]
                        add(clause_id, "clause", clause["text"], clause["start"], clause["end"],
                            speaker=speaker, origin=uid, parent=parent,
                            speakers=len(clause["speakers"]), **clause["values"])
                        describe(clause_id, clause, unit_id)
        db.executemany("INSERT INTO unit_details VALUES (?,?,?,?,?,?,?)", details)
        timeline = SpeakerTimeline(self.lexical)
        for tier in range(2, len(self.lexical) + 1):
            for hit in timeline.overlaps(tier):
                a, b = hit["start"], hit["end"]
                body = "\n".join(v["speaker"] + " · " + v["during"] for v in hit["voices"])
                add(f"overlap/{tier}/{a}-{b}", "overlap", body, a, b, tier=tier)
        for event in {**self.events, **detected}.values():
            a, b = event["start"], event["end"]
            if not 0 <= a <= b <= self.duration:
                continue
            point = a == b
            add(
                "laugh/" + event["id"],
                "laughter",
                "Annotated laughter" if event["source"] == "AMI" else "Possible laughter",
                max(0, a - 1000) if point else a,
                min(self.duration, b + 1000) if point else b,
                speaker=event.get("speaker"),
                event_ms=b - a,
            )
        db.executemany("INSERT INTO laughter_scores VALUES (?,?,?)", (
            (self.key, "laugh/" + event["id"], event["score"]) for event in detected.values() if "score" in event
        ))
        columns = [r[1] for r in db.execute("PRAGMA table_info(units)")]
        db.executemany(
            "INSERT INTO units VALUES (" + ",".join("?" for _ in columns) + ")",
            ([row.get(c) for c in columns] for row in rows),
        )
        self.store_links(db, origins)

    def store_links(self, db, origins):
        acts = {}
        for speaker in self.segments:
            for act in self.optional(f"dialogueActs/{self.key}.{speaker}.dialog-act.xml"):
                acts[act.get(NITE + "id")] = {
                    origins[w.get(NITE + "id")] for w in self.linked(act) if w.get(NITE + "id") in origins
                }
        links = set()
        for link in self.optional(f"extractive/{self.key}.summlink.xml"):
            refs = {
                p.get("role"): re.findall(r"id\(([^)]+)\)", p.get("href", ""))
                for p in link.findall(NITE + "pointer")
            }
            for summary in refs.get("abstractive", []):
                for act in refs.get("extractive", []):
                    links.update((self.key, summary, origin) for origin in acts.get(act, ()))
        db.executemany("INSERT INTO summary_evidence VALUES (?,?,?)", sorted(links))


def passage_features(record, timeline):
    start, end = record["start_ms"], record["end_ms"]
    temporal = record["temporal"]
    prosody = record.get("prosody") or {}
    excerpt = record["scope"] == "excerpt"
    speakers = record["speaker_ids"]
    author = speakers[0] if excerpt else None
    if excerpt:
        speakers = timeline.speakers_between(start, end)
    rate = temporal["speaking_rate_wpm"]
    span = temporal.get("rate_span_ms")
    rate_time = end - start
    if excerpt and span and rate is not None:
        rate_time = span[1] - span[0] - temporal["rate_laughter_ms"]
    elif rate is None:
        rate = round(60000 * record["word_count"] / rate_time, 2)
    return {
        "id": record["id"], "parent": record["parent_id"], "scope": record["scope"], "start": start, "end": end,
        "speakers": speakers, "author": author, "topic": record["topic"], "text": record.get("transcript", ""),
        **({"sourceExcerpt": record["source_excerpt"]} if record.get("source_excerpt") else {}),
        "topicEvidence": excerpt and record["topic_evidence"],
        "wordCount": record["word_count"], "rateTimeMs": rate_time,
        "gap": max(((p["end_ms"] - p["start_ms"]) / 1000 for p in temporal["pauses"]
                    if p["speaker_change"]), default=0),
        "values": {"pitch": prosody.get("median_f0_hz"), "level": prosody.get("median_dbfs"),
                   "rate": rate, "pitchRange": prosody.get("pitch_range_hz"),
                   "levelRange": prosody.get("volume_variation_db"), "snr": record["mix_acoustics"]["snr_proxy_db"]},
    }
