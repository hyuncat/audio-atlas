"""Run recording-wide estimators once, then summarize selected sample intervals."""
from io import BytesIO
import json
from pathlib import Path

import numpy as np

from processing.audio import acoustic, attune
from processing.audio.acoustic import snr_proxy_db
from processing.meetings import speech_timing


class ClipAcoustics:
    # Search summaries still use the same RMS and pitch statistics.
    version = "attune-native-hmm-50ms-20ms-hz-v2"
    profile_version = f"attune-native-hmm-{attune.FRAME_MS}ms-{attune.HOP_MS}ms-v2"

    def __init__(self, timing_dir: Path):
        self.timing_dir = timing_dir

    def analyze(self, job):
        return self.pack(self.compute(job))

    def compute(self, job):
        recording = job.recording
        # Only this small analyzer and the recording descriptor cross process boundaries.
        with recording.open_audio() as audio:
            rate = audio.samplerate
            samples = audio.read(dtype="float32", always_2d=True).mean(axis=1)
            if len(samples) != recording.frames or not np.isfinite(samples).all():
                raise ValueError(f"Invalid PCM in {recording.source.path}")
            lufs = acoustic.integrated_lufs(recording.source.path)
            bits = {"PCM_16": 16, "PCM_24": 24, "PCM_32": 32, "PCM_S8": 8, "PCM_U8": 8}.get(audio.subtype)
        (dbfs, hz, confidence), method = attune.detect(samples, rate)
        frames = attune.analysis_frames(samples, rate)
        if len(frames) != len(hz):
            raise ValueError("Pitch and acoustic frame counts differ")
        power = np.empty(len(frames))
        for start in range(0, len(frames), 512):
            block = frames[start:start + 512]
            power[start:start + len(block)] = np.mean(block * block, axis=1)
        level_dbfs = 10 * np.log10(np.maximum(power, 1e-12))

        scores = speech_timing.classify_mono(samples, rate, self.timing_dir)
        ceiling = 1 - 2 ** (1 - bits) if bits else 1
        info = dict(attune=method, integrated_lufs=lufs, spectral_edge_95_hz=acoustic.spectral_edge(samples, rate),
                    full_scale_fraction=float(np.mean((samples <= -1) | (samples >= ceiling))))
        return dict(info=info, power=power, level_dbfs=level_dbfs, dbfs=dbfs,
                    hz=hz, confidence=confidence, scores=scores)

    @staticmethod
    def pack(profile):
        data = BytesIO()
        np.savez_compressed(data, **{**profile, "info": json.dumps(profile["info"], allow_nan=False)})
        return data.getvalue()

    @staticmethod
    def unpack(data):
        with np.load(BytesIO(data), allow_pickle=False) as archive:
            profile = dict(archive)
        profile["info"] = json.loads(str(profile["info"]))
        return profile

    @staticmethod
    def measure(profile, window, rate):
        frame, hop = attune.grid(rate)
        first = (window.start + hop - 1) // hop
        stop = (window.end - frame) // hop + 1
        if stop <= first:
            return (None,) * 6
        power = profile["power"][first:stop]
        hz = profile["hz"][first:stop]
        dbfs = profile["level_dbfs"][first:stop]
        level = round(float(np.median(dbfs)), 2)
        level_range = round(float(np.ptp(np.percentile(dbfs, [10, 90]))), 2)
        if not np.any(power > 1e-10):
            return level, level_range, None, None, None, None
        voiced = np.isfinite(hz)
        pitch = pitch_range = voiced_span_ms = None
        valid = hz[voiced]
        if len(valid) >= 5:
            p10, p50, p90 = np.percentile(valid, [10, 50, 90])
            first, last = np.flatnonzero(voiced)[[0, -1]]
            audible = np.flatnonzero(dbfs >= max(-80, np.percentile(dbfs, 95) - 35))
            # Reject uncertain transcript endpoints if substantial audible material
            # precedes or follows the voicing evidence. Pauses inside the span count.
            if len(audible) and first - audible[0] <= 15 and audible[-1] - last <= 15:
                span = (max(last, audible[-1]) - min(first, audible[0])) * hop + frame
                voiced_span_ms = round(span * 1000 / rate)
            pitch = round(float(p50), 2)
            pitch_range = round(float(p90 - p10), 2)
        # Only quiet, unvoiced frames are candidates for estimating the local noise floor.
        quiet = ~voiced & (dbfs <= np.percentile(dbfs, 20))
        snr = snr_proxy_db(power[voiced], power[quiet])
        return level, level_range, pitch, pitch_range, snr, voiced_span_ms
