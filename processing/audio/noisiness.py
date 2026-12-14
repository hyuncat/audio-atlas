"""Offline NISQA v2 inference, with source-frame playback boundaries."""
import hashlib
import math
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock
from typing import NamedTuple
from urllib.request import urlopen

import numpy as np
import soundfile as sf
from scipy.signal import resample_poly

from processing.audio.windows import Window, NisqaWindowPlanner


class NisqaScores(NamedTuple):
    """TorchMetrics output order (discontinuity precedes coloration)."""
    quality: float
    noisiness: float
    discontinuity: float
    coloration: float
    loudness: float


class NoisinessEstimator:
    weights_revision = "fe84f0f252abec382b24367d5b22498a7ce34dbb"
    weights_sha256 = "7ec4cf937514dd3f8860b21e66fabd8ca87a168572675ef8d979c4c4ad2e805c"
    # Keep noise-only checkpoints active until the entire five-score selection succeeds.
    version = f"nisqa-v2/{weights_sha256}/torchmetrics-1.8.2/mono-48k-v1/{NisqaWindowPlanner.version}/all-scores-v1"
    rate = 48000

    def __init__(self, model_dir: Path):
        self.model_dir = model_dir
        self._first_prediction = Lock()
        self._ready = False

    def _load(self):
        self.model_dir.mkdir(parents=True, exist_ok=True)
        import torch
        from torchmetrics.functional.audio import nisqa

        weights = self.model_dir / "nisqa.tar"
        if not weights.is_file():
            url = f"https://raw.githubusercontent.com/gabrielmittag/NISQA/{self.weights_revision}/weights/nisqa.tar"
            with TemporaryDirectory(dir=self.model_dir) as directory:
                staged = Path(directory) / "nisqa.tar"
                with urlopen(url, timeout=90) as response:
                    staged.write_bytes(response.read())
                self._check_weights(staged)
                staged.replace(weights)
        self._check_weights(weights)
        # TorchMetrics caches the loaded network. Use the verified local artifact.
        nisqa.NISQA_DIR = str(self.model_dir)
        torch.set_num_threads(1)
        self.predict = nisqa.non_intrusive_speech_quality_assessment
        self.torch = torch

    def _check_weights(self, path):
        if hashlib.sha256(path.read_bytes()).hexdigest() != self.weights_sha256:
            raise ValueError(f"NISQA weights failed SHA-256 verification: {path}")

    def score(self, audio: sf.SoundFile, window: Window) -> tuple[NisqaScores | None, str | None]:
        duration = window.end - window.start
        if duration > NisqaWindowPlanner.maximum_seconds * audio.samplerate:
            raise ValueError("NISQA input exceeds 12 seconds")
        audio.seek(window.start)
        frames = audio.read(window.end - window.start, dtype="float32", always_2d=True)
        if len(frames) != window.end - window.start or not np.isfinite(frames).all():
            raise ValueError(f"Incomplete or non-finite PCM at frame {window.start}")
        mono = frames.mean(axis=1)
        if not mono.any():
            return None, "digital_silence"
        if audio.samplerate != self.rate:
            divisor = math.gcd(self.rate, audio.samplerate)
            mono = resample_poly(mono, self.rate // divisor, audio.samplerate // divisor)
        # The pinned model needs 15 centered mel frames at a 10 ms hop.
        minimum = 14 * (self.rate // 100)
        if len(mono) < minimum:
            mono = np.pad(mono, (0, minimum - len(mono)), mode="reflect")
        scores = self._prediction(mono)
        if not all(map(math.isfinite, scores)):
            raise ValueError("NISQA produced a non-finite prediction")
        return scores, None

    def _predict(self, mono) -> NisqaScores:
        values = self.predict(self.torch.from_numpy(mono), self.rate)
        if len(values) != len(NisqaScores._fields):
            raise ValueError("Expected five NISQA scores")
        return NisqaScores(*map(float, values))

    def _prediction(self, mono):
        # The first real prediction also populates TorchMetrics' cached model and
        # librosa's lazy imports. Other workers can then share the initialized model.
        if not self._ready:
            with self._first_prediction:
                if not self._ready:
                    self._load()
                    scores = self._predict(mono)
                    self._ready = True
                    return scores
        return self._predict(mono)
