"""Summarize one annotated AMI recording using shared full-recording curves."""
import gzip
import hashlib
import json
from collections import Counter
from pathlib import Path

import numpy as np
from scipy.io import wavfile

from processing.audio import acoustic, attune
from processing.audio.attune import FRAME_MS, HOP_MS
from processing.meetings.alignment import SpeakerTimeline
from processing.meetings import prosody
from processing.meetings.annotations import read_meeting
from processing.meetings.speech_timing import add_speech_timing
from processing.meetings.temporal import background_frames, solo_frames, timing
from processing.storage.files import write_atomic


class MeetingAnalyzer:
    """Share the decoded mix, frame masks and pitch curves across all time intervals."""

    def __init__(self, wav, annotations, *, profile=None):
        self.profile = profile
        self.key = wav.name.removesuffix(".Mix-Headset.wav")
        self.wav = wav
        self.annotations = annotations
        self.rate, self.pcm = wavfile.read(wav, mmap=True)
        if self.pcm.ndim != 1 or self.pcm.dtype != np.int16:
            raise ValueError("Expected AMI's original mono 16-bit PCM headset mix")
        duration_ms = round(1000 * len(self.pcm) / self.rate)
        self.participants, self.units, self.release, self.laughs = read_meeting(annotations, self.key, duration_ms)
        words = self.units[0].words
        size, hop = attune.grid(self.rate)
        windows = attune.analysis_frames(self.pcm, self.rate)
        self.starts = np.arange(len(windows)) * hop * 1000 / self.rate
        self.ends = self.starts + size * 1000 / self.rate
        self.solo = solo_frames(words, self.participants, self.starts, self.ends)
        self.quiet = background_frames(words, self.starts, self.ends)
        self.any_solo = np.logical_or.reduce(list(self.solo.values()))
        self.power = np.concatenate([windows[i:i + 512].var(axis=1) for i in range(0, len(windows), 512)])
        self.dropouts = acoustic.zero_runs(self.pcm, self.rate, words)
        if profile is None:
            self.curves, self.method = attune.detect(self.pcm.astype(np.float32) / 32768, self.rate)
        else:
            self.curves = (profile["dbfs"], profile["hz"], profile["confidence"])
            self.method = profile["info"]["attune"]
        self.timeline = SpeakerTimeline({
            s: sorted((w.start, w.end, w.text) for w in words if w.speaker == s) for s in self.participants
        })

    def measure_unit(self, unit):
        voices = sorted({w.speaker for w in unit.words})
        excerpt = unit.scope == "excerpt"
        inside = (self.starts >= unit.start) & (self.ends <= unit.end)
        eligible = inside & (self.solo[voices[0]] if excerpt else self.any_solo)
        nearby = (self.starts >= unit.start - 2000) & (self.ends <= unit.end + 2000)
        samples = self.pcm[round(unit.start * self.rate / 1000):round(unit.end * self.rate / 1000)]
        signal = acoustic.pcm_features(samples, self.rate)
        signal.update(
            snr_proxy_db=acoustic.snr_proxy_db(self.power[eligible], self.power[self.quiet & nearby]),
            snr_active_frames=int(eligible.sum()), snr_background_frames=int((self.quiet & nearby).sum()),
            zero_run_candidates=[d for d in self.dropouts if unit.start <= d["start_ms"] and d["end_ms"] <= unit.end],
        )
        if unit.scope == "meeting":
            signal["integrated_lufs"] = (self.profile["info"]["integrated_lufs"] if self.profile is not None
                                         else acoustic.integrated_lufs(self.wav))
        record = {
            "id": unit.id, "scope": unit.scope, "parent_id": unit.parent_id,
            "recording_id": self.units[0].id, "start_ms": unit.start, "end_ms": unit.end,
            "speaker_ids": voices, "topic": unit.topic, "word_count": len(unit.words),
            "vocabulary": dict(sorted(Counter(w.text.casefold() for w in unit.words).items())),
            "temporal": timing(unit), "mix_acoustics": signal,
        }
        if excerpt:
            record["transcript"] = " ".join(w.text for w in unit.words)
            record["prosody"] = prosody.summarize(self.curves, eligible)
            if unit.source_excerpt:
                record["source_excerpt"] = unit.source_excerpt
            record["topic_evidence"] = unit.topic_evidence
        return record

    def report(self, timing_model_dir: Path):
        records = [self.measure_unit(unit) for unit in self.units]
        for speaker, profile in self.participants.items():
            profile["prosody"] = prosody.summarize(self.curves, self.solo[speaker])
        with self.wav.open("rb") as audio, self.annotations.open("rb") as archive:
            sources = {"wav": self.wav.name, "wav_sha256": hashlib.file_digest(audio, "sha256").hexdigest(),
                       "annotations": self.release, "annotations_sha256": hashlib.file_digest(archive, "sha256").hexdigest()}
        report = {"schema_version": 1, "sources": sources, "language": "en",
                  "language_source": "AMI English meeting transcript", "channel": "Mix-Headset",
                  "rate_hz": self.rate, "attune": self.method, "speakers": self.participants, "records": records}
        report["overlaps"] = self.timeline.overlaps(2)
        add_speech_timing(report, self.units, self.laughs, self.pcm, self.rate, timing_model_dir,
                          scores=self.profile["scores"] if self.profile is not None else None)
        dbfs, hz, confidence = self.curves
        # Parallel arrays share a regular grid. A speaker label requires a full solo frame.
        labels = np.full(len(self.starts), None, dtype=object)
        for speaker, mask in self.solo.items():
            labels[mask] = speaker
        report["frames"] = {"first_start_ms": 0, "duration_ms": FRAME_MS, "hop_ms": HOP_MS,
                            "solo_speaker": labels.tolist(), "dbfs": dbfs.round(2).tolist(),
                            "f0_hz": [round(float(v), 2) if np.isfinite(v) else None for v in hz],
                            "voicing_confidence": confidence.round(3).tolist()}
        return report


def save_report(report, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    if "frames" in report:
        frames = json.dumps(report["frames"], allow_nan=False, separators=(",", ":")).encode()
        packed = gzip.compress(frames, mtime=0)
        fingerprint = hashlib.sha256(packed).hexdigest()[:16]
        track = path.with_name(f"{path.stem}.frames-{fingerprint}.json.gz")
        write_atomic(track, packed)
        report = {**report, "frames": {"file": track.name, "count": len(report["frames"]["dbfs"])}}
    data = json.dumps(report, ensure_ascii=False, allow_nan=False, indent=2)
    write_atomic(path, (data + "\n").encode())
