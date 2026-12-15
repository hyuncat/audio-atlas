"""Filter indexed AMI passages and resolve topics to their annotated discussion."""

import math
import operator
import re
import sqlite3
import struct
from contextlib import closing
from bisect import bisect_right
from collections import Counter, defaultdict
from functools import lru_cache

from processing.storage.catalog import SQLiteCatalog
from processing.storage.embeddings import DEMO, demo_entries


class CachedTopicVocabulary:
    """Compare existing verified descriptions when the query itself has a cached vector."""

    @staticmethod
    @lru_cache(maxsize=1)
    def load():
        descriptions = {}
        labels = demo_entries()
        with closing(sqlite3.connect(DEMO.as_uri() + "?mode=ro", uri=True)) as db:
            for field in ("label", "action"):
                for uid, blob in db.execute(f"SELECT passage_id,data FROM entries JOIN vectors ON vectors.id={field}_vector"):
                    text = labels[uid][field]
                    descriptions[text.casefold().replace("favourite", "favorite")] = struct.unpack("<64f", blob)
        return descriptions

    def __init__(self, query):
        self.vectors = self.load()
        self.query = self.vectors.get(query.casefold().replace("favourite", "favorite"))

    def supports(self, label, action):
        if not self.query or not label or not action:
            return False
        def similarity(text):
            vector = self.vectors.get(text.casefold().replace("favourite", "favorite"), ())
            return sum(x * y for x, y in zip(self.query, vector))
        # Require both independently verified descriptions to support this reading.
        return similarity(label) >= 0.30 and similarity(action) >= 0.25


class DiscussionSearch:
    @staticmethod
    def terms(text):
        words = re.findall(r"[^\W_]+(?:['’][^\W_]+)*", text.casefold().replace("favourite", "favorite"))
        return {
            w[:-1] if len(w) > 3 and w.endswith("s") and not w.endswith(("ss", "us", "is")) else w
            for w in words
        }

    def __init__(self, text, notes, excerpts, topics, links):
        self.direct, self.context = set(), {}
        if not text:
            return
        terms = self.terms(text)

        if not terms:
            return
        links = list(links)
        summaries = {n["id"] for n in notes if n["section"] != "transcript" and terms <= self.terms(n["body"])}
        self.direct.update(summaries)
        linked = {origin for summary, origin in links if summary in summaries}
        cited = {origin for _, origin in links}
        annotations = {n["id"]: n["body"] for n in topics if n["body"] != "Conversation"}
        names = {n["id"]: n.get("topic") or annotations.get(n["id"], "") for n in topics}
        titles = {key: self.terms(name) for key, name in names.items()}
        anchors = defaultdict(list)
        bridges = defaultdict(Counter)
        evidence = {}
        # A generated topic or action describes this particular spoken passage.
        for n in excerpts:
            body = self.terms(n["body"])
            description = self.terms((n.get("topic") or "") + " " + (n.get("action") or ""))
            evidence[n["id"]] = body, description
            annotation = annotations.get(n["parent"], "")
            named = not n.get("topic") and bool(body - self.generic) and terms == self.terms(annotation)
            if terms <= body or terms <= description or named:
                self.direct.add(n["id"])
                if n["parent"]:
                    anchors[n["parent"]].append(n)
                    bridges[n["parent"]].update(self.terms(n.get("topic") or "") - self.generic)
                    bridges[n["parent"]].update((body & description) - self.generic)

        related = {key for key, title in titles.items() if terms & title and
                   (key in anchors or terms <= title or any(n["parent"] == key and n["origin"] in linked for n in excerpts))}
        vocabulary = CachedTopicVocabulary(text)
        subjects = {}
        for key in related:
            subjects[key] = (terms & titles[key]) | {w for w, count in bridges[key].items()
                                                      if count >= 2 and w not in terms}
        # Learn names from concise, grounded replies such as "A beagle". This
        # admits other mentions of the same animal without expanding the entire chapter.
        names_in_answers = defaultdict(set)
        semantic = set()
        for n in excerpts:
            uid, parent = n["id"], n["parent"]
            if parent not in subjects:
                continue
            body, description = evidence[uid]
            if vocabulary.supports(n.get("topic"), n.get("action")):
                semantic.add(uid)
            if subjects[parent] & description or uid in semantic:
                content = body - self.generic
                if len(content) == 1:
                    names_in_answers[parent].update(content)
                names_in_answers[parent].update((body & self.terms(n.get("topic") or "")) - self.generic - terms)
        for n in excerpts:
            uid, parent = n["id"], n["parent"]
            body, description = evidence[uid]
            if not (body - self.generic) or uid in self.direct:
                continue
            if parent in related:
                # Require a subject word in the clip, or a term corroborated by the
                # direct answers in this chapter (for example, a named pet).
                grounded = uid in semantic or bool(subjects[parent] & (body | description) or
                                                   names_in_answers[parent] & body)
                # For meetings without generated descriptions, AMI sometimes cites
                # an answer to another speaker mid-utterance in its summary.
                cited_reply = not n.get("whole_id") and n["origin"] in cited and any(
                    a["start_ms"] < n["end_ms"] and n["start_ms"] < a["end_ms"] for a in anchors[parent])
                if grounded or cited_reply or (n["origin"] in linked and not n.get("whole_id")):
                    self.context[uid] = names[parent]
            elif not related and n["origin"] in linked and not n.get("whole_id"):
                self.context[uid] = "Linked AMI summary"

    acknowledgments = set("a ah alright cool excellent good great hmm i lovely mm nice oh ok okay really right sure thanks that that's then uh um very well yeah yep yes you".split())
    generic = acknowledgments | set("an and as at be but can could do for from he her his in is it its me my of on or our she so the their them they this to we with would your like description describing expressing".split())


class NoiseWindows:
    fields = ("rawMos", "qualityMos", "discontinuityMos", "colorationMos", "loudnessMos")

    def __init__(self, db, meeting):
        self.windows, self.ends = [], []
        if not db.execute("SELECT 1 FROM sqlite_schema WHERE name='searchable_noisiness'").fetchone():
            return
        rows = db.execute(
            f"""
            SELECT n.start_ms, n.end_ms, n.raw_noisiness_mos, {SQLiteCatalog.quality_columns(db)}
            FROM searchable_noisiness n JOIN measurements m USING (segment_id, version)
            JOIN segments s ON s.id=n.segment_id JOIN audio_revisions v ON v.id=s.revision_id
            WHERE n.dataset='ami' AND n.native_key=? AND v.sha256 || '.wav'=? ORDER BY n.start_ms
        """,
            (meeting["id"], meeting["media"]),
        )
        self.windows = list(rows)
        self.ends = [r[1] for r in self.windows]

    def measurements(self, start, end):
        i = bisect_right(self.ends, start)
        covered = 0
        totals = dict.fromkeys(self.fields, 0.0)
        while i < len(self.windows) and self.windows[i][0] < end:
            a, b, *values = self.windows[i]
            span = min(end, b) - max(start, a)
            covered += span
            for field, value in zip(self.fields, values, strict=True):
                if value is None:
                    totals.pop(field, None)
                elif field in totals:
                    totals[field] += value * span
            i += 1
        if not covered or covered != end - start:
            return {}
        ratings = {field: total / covered for field, total in totals.items()}
        ratings["score"] = ratings["rawMos"]
        return ratings


class MeetingSearch:
    comparisons = dict(eq=operator.eq, lt=operator.lt, gt=operator.gt, lte=operator.le, gte=operator.ge)
    acoustic = {"pitch", "level", "rate", "pitchRange", "levelRange", "snr"}
    quality = set(NoiseWindows.fields)
    scopes = {"excerpt", "conversation", "meeting", "overlap", "laughter"}

    def __init__(self, plan, text, noise=None, direction="min"):
        self.scope = plan.get("scope", "excerpt")
        self.speaker = plan.get("speaker", "")
        topic = plan.get("topic") or text
        if not isinstance(topic, str) or len(topic) > 300:
            raise ValueError("Invalid discussion topic")
        self.topic = topic.strip()
        self.rules = plan.get("rules", [])
        self.noise = noise
        self.direction = direction
        if (
            self.scope not in self.scopes
            or self.speaker not in ("", "A", "B", "C", "D")
            or not isinstance(self.rules, list)
            or len(self.rules) > 2 * (len(self.acoustic) + len(self.quality) + 3)
        ):
            raise ValueError("Invalid meeting filters")
        for r in self.rules:
            if (
                r["field"] not in self.acoustic | self.quality | {"duration", "speakers", "gap"}
                or r["op"] not in self.comparisons
                or not math.isfinite(r["value"])
                or (r["field"] in self.quality and not 1 <= r["value"] <= 5)
            ):
                raise ValueError("Invalid numeric comparison")
        self.tier = next((r["value"] for r in self.rules if r["field"] == "speakers"), 2)
        if self.scope == "overlap":
            counts = [r for r in self.rules if r["field"] == "speakers"]
            if (
                self.speaker
                or self.topic
                or self.tier not in (2, 3, 4)
                or len(counts) > 1
                or any(r["op"] != "gte" for r in counts)
                or any(r["field"] not in self.quality | {"duration", "speakers"} for r in self.rules)
            ):
                raise ValueError("Choose an overlap tier and optional duration or quality filters")
        if self.scope == "laughter" and (self.topic or any(r["field"] not in self.quality | {"duration"} for r in self.rules)):
            raise ValueError("Choose a speaker, duration or quality filter for laughter")
        self.filtered = bool(self.speaker or self.rules or self.scope != "excerpt" or noise is not None)

    def accepts(self, target, evidence, windows):
        if self.speaker and evidence["speaker"] != self.speaker:
            return False
        ratings = windows.measurements(target["start_ms"], target["end_ms"]) if windows is not None else {}
        for r in self.rules:
            field = r["field"]
            if field in self.quality:
                value = ratings.get(field)
            elif field == "duration":
                if target["section"] == "laughter" and not target["event_ms"]:
                    return False
                value = (target["end_ms"] - target["start_ms"]) / 1000
            elif field == "speakers" and self.scope == "overlap":
                continue  # Membership in the requested minimum-overlap tier establishes this.
            else:
                value = (evidence if field in self.acoustic else target)[field]
            if value is None or not self.comparisons[r["op"]](value, r["value"]):
                return False
        if self.noise is not None:
            score = ratings.get("score")
            if score is None or not (score >= self.noise if self.direction == "min" else score <= self.noise):
                return False
        return True

    @staticmethod
    def units(db, key, scope):
        return [
            dict(r)
            for r in db.execute(
                """SELECT u.*, d.topic, d.action, d.whole_id, d.wordCount, d.rateTimeMs, l.detectorScore
                   FROM units u LEFT JOIN unit_details d USING (meeting,id)
                   LEFT JOIN laughter_scores l USING (meeting,id)
                   WHERE u.meeting=? AND section=? ORDER BY start_ms,end_ms,u.id""",
                (key, scope),
            )
        ]

    @staticmethod
    def catalog_windows(source, meeting):
        if not source.execute("SELECT 1 FROM sqlite_schema WHERE name='searchable_acoustics'").fetchone():
            return
        rows = source.execute(
            f"""
            SELECT s.id, round(1000.0*s.start_frame/v.sample_rate), round(1000.0*s.end_frame/v.sample_rate),
                {SQLiteCatalog.acoustic_columns(source)}
            FROM searchable_acoustics a JOIN segments s ON s.id=a.segment_id
            JOIN active_windows w ON w.segment_id=s.id JOIN audio_revisions v ON v.id=s.revision_id
            JOIN recordings r ON r.id=v.recording_id
            WHERE r.dataset='ami' AND r.native_key=? AND v.sha256 || '.wav'=? ORDER BY s.start_frame
        """,
            (meeting["id"], meeting["media"]),
        )
        for uid, a, b, level, level_range, pitch, pitch_range, snr, voiced in rows:
            evidence = dict(
                id=f"window/{uid}",
                section="window",
                start_ms=int(a),
                end_ms=int(b),
                speaker=None,
                speakers=None,
                pitch=pitch,
                level=level,
                pitchRange=pitch_range,
                levelRange=level_range,
                snr=snr,
                voicedMs=voiced,
                rate=None,
                gap=None,
                body="Measured recording window",
            )
            yield evidence

    def catalog_hits(self, source, meeting, excerpts, discussion, parents, whole, windows):
        # A mixed-window measurement can support an unattributed passage search.
        # Source speaker measurements take precedence when the recording has them.
        fields = [r["field"] for r in self.rules if r["field"] in self.acoustic]
        if self.speaker or not fields or any(any(e[f] is not None for e in excerpts) for f in fields):
            return
        for evidence in self.catalog_windows(source, meeting):
            a, b = evidence["start_ms"], evidence["end_ms"]
            target = evidence
            if self.scope == "conversation":
                target = next((p for p in parents.values() if p["start_ms"] <= a and b <= p["end_ms"]), None)
            elif whole:
                target = whole
            if target is None or not self.accepts(target, evidence, windows):
                continue
            if self.topic:
                witness = next(
                    (
                        e
                        for e in excerpts
                        if a <= e["start_ms"]
                        and e["end_ms"] <= b
                        and (e["id"] in discussion.direct or e["id"] in discussion.context)
                    ),
                    None,
                )
                if witness is None:
                    continue
                evidence["body"] = witness["body"]
            hit = {**target, "body": evidence["body"], "context": "Catalog window measurement"}
            if target is not evidence:
                hit["evidence"] = evidence
            yield hit

    def hits(self, db, source, meeting, notes, noise_windows):
        key = meeting["id"]
        needs_ratings = self.noise is not None or any(r["field"] in self.quality for r in self.rules)
        windows = noise_windows if needs_ratings else None

        def units(scope):
            return self.units(db, key, scope)

        if self.scope in ("overlap", "laughter"):
            return [
                u
                for u in units(self.scope)
                if (self.scope != "overlap" or u["tier"] == self.tier) and self.accepts(u, u, windows)
            ]
        excerpts = units("excerpt")
        if self.topic:
            clauses = units("clause")
            split = {c["whole_id"] for c in clauses}
            excerpts = sorted([e for e in excerpts if e["id"] not in split] + clauses, key=lambda e: e["start_ms"])
        topics = units("conversation")
        links = (
            db.execute("SELECT summary,origin FROM summary_evidence WHERE meeting=?", (key,))
            if self.topic
            else ()
        )
        discussion = DiscussionSearch(self.topic, notes, excerpts, topics, links)
        hits = {
            n["id"]: n
            for n in notes
            if n["id"] in discussion.direct and n["section"] != "transcript" and not self.filtered
        }
        parents = {u["id"]: u for u in topics}
        whole = units("meeting")[0] if self.scope == "meeting" else None
        for excerpt in excerpts:
            uid = excerpt["id"]
            if self.topic and uid not in discussion.direct and uid not in discussion.context:
                continue
            target = whole or excerpt
            if self.scope == "conversation":
                target = parents.get(excerpt["parent"])
            if target is None or target["id"] in hits or not self.accepts(target, excerpt, windows):
                continue
            hit = target.copy()
            if self.scope in ("conversation", "meeting"):
                hit["context"] = target["body"]
                hit["body"] = excerpt["body"]
                hit["evidence"] = excerpt
            elif uid in discussion.context:
                hit["context"] = discussion.context[uid]
            hits[target["id"]] = hit
        for hit in self.catalog_hits(source, meeting, excerpts, discussion, parents, whole, windows):
            hits.setdefault(hit["id"], hit)
        return sorted(hits.values(), key=lambda h: (h["start_ms"] is not None, h["start_ms"] or 0, h["id"]))
