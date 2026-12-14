"""Wall-clock timing from AMI aligned lexical words, in integer milliseconds."""
from dataclasses import dataclass

import numpy as np


@dataclass
class SpeechRun:
    start: int
    end: int
    first: set[str]
    last: set[str]


def speech_runs(words):
    runs = []
    for w in sorted(words, key=lambda w: (w.start, w.end)):
        if not runs or w.start > runs[-1].end:
            runs.append(SpeechRun(w.start, w.end, {w.speaker}, {w.speaker}))
            continue
        run = runs[-1]
        if w.start == run.start:
            run.first.add(w.speaker)
        if w.end > run.end:
            run.end, run.last = w.end, {w.speaker}
        elif w.end == run.end:
            run.last.add(w.speaker)
    return runs


def timing(unit):
    runs = speech_runs(unit.words)
    speech = sum(r.end - r.start for r in runs)
    duration = unit.end - unit.start
    silence = duration - speech
    pauses = []
    for left, right in zip(runs, runs[1:]):
        if right.start - left.end >= 250:
            pauses.append({"start_ms": left.end, "end_ms": right.start,
                           "speaker_change": left.last.isdisjoint(right.first)})
    return {
        "aligned_speech_ms": speech,
        "unaligned_ms": silence,
        "speech_to_silence_ratio": round(speech / silence, 3) if silence else None,
        "speaking_rate_wpm": round(60000 * len(unit.words) / duration, 2),
        "articulation_rate_wpm": (round(60000 * len(unit.words) / speech, 2)
                                  if unit.scope == "excerpt" and speech else None),
        "pauses": pauses,
    }


def solo_frames(words, speakers, starts, ends):
    """Select frames fully covered by one speaker's words and clear of all others."""
    touched = np.zeros(len(starts), dtype=int)
    covered = {}
    for speaker in speakers:
        inside = np.zeros(len(starts), dtype=bool)
        intersects = np.zeros(len(starts), dtype=bool)
        for run in speech_runs(w for w in words if w.speaker == speaker):
            intersects[ends.searchsorted(run.start, "right"):starts.searchsorted(run.end)] = True
            inside[starts.searchsorted(run.start):ends.searchsorted(run.end, "right")] = True
        covered[speaker] = inside
        touched += intersects
    return {s: mask & (touched == 1) for s, mask in covered.items()}


def background_frames(words, starts, ends):
    """Sample nearby room tone with a 100 ms guard around aligned speech."""
    nearby = np.zeros(len(starts), dtype=bool)
    guarded = np.zeros(len(starts), dtype=bool)
    for run in speech_runs(words):
        nearby[starts.searchsorted(run.start - 2000):ends.searchsorted(run.end + 2000, "right")] = True
        guarded[ends.searchsorted(run.start - 100, "right"):starts.searchsorted(run.end + 100)] = True
    return nearby & ~guarded
