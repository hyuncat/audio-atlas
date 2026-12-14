import unittest

import numpy as np

from processing.meetings.annotations import Unit, Word
from processing.meetings.speech_timing import evidence, excerpt_pace


class SpeechTimingTest(unittest.TestCase):
    def test_padding_laughter_and_overlapping_speech(self):
        # Two words, 160 ms of ordinary pause, 240 ms of laughter alone, and
        # 80 ms where laughter overlaps the second word. Edge silence is padded.
        speech = np.zeros(30)
        speech[3:9] = speech[19:25] = 0.8
        laughter = np.zeros(30)
        laughter[13:21] = 0.4
        tags = [dict(id='b', start=520, end=790, speaker='B', source='AMI')]
        events, spoken, excluded = evidence(speech, laughter, tags, duration=1185)
        self.assertEqual(events, tags)
        words = [Word('a', 'A', 0, 360, 'hello'), Word('b', 'A', 760, 1185, 'there')]
        clip = Unit('clip', 'excerpt', None, 0, 1185, words)
        pace = excerpt_pace(clip, spoken, excluded)
        self.assertEqual(pace, dict(speaking_rate_wpm=187.5, rate_span_ms=[120, 1000], rate_laughter_ms=240))
        self.assertIsNone(excerpt_pace(clip, [], excluded)['speaking_rate_wpm'])
        self.assertIsNone(excerpt_pace(clip, [(760, 1000)], excluded)['speaking_rate_wpm'])

    def test_point_annotation_has_no_duration_and_final_frame_is_clipped(self):
        point = dict(id='a', start=80, end=80, speaker='A', source='AMI')
        scores = np.array([0, 0, 0, .01, .32, .38, .40, .16])
        events, _, excluded = evidence(np.zeros(8), scores, [point], duration=307)
        self.assertEqual(events[0], point)
        self.assertEqual((events[1]['start'], events[1]['end'], events[1]['speaker']), (160, 307, None))
        self.assertEqual(excluded, [(160, 307)])
