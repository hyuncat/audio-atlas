# David Search

An Astro search page for overlapping speech in AMI meeting ES2002a. The repository includes the complete browser-ready audio and its search index. Searches and playback run in the browser.

## Run

With Node 22.12+ (or a newer version supported by Astro), run `npm ci` and `npm run dev`. Use `npm run build` to generate the static site in `dist/`.

## Search

Search for “overlapping speech”, “overlap over 1 second”, or “three speakers at once”. Click a passage or timeline highlight to play from its start. Drag the timeline or focus it and use the arrow keys to scrub. The meeting continues playing beyond a match. The player fetches the 9.3 MB audio file on first playback and reuses it for subsequent seeks, including on hosts that do not support byte ranges.

## Rebuild the index and audio

The included index and AAC file were generated from the [official headset mix](https://groups.inf.ed.ac.uk/ami/AMICorpusMirror/amicorpus/ES2002a/audio/ES2002a.Mix-Headset.wav) and the [AMI manual annotations archive](https://groups.inf.ed.ac.uk/ami/AMICorpusAnnotations/ami_public_manual_1.6.2.zip). Download those files and run the following with Python 3 and FFmpeg installed.

```sh
python3 scripts/prepare_meeting.py ami_public_manual_1.6.2.zip ES2002a.Mix-Headset.wav
```

The index intersects nonempty word intervals on distinct speakers’ tracks. Each match is a continuous interval with at least the requested number of speakers active. Changing between two and three speakers can change match boundaries. Silence splits matches. Punctuation and nonlexical event tags are excluded. Word times come from forced alignment and can be imprecise. The bold words in a transcript row intersect the interval. The waveform comes from the original mono PCM samples.

Audio and transcriptions by the [AMI Meeting Corpus](https://groups.inf.ed.ac.uk/ami/corpus/) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The audio has been re-encoded, and the word timings and transcript have been processed into an overlap index. The supplied license notice is included in `public/AMI-LICENCE.txt`.
