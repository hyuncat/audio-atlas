"""Attune's completed-audio pitch path, in original sample coordinates."""
from functools import lru_cache
import inspect
from pathlib import Path
import subprocess

import numpy as np

FRAME_MS = 50
HOP_MS = 20


def grid(rate):
    return round(rate * FRAME_MS / 1000), round(rate * HOP_MS / 1000)


def analysis_frames(samples, rate):
    """Complete frames on the same native sample grid as the pitch detector."""
    size, hop = grid(rate)
    if len(samples) < size:
        return np.empty((0, size), dtype=samples.dtype)
    return np.lib.stride_tricks.sliding_window_view(samples, size)[::hop]


@lru_cache
def revision(config):
    directory = Path(inspect.getfile(config)).parent
    try:
        result = subprocess.run(["git", "-C", str(directory), "rev-parse", "HEAD"],
                                capture_output=True, text=True)
        return result.stdout.strip() or None
    except OSError:
        return None


def detect(samples, rate):
    try:
        from algorithms.Config import Config
        from algorithms.PitchDetector import PitchDetector
        from algorithms.PitchSmoother import PitchSmoother, VoicingSmoother
    except ImportError as exc:
        raise ImportError(f"Attune is required for pitch detection. See README.md for setup. {exc}") from exc

    size, hop = grid(rate)
    cfg = Config(sr=rate, w1=size, h1=hop, fmin=60.0, fmax=500.0)
    metadata = {"method": "Attune PitchDetector + PitchSmoother + VoicingSmoother",
                "revision": revision(Config), "sample_rate_hz": rate, "frame_samples": size,
                "hop_samples": hop, "fmin_hz": cfg.fmin, "fmax_hz": cfg.fmax,
                "unvoiced_threshold": cfg.posthoc_unv_thresh, "relative_volume_gate": cfg.posthoc_min_volume,
                "dbfs_floor": -120, "frame_ms": FRAME_MS, "hop_ms": HOP_MS}
    if len(samples) < size:
        return (np.empty(0), np.empty(0), np.empty(0)), metadata

    # Keep complete, left-aligned frames for the clip and annotation masks.
    observations = PitchDetector(config=cfg, center=False).detect_pitches(samples)
    expected = max(0, 1 + (len(samples) - size) // hop)
    if len(observations) != expected:
        raise ValueError(f"Expected {expected} Attune pitch frames, got {len(observations)}")
    # Final voicing replaces probabilities with binary decisions. Retain the original confidence.
    confidence = np.array([1.0 - p.unvoiced_prob for p in observations])
    tracked = PitchSmoother(config=cfg).smooth(observations)
    del observations
    frames = VoicingSmoother(config=cfg).smooth(tracked)
    hz = np.array([cfg.midi_to_freq(p.value) if p.value != -1 else np.nan for p in frames])
    dbfs = 20 * np.log10(np.maximum([p.volume for p in frames], 1e-6))
    return (dbfs, hz, confidence), metadata
