import type {Voice} from './search';

type TimedWord = [number, number, string];
export type WordTracks = Record<string, TimedWord[]>;

export function alignedTranscript(tracks: WordTracks, start: number, end: number) {
  const voices: Voice[] = [];
  let wordCount = 0;
  for (const [speaker, words] of Object.entries(tracks).sort(([a], [b]) => a.localeCompare(b))) {
    const during = words.filter(([a, b]) => b > start && a < end);
    for (const [a, b] of during) {
      const middle = (a + b) / 2;
      if (start <= middle && middle < end) wordCount++;
    }
    if (during.length) voices.push({speaker, during:during.map(w => w[2]).join(' '), before:'', after:''});
  }
  return {voices, wordCount};
}
