"""Resolve AMI's word pointers before discarding punctuation and nonlexical events."""
import re
from dataclasses import dataclass
from itertools import groupby
from xml.etree import ElementTree as ET
from zipfile import ZipFile

from processing.meetings.alignment import timed_word

NITE = "{http://nite.sourceforge.net/}"


@dataclass(frozen=True)
class Word:
    id: str
    speaker: str
    start: int
    end: int
    text: str


@dataclass
class Unit:
    id: str
    scope: str
    parent_id: str | None
    start: int
    end: int
    words: list[Word]
    topic: str | None = None
    source_excerpt: str | None = None
    topic_evidence: bool = False


def evidence_passages(track, turn_by_word, punctuation, act_starts):
    """Partition one speaker's lexical track, independently of concurrent voices."""
    passage = []
    for word in track:
        if word is None or word.id not in turn_by_word:
            continue
        if passage:
            previous = passage[-1]
            mark = punctuation.get(previous.id)
            new_act = word.id in act_starts
            if (turn_by_word[word.id].parent_id != turn_by_word[previous.id].parent_id
                    or mark in {".", "?", "!", ";"}
                    or word.start - previous.end > 1800
                    or (new_act and mark == "," and len(passage) >= 4)
                    or (len(passage) >= 30 and (new_act or mark == ","))):
                yield passage
                passage = []
        passage.append(word)
    if passage:
        yield passage


class AmiAnnotationReader:
    """Resolve word pointers against the original XML order, including punctuation."""

    def __init__(self, archive, meeting, duration_ms):
        self.archive = archive
        self.meeting = meeting
        self.duration_ms = duration_ms
        self.tracks = {}
        self.position = {}

    def xml(self, name):
        return ET.fromstring(self.archive.read(name))

    def linked_words(self, node):
        result = []
        for link in node.findall(NITE + "child"):
            ids = re.findall(r"id\(([^)]+)\)", link.attrib["href"])
            speaker, first = self.position[ids[0]]
            last_speaker, last = self.position[ids[-1]]
            if speaker != last_speaker or last < first:
                raise ValueError(f"Invalid AMI word range {link.attrib['href']}")
            result.extend(w for w in self.tracks[speaker][first:last + 1] if w is not None)
        return sorted(result, key=lambda w: (w.start, w.speaker, w.end))

    def read(self):
        meeting, duration_ms = self.meeting, self.duration_ms
        key = f"ami/{meeting}"
        meetings = self.xml("corpusResources/meetings.xml")
        people = {p.get(NITE + "id"): p for p in self.xml("corpusResources/participants.xml")}
        roster = meetings.find(f"meeting[@observation='{meeting}']")
        if roster is None:
            raise ValueError(f"Meeting {meeting} is missing from the annotation archive")
        participants = {}
        all_words = []
        laughter = []
        punctuation = {}
        for person in roster.findall("speaker"):
            speaker, participant = person.attrib["nxt_agent"], person.attrib["global_name"]
            participants[speaker] = {"participant_id": participant, "role": person.get("role"),
                                     "corpus_sex": people[participant].get("sex")}
            track = []
            previous = None
            for i, item in enumerate(self.xml(f"words/{meeting}.{speaker}.words.xml")):
                word_id = item.attrib[NITE + "id"]
                self.position[word_id] = speaker, i
                if item.tag == "vocalsound" and item.get("type") == "laugh":
                    if item.get("starttime") is not None and item.get("endtime") is not None:
                        start, end = (round(float(item.attrib[k]) * 1000) for k in ("starttime", "endtime"))
                        if 0 <= start <= end <= duration_ms:
                            laughter.append(dict(id=word_id, start=start, end=end, speaker=speaker, source="AMI"))
                values = timed_word(item) if item.tag == "w" else None
                word = Word(word_id, speaker, *values) if values else None
                track.append(word)
                if word:
                    all_words.append(word)
                    previous = word
                elif item.get("punc") and previous:
                    punctuation[previous.id] = item.text
            self.tracks[speaker] = track

        if any(w.start < 0 or w.end > duration_ms for w in all_words):
            raise ValueError("Word times extend outside the supplied PCM recording")
        units = [Unit(key, "meeting", None, 0, duration_ms, all_words)]
        topic_of = self.read_topics(key, units)
        self.read_excerpts(key, participants, punctuation, topic_of, units)
        release = self.archive.read("00README_MANUAL.txt").splitlines()[0].decode("ascii")
        return participants, units, release, laughter

    def read_topics(self, key, units):
        meeting = self.meeting
        if f"topics/{meeting}.topic.xml" not in self.archive.NameToInfo:
            return {}
        topics = {t.get(NITE + "id"): t.get("name")
                  for t in self.xml("ontologies/default-topics.xml").iter("topicname")}
        topic_of = {}
        for node in self.xml(f"topics/{meeting}.topic.xml").findall("topic"):
            words = self.linked_words(node)
            if not words:
                continue
            label = node.get("other_description")
            if not label:
                pointer = node.find(NITE + "pointer").attrib["href"]
                label = topics[re.search(r"id\(([^)]+)\)", pointer).group(1)]
            uid = f"{key}/{node.attrib[NITE + 'id']}"
            units.append(Unit(uid, "conversation", key, min(w.start for w in words),
                              max(w.end for w in words), words, label))
            for word in words:
                if word.id in topic_of:
                    raise ValueError(f"Multiple topic memberships for {word.id}")
                topic_of[word.id] = uid
        return topic_of

    def read_excerpts(self, key, participants, punctuation, topic_of, units):
        meeting = self.meeting
        for speaker in participants:
            turn_by_word = {}
            for node in self.xml(f"segments/{meeting}.{speaker}.segments.xml"):
                # A transcriber segment can straddle a topic change.
                groups = groupby(self.linked_words(node), key=lambda w: topic_of.get(w.id, key))
                for part, (parent, group) in enumerate(groups, 1):
                    words = list(group)
                    uid = f"{key}/{node.attrib[NITE + 'id']}.{part}"
                    turn = Unit(uid, "excerpt", parent, words[0].start, max(w.end for w in words), words)
                    units.append(turn)
                    turn_by_word.update((w.id, turn) for w in words)

            # Dialogue-act boundaries can distinguish clauses in a transcribed sentence.
            act_starts = set()
            act_file = f"dialogueActs/{meeting}.{speaker}.dialog-act.xml"
            if act_file in self.archive.namelist():
                for act in self.xml(act_file):
                    words = self.linked_words(act)
                    if words:
                        act_starts.add(words[0].id)
            for words in evidence_passages(self.tracks[speaker], turn_by_word, punctuation, act_starts):
                turn = turn_by_word[words[0].id]
                if words == turn.words:
                    turn.topic_evidence = True
                else:
                    uid = f"{turn.id}/passage-{words[0].id}"
                    units.append(Unit(uid, "excerpt", turn.parent_id, words[0].start, max(w.end for w in words),
                                      words, source_excerpt=turn.id, topic_evidence=True))


def read_meeting(path, meeting, duration_ms):
    with ZipFile(path) as archive:
        return AmiAnnotationReader(archive, meeting, duration_ms).read()
