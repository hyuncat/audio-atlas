"""Measurements on the original mono PCM mix."""
import json
import subprocess

import numpy as np
from scipy.signal import periodogram

from processing.audio import attune


def integrated_lufs(path):
    run = subprocess.run(
        ["ffmpeg", "-nostdin", "-hide_banner", "-nostats", "-i", str(path),
         "-af", "loudnorm=print_format=json", "-f", "null", "-"],
        capture_output=True, text=True,
    )
    if run.returncode:
        raise ValueError(f"Could not measure loudness of {path}: {run.stderr[-400:]}")
    # loudnorm prints input measurements before applying its output gain.
    report = run.stderr[run.stderr.rindex("{"):run.stderr.rindex("}") + 1]
    level = float(json.loads(report)["input_i"])
    return level if np.isfinite(level) else None


def spectral_edge(pcm, rate):
    """Upper frequency containing 95% of mean windowed AC power."""
    frames = attune.analysis_frames(pcm, rate)
    size = frames.shape[1]
    if not len(frames):
        return None
    spectrum = np.zeros(size // 2 + 1)
    for start in range(0, len(frames), 512):
        hz, power = periodogram(frames[start:start + 512].astype(float), fs=rate, window="hann")
        spectrum += power.sum(axis=0)
    total = spectrum.cumsum()
    return float(hz[total.searchsorted(0.95 * total[-1])]) if total[-1] > 0 else None


def zero_runs(pcm, rate, words):
    edges = np.flatnonzero(np.diff(pcm == 0, prepend=False, append=False)).reshape(-1, 2)
    candidates = []
    for first, last in edges[edges[:, 1] - edges[:, 0] >= rate * 0.020]:
        if first == 0 or last == len(pcm):
            continue
        start, end = int(first * 1000 // rate), int(np.ceil(last * 1000 / rate))
        if any(w.start <= start and end <= w.end for w in words):
            candidates.append({"start_ms": start, "end_ms": end})
    return candidates


def pcm_features(pcm, rate):
    rails = (pcm == -32768) | (pcm == 32767)
    return {"full_scale_fraction": float(rails.mean()), "spectral_edge_95_hz": spectral_edge(pcm, rate)}


def snr_proxy_db(active_power, quiet_power):
    """Estimate speech power by subtracting the median background frame power."""
    if min(len(active_power), len(quiet_power)) < 50:
        return None
    mixed, noise = np.median(active_power), np.median(quiet_power)
    if noise <= 0 or mixed <= noise:
        return None
    return round(float(10 * np.log10((mixed - noise) / noise)), 2)
