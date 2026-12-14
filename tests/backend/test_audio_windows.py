"""Synthetic audio only. Model calls are replaced with test doubles."""
import unittest
from unittest.mock import Mock, patch

import numpy as np

from processing.audio import acoustic, attune
from processing.audio.noisiness import NisqaScores, NoisinessEstimator
from processing.audio.windows import NisqaWindowPlanner, Window


class AudioWindowTest(unittest.TestCase):
    def test_equal_clips_cover_every_selected_sample(self):
        rate = 44100
        for seconds, count in [(1, 1), (6, 1), (12, 1), (13, 2), (21, 2), (30, 3)]:
            windows = list(NisqaWindowPlanner.windows(seconds * rate, rate))
            self.assertEqual(len(windows), count)
            self.assertEqual(windows[0], Window(0, seconds * rate // count))
        for frames in [6 * rate, 12 * rate + 1, 24 * rate + 1, 37 * rate + 2, 3599 * rate + 7]:
            windows = list(NisqaWindowPlanner.windows(frames, rate))
            self.assertEqual((windows[0].start, windows[-1].end), (0, frames))
            self.assertTrue(all(a.end == b.start for a, b in zip(windows, windows[1:])))
            sizes = [w.end - w.start for w in windows]
            self.assertLessEqual(max(sizes) - min(sizes), 1)
            self.assertGreaterEqual(min(sizes), 6 * rate)
            self.assertLessEqual(max(sizes), 12 * rate)

    def test_short_selections_reach_nisqa_once(self):
        estimator = NoisinessEstimator(None)
        scores = NisqaScores(4, 3, 2, 1, 4)
        for samples in [1, 6719, 6720, 24000, 5 * 48000]:
            audio = Mock(samplerate=48000)
            audio.read.return_value = np.full((samples, 1), .25, dtype=np.float32)
            window, = NisqaWindowPlanner.windows(samples, audio.samplerate)
            with patch.object(estimator, "_prediction", return_value=scores) as predict:
                self.assertEqual(estimator.score(audio, window), (scores, None))
                predict.assert_called_once()
                self.assertEqual(len(predict.call_args.args[0]), max(6720, samples))
                self.assertEqual(window, Window(0, samples))

    def test_spectral_edge_follows_attune_grid(self):
        samples = np.arange(8000, dtype=float)
        with patch.object(attune, "FRAME_MS", 40), patch.object(attune, "HOP_MS", 10), \
                patch.object(acoustic, "periodogram", wraps=acoustic.periodogram) as spectrum:
            acoustic.spectral_edge(samples, 8000)
            frames = spectrum.call_args.args[0]
            self.assertEqual(frames.shape, (97, 320))
            np.testing.assert_array_equal(frames[1], samples[80:400])
            self.assertIsNone(acoustic.spectral_edge(samples[:319], 8000))
