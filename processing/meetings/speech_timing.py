"""Measure excerpt pace and locate laughter on the original recording clock."""
import hashlib
import json
import math
from functools import lru_cache
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import urlopen

import numpy as np

MODEL = "Abhinavbilla/efficientsed-fmn10-tf256-onnx"
REVISION = "9f91b4e82dfef2e9908a433e8c2cefb77d95c363"
WEIGHTS = "efficientsed_fmn10_tf256.onnx"
FRAME_MS = 40
SPEECH = ["Speech", "Male speech, man speaking", "Female speech, woman speaking",
          "Child speech, kid speaking", "Conversation", "Whispering", "Narration, monologue"]
LAUGHTER = ["Laughter", "Giggle", "Belly laugh", "Baby laughter", "Chuckle, chortle", "Snicker"]


def model_asset(directory, name, digest):
    path = directory / name
    if path.exists() and hashlib.sha256(path.read_bytes()).hexdigest() == digest:
        return path
    directory.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=directory) as temp:
        with urlopen(f"https://huggingface.co/{MODEL}/resolve/{REVISION}/{name}", timeout=120) as response:
            data = response.read()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError(f"Unexpected checksum for {name}")
        staged = Path(temp) / name
        staged.write_bytes(data)
        staged.replace(path)
    return path


@lru_cache(maxsize=1)
def _classifier(directory):
    import onnxruntime as ort

    labels = json.loads(model_asset(directory, "labels.json",
        "c52b619fa6181103e20f2751af1d5c63861a1433f8e303a5ff4b04bf2df30f85").read_text())
    weights = model_asset(directory, WEIGHTS, "109c26bab55dc45779250b0e2a02610d3c9cf6aad2e0a3791faad5eaa27b11f3")
    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    session = ort.InferenceSession(str(weights), options, providers=["CPUExecutionProvider"])
    columns = [[labels.index(label) for label in group] for group in (SPEECH, LAUGHTER)]
    return session, columns


def classify_mono(samples, rate, directory):
    """Convert only the speech classifier input to its required sample rate."""
    from scipy.signal import resample_poly

    if rate != 16000:
        divisor = math.gcd(rate, 16000)
        samples = resample_poly(samples, 16000 // divisor, rate // divisor)
    pcm = np.clip(np.rint(samples * 32768), -32768, 32767).astype(np.int16)
    return classify(pcm, 16000, directory)


def classify(pcm, rate, directory):
    if rate != 16000 or pcm.ndim != 1 or pcm.dtype != np.int16:
        raise ValueError("Expected mono 16 kHz, 16-bit PCM for speech timing")
    session, columns = _classifier(directory)
    # Keep the middle 8 s of each 10 s prediction, with context on both sides.
    scores = []
    for start in range(0, len(pcm), 8 * rate):
        origin = start - rate
        first, last = max(0, origin), min(len(pcm), origin + 10 * rate)
        audio = np.zeros((1, 10 * rate), dtype=np.float32)
        audio[0, first-origin:last-origin] = pcm[first:last].astype(np.float32) / 32768
        frames = session.run(["scores"], {"waveform": audio})[0][0, 25:225]
        scores.append(np.stack([frames[:, ids].max(axis=1) for ids in columns], axis=1))
    frame_count = (len(pcm) + 639) // 640
    return np.concatenate(scores)[:frame_count].T


def runs(mask):
    edges = np.flatnonzero(np.diff(mask.astype(np.int8), prepend=0, append=0))
    return edges.reshape(-1, 2)


def merge(spans):
    result = []
    for start, end in sorted(spans):
        if end <= start:
            continue
        if result and start <= result[-1][1]:
            result[-1] = (result[-1][0], max(result[-1][1], end))
        else:
            result.append((start, end))
    return result


def intersect(spans, start, end):
    return [(max(start, a), min(end, b)) for a, b in spans if a < end and start < b]


def evidence(speech_scores, laugh_scores, annotations, duration):
    speech_mask = speech_scores >= 0.15

    def intervals(mask):
        return [(int(a) * FRAME_MS, min(duration, int(b) * FRAME_MS)) for a, b in runs(mask)]

    detected = []
    for first, stop in runs(laugh_scores >= 0.10):
        peak = float(laugh_scores[first:stop].max())
        if stop - first >= 4 and peak >= 0.20:
            start, end = int(first) * FRAME_MS, min(duration, int(stop) * FRAME_MS)
            detected.append(dict(id=f"detected-{start}", start=start, end=end, speaker=None,
                                 source="detector", score=round(peak, 3)))
    events = list(annotations)
    for d in detected:
        # Keep separate human attributions when multiple participants laugh together.
        if not any((a["start"] < d["end"] and d["start"] < a["end"])
                   or d["start"] <= a["start"] == a["end"] < d["end"] for a in annotations):
            events.append(d)
    laughs = merge((e["start"], e["end"]) for e in annotations + detected)
    quiet = intervals(~speech_mask)
    laugh_only = [part for a, b in laughs for part in intersect(quiet, a, b)]
    return sorted(events, key=lambda e: (e["start"], e["end"], e["id"])), intervals(speech_mask), laugh_only


def excerpt_pace(unit, speech, laugh_only):
    active = intersect(speech, unit.start, unit.end)
    # Both transcript endpoints need acoustic support. Dividing all words by a
    # single surviving fragment can turn a missed word into an implausibly fast hit.
    if (sum(b - a for a, b in active) < 120 or active[0][0] >= unit.words[0].end
            or active[-1][1] <= unit.words[-1].start):
        return {"speaking_rate_wpm": None, "rate_span_ms": None, "rate_laughter_ms": None}
    start, end = active[0][0], active[-1][1]
    removed = sum(b - a for a, b in intersect(laugh_only, start, end))
    return {"speaking_rate_wpm": round(60000 * len(unit.words) / (end - start - removed), 2),
            "rate_span_ms": [start, end], "rate_laughter_ms": removed}


def add_speech_timing(report, units, annotations, pcm, rate, directory, *, scores=None):
    if scores is None:
        scores = classify_mono(pcm.astype(np.float32) / 32768, rate, directory)
    speech_scores, laugh_scores = scores
    events, speech, laugh_only = evidence(speech_scores, laugh_scores, annotations, units[0].end)
    report["laughter"] = {"model": MODEL, "revision": REVISION, "events": events}
    by_id = {u.id: u for u in units if u.scope == "excerpt"}
    for record in report["records"]:
        if record["scope"] == "excerpt":
            unit = by_id[record["id"]]
            temporal = record["temporal"]
            temporal["elapsed_rate_wpm"] = round(60000 * len(unit.words) / (unit.end - unit.start), 2)
            temporal.update(excerpt_pace(unit, speech, laugh_only))
