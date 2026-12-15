"""Build speaker timelines and find continuous intervals of simultaneous speech."""
from collections import Counter, defaultdict
from bisect import bisect_left
from xml.etree import ElementTree
from zipfile import ZipFile


def timed_word(item):
    if item.get("punc") or not item.text or "starttime" not in item.attrib or "endtime" not in item.attrib:
        return None
    start, end = (round(float(item.attrib[field]) * 1000) for field in ("starttime", "endtime"))
    if end > start:
        return start, end, item.text
    return None


def word_midpoints(tracks):
    return sorted((start + end) // 2 for words in tracks.values() for start, end, _ in words)


def count_words(midpoints, start, end):
    """Assign a word crossing a clip boundary to exactly one interval."""
    return bisect_left(midpoints, end) - bisect_left(midpoints, start)


class SpeakerTimeline:
    def __init__(self, tracks):
        self.tracks = tracks
        self.changes = defaultdict(Counter)
        for speaker, words in tracks.items():
            for start, end, _ in words:
                self.changes[start][speaker] += 1
                self.changes[end][speaker] -= 1

    @classmethod
    def from_archive(cls, archive, meeting, speakers):
        tracks = {}
        for speaker in speakers:
            root = ElementTree.fromstring(archive.read(f"words/{meeting}.{speaker}.words.xml"))
            tracks[speaker] = sorted(word for item in root.findall("w") if (word := timed_word(item)))
        return cls(tracks)

    @classmethod
    def recording_words(cls, path, meeting):
        if path.is_file():
            prefix, suffix = f"words/{meeting}.", ".words.xml"
            with ZipFile(path) as archive:
                speakers = [name[len(prefix):-len(suffix)] for name in archive.namelist()
                            if name.startswith(prefix) and name.endswith(suffix)]
                if speakers:
                    return cls.from_archive(archive, meeting, speakers).tracks
        return None

    def speakers_between(self, start, end):
        return sorted(speaker for speaker, track in self.tracks.items()
                      if any(a < end and b > start for a, b, _ in track))

    def overlap_regions(self, minimum):
        """Merge adjacent qualifying intervals; gaps of any length end a match."""
        active = Counter()
        regions = []
        times = sorted(self.changes)
        for start, end in zip(times, times[1:]):
            active.update(self.changes[start])
            speaking = {speaker for speaker, count in active.items() if count > 0}
            if len(speaking) < minimum:
                continue
            if regions and regions[-1][1] == start:
                regions[-1][1] = end
                regions[-1][2].update(speaking)
            else:
                regions.append([start, end, speaking])
        return regions

    def overlaps(self, minimum):
        result = []
        for start, end, speakers in self.overlap_regions(minimum):
            excerpts = []
            for speaker in sorted(speakers):
                track = self.tracks[speaker]
                spoken = [i for i, (s, e, _) in enumerate(track) if s < end and e > start]
                first, last = spoken[0], spoken[-1]
                # Two words of context per side, without crossing a long silence.
                left, right = first, last
                while left > max(0, first - 2) and track[left][0] - track[left - 1][1] < 650:
                    left -= 1
                while right < min(len(track) - 1, last + 2) and track[right + 1][0] - track[right][1] < 650:
                    right += 1
                phrase = lambda a, b: " ".join(word for _, _, word in track[a:b])
                excerpts.append({"speaker": speaker, "before": phrase(left, first), "during": phrase(first, last + 1),
                                 "after": phrase(last + 1, right + 1)})
            result.append({"start": start, "end": end, "voices": excerpts})
        return result
