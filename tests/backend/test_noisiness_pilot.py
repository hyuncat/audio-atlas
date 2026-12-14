"""Opt-in positive control using the real local pilot catalog and NISQA weights."""
import io
import os
import sqlite3
import unittest
from contextlib import closing
from pathlib import Path

import numpy as np
import soundfile as sf

from process_dataset import DatasetProcessor
from processing.audio.noisiness import NoisinessEstimator
from processing.audio.windows import Window
from processing.workers import WorkerPool


@unittest.skipUnless(os.environ.get("TEST_NOISINESS_PILOT") == "1", "requires a populated two-corpus pilot")
class NoisinessPilotTest(unittest.TestCase):
    def test_added_noise_crosses_the_shared_cutoff_in_each_corpus(self):
        paths = DatasetProcessor().paths
        estimator = NoisinessEstimator(paths["nisqa_model"])
        uri = paths["database"].as_uri() + "?mode=ro"
        with WorkerPool.processing_environment(), closing(sqlite3.connect(uri, uri=True)) as db:
            cutoff = db.execute("SELECT min_noise_score FROM filter_presets WHERE name='noisy'").fetchone()[0]
            for dataset in ("ami", "librispeech"):
                with self.subTest(dataset=dataset):
                    row = db.execute("""SELECT source_path,start_frame,end_frame,noise_score
                        FROM searchable_noisiness WHERE dataset=? AND version=?
                        ORDER BY raw_noisiness_mos DESC, segment_id LIMIT 1""",
                                     (dataset, estimator.version)).fetchone()
                    self.assertIsNotNone(row)
                    path, start, end, clean_score = row
                    self.assertLess(clean_score, cutoff)
                    signal, rate = sf.read(path, start=start, stop=end, dtype="float32", always_2d=True)
                    noisy = self.add_equal_power_noise(signal.mean(axis=1))
                    with io.BytesIO() as buffer:
                        sf.write(buffer, noisy, rate, format="WAV", subtype="FLOAT")
                        buffer.seek(0)
                        with sf.SoundFile(buffer) as audio:
                            scores, reason = estimator.score(audio, Window(0, len(noisy)))
                    self.assertIsNone(reason)
                    # On the model's native 1–5 scale lower values mean noisier speech.
                    self.assertLessEqual(scores.noisiness, 5 - 4 * cutoff)

    @staticmethod
    def add_equal_power_noise(signal):
        noise = np.random.default_rng(90210).normal(size=len(signal))
        noise *= np.linalg.norm(signal) / np.linalg.norm(noise)
        combined = signal + noise
        return combined / max(1.0, np.max(np.abs(combined)))
