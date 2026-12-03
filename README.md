# David Search

An Astro search page for overlapping speech in AMI meeting ES2002a. The repository includes the complete browser-ready audio and its search index. Searches and playback run in the browser.

## Run

With Node 22.12+ (or a newer version supported by Astro), run `npm ci` and `npm run dev`. Use `npm run build` to generate the static site in `dist/`.

## Search

Search for “overlapping speech”, “overlap over 1 second”, or “three speakers at once”. Each result has a seekable, lossless clip cut to its exact estimated overlap. Playing or scrubbing a clip moves the meeting playhead. Clip playback stops at the end of the excerpt; the main play button continues from that position in the full recording.

The waveform shows a 30-second window and follows playback and seeking. Scroll it horizontally to inspect another time without moving the playhead. Use the separate meeting-position slider to seek. The waveform and meeting-position bar both mark current search matches. A newly opened search starts paused at its first result.

Audio downloads on demand. The player reuses a local blob for each recording so seeks also work on static hosts without HTTP byte-range support.

## Rebuild the index and audio

The included index and AAC file were generated from the [official headset mix](https://groups.inf.ed.ac.uk/ami/AMICorpusMirror/amicorpus/ES2002a/audio/ES2002a.Mix-Headset.wav) and the [AMI manual annotations archive](https://groups.inf.ed.ac.uk/ami/AMICorpusAnnotations/ami_public_manual_1.6.2.zip). Download those files and run the following with Python 3 and FFmpeg installed.

```sh
python3 scripts/prepare_meeting.py ami_public_manual_1.6.2.zip ES2002a.Mix-Headset.wav
```

The index intersects nonempty word intervals on distinct speakers’ tracks. Each match is a continuous interval with at least the requested number of speakers active. Changing between two and three speakers can change match boundaries. Silence splits matches. Punctuation and nonlexical event tags are excluded. Word times come from forced alignment and can be imprecise. The bold words in a transcript row intersect the interval. The waveform uses 25 ms RMS bins from the original mono PCM samples. The passage WAV files are sample-exact slices from that PCM source.

Audio and transcriptions by the [AMI Meeting Corpus](https://groups.inf.ed.ac.uk/ami/corpus/) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The audio has been re-encoded, and the word timings and transcript have been processed into an overlap index. The supplied license notice is included in `public/AMI-LICENCE.txt`.
