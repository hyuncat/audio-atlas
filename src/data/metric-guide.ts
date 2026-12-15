import {predictions, type Metric} from '../lib/filter-plan';

export const metricGuide = {
  topic: ['Discussion topic', 'Searches transcripts and topic descriptions. The DeBERTa v3 xsmall model checks each description against the speaker’s words.'],
  qualityMos: [predictions.qualityMos.label, 'Overall listening experience. Low and high scores are at least one standard deviation below or above the catalog mean.'],
  discontinuityMos: [predictions.discontinuityMos.label, 'Higher scores mean fewer breaks or dropouts.'],
  colorationMos: [predictions.colorationMos.label, 'Higher scores mean less muffled or tinny speech.'],
  loudnessMos: [predictions.loudnessMos.label, 'How comfortable the listening level sounds.'],
  pitch: ['Median pitch', 'Median fundamental frequency of voiced frames (Hz).'],
  pitchRange: ['Pitch range', 'Spread of voiced pitch (Hz). Spans the clip’s 10th to 90th percentiles.'],
  level: ['Median volume', 'Median frame level (dBFS). Closer to zero is louder.'],
  levelRange: ['Volume range', 'Spread of frame levels (dB). Spans the clip’s 10th to 90th percentiles.'],
  rate: ['Speaking rate', 'Transcript words per minute, including pauses between words. Uses the clip duration when speech endpoints are uncertain.'],
  rawMos: ['Subjective noise score (NISQA)', 'Predicted noisiness on a 1–5 scale. Lower scores mean more audible background noise.'],
  snr: ['Estimated signal-to-noise ratio (SNR)', '10 × log₁₀ of speech power divided by background power (dB). Speech power excludes estimated background noise.'],
  duration: ['Duration', 'Playback end minus start, including pauses (s).'],
  speakers: ['Distinct speakers', 'Number of unique speakers in the passage.'],
  overlapSpeakers: ['Voices at once', 'Minimum number of speakers with overlapping words throughout the clip.'],
  gap: ['Longest between-speaker pause', 'Longest gap of at least 250 ms when speakers change.'],
} satisfies Record<Metric | 'topic' | 'overlapSpeakers', [string, string]>;
