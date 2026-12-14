# ES2002a audio features

The example has 21 min 12.64 s of original mono headset-mix PCM at 16 kHz. AMI supplies four speaker tracks of aligned words, transcript segments, participant metadata and seven labeled topic spans. Here, a **conversation** means one of those topic spans. A **speaker excerpt** runs from the first word to the last word in a transcript segment, split where the topic changes. All playback intervals use half-open millisecond bounds on the full recording. [AMI annotations](https://groups.inf.ed.ac.uk/ami/corpus/annotation.shtml) · [AMI word timing](https://groups.inf.ed.ac.uk/ami/corpus/transcription.shtml)

## Run

From the repository root, use Python 3.11+ and FFmpeg. Place the original WAV in `resources/datasets/ami/` and `annotations.zip` in that folder or its parent. Install `processing/catalog-requirements.txt` and follow the [shared Attune setup](../README.md#local-sqlite-pilot-across-two-datasets). The report always includes Attune pitch and level.

```sh
python process_dataset.py
```

The importer analyzes all selected recordings. It stores speaker summaries, searchable passages and recording profiles in `results/audio_metadata.sqlite`. The corresponding vectors live in `results/embeddings.sqlite`. Run `python -m processing.search_index` to export playback bounds, generate short passage descriptions with local Ollama and embed them for the browser. The 237 original turns form the acoustic reference population. Topic search uses 391 sentence- and clause-level passages on the individual speaker tracks. Each has its own acoustic measurements. The indexer caches Ollama descriptions in the catalog’s `semantic_labels` table and downloads the pinned entailment model to `resources/models/passage-nli/` on first use. Generated descriptions that fail its evidence check are omitted. Every passage retains its transcript embedding.

## Feature checklist

| Category | Available in the Python output | Next check or limitation |
| --- | --- | --- |
| Acoustic quality | Fraction of original PCM samples at either digital rail, integrated loudness in LUFS for the meeting, and the 95% spectral energy edge in Hz per interval. | A zero rail count can miss upstream distortion. The spectral edge describes this signal's energy distribution. Speech content can move it well below the recorder's 8 kHz Nyquist limit. [FFmpeg loudness](https://ffmpeg.org/ffmpeg-filters.html#loudnorm) · [SciPy periodogram](https://docs.scipy.org/doc/scipy/reference/generated/scipy.signal.periodogram.html) |
| Noise, dropouts and reverb | Estimated SNR in dB compares median single-speaker and nearby background frame powers after subtracting background power. Dropout candidates are bounded digital-zero runs of at least 20 ms inside a timed word. | Listen for unannotated sounds in background windows and verify candidate dropouts. Trial SRMR as a relative reverb score on longer speech clips and validate its ordering with listeners. [SRMRpy](https://github.com/jfsantos/SRMRpy) |
| Prosody | Attune supplies frame F0, dBFS and a voicing score. Excerpts and speakers have median F0, P10–P90 pitch range, pitch IQR in Hz, median dBFS and P10–P90 level spread in dB. **Energy variation** and **volume variation** both map to `volume_variation_db`. | Only complete, aligned single-speaker frames enter speaker summaries. Review octave errors, quiet voices and short clips. Treat the detector's voicing confidence as an algorithm score. |
| Temporal | Excerpt WPM excluding edge silence and laughter-only time, raw elapsed WPM, articulation rate over aligned words, gaps from 250 ms, speaker changes and speech-to-silence ratio. | Timing is estimated from the headset mix. Another voice can mask a speaker's boundary. Meeting and conversation rates count all words per wall-clock minute. |
| Linguistic | English from the meeting transcript, manual topic labels, case-folded vocabulary counts and speaker-attributed lexical transcripts. Group child excerpts for conversation or meeting text. | The browser embeds a free-text subject at query time and compares it with precomputed transcript, topic-label and action-description vectors. Review paraphrase relevance on more meetings. The participant's native language is a separate field from the language of a recording. |
| Perceptual | Naturalness, perceived noisiness, intelligibility and perceived overall quality require listener judgments or a validated predictor. | The catalog importer stores all five NISQA ratings per window. Check their agreement with listeners across corpora. For intelligibility, compare listener transcriptions with AMI, or evaluate ASR word error as a recognizer-dependent proxy. Calibrate naturalness on spontaneous speech before using a model trained on synthesized speech. [NISQA models](https://github.com/gabrielmittag/NISQA) |

The pitch pass uses 50 ms windows at a 20 ms hop, a 60–500 Hz search range and Attune’s whole-recording HMM and final voicing decision at the source sample rate. Ten eligible frames are required for a level summary, and ten voiced frames for a pitch summary. The frame index gives the start of each window. SNR requires at least 50 active and 50 background frames. Background frames are within two seconds of aligned speech, with a 100 ms guard around words. A missing value is JSON `null`. These cutoffs are pilot settings.

### Laughter and speaking rate

The extractor downloads a pinned 22 MB EfficientSED model to `resources/models/efficientsed/` on first use. It classifies the original mix locally in 40 ms frames. The browser uses the exported timestamps. [EfficientSED model and ONNX export](https://huggingface.co/Abhinavbilla/efficientsed-fmn10-tf256-onnx)

Laughter candidates require four consecutive frames scoring at least 0.10 for a laughter class, with a peak of at least 0.20. The search index retains valid AMI laughter annotations and adds acoustic candidates without an overlapping annotation. AMI supplies the speaker IDs. A point annotation has an unknown duration. Reversed bounds are discarded.

For excerpt WPM, the first and last aligned words must each intersect a speech detection, with at least 120 ms of detected speech in the excerpt. The speech threshold is 0.15 across the speech classes. Within those edges, the extractor subtracts the union of timed laughter only where the speech score is below threshold. The elapsed span, internal pauses and lexical word count otherwise contribute normally. Each excerpt stores the speech bounds in `rate_span_ms`, the internal deduction in `rate_laughter_ms`, and its original rate in `elapsed_rate_wpm`. An older acoustic report can be exported with `python -m processing.search_index`, which updates its timing in memory using the source files.

## Speaker scope for the parser

| Request | Return scope | Evidence and playback |
| --- | --- | --- |
| “Play the meeting that B attended” | Meeting | Match B in the meeting roster. Play the entire recording, including its lead-in and tail. |
| “Play the budget conversation B took part in” | Conversation | Match B among the topic's speakers and “project budget” in its label. Play the entire topic with every participant. |
| “Play just B speaking about the budget” | Excerpt | Filter to B's excerpts under the budget topic. Play each excerpt's own bounds. The source mix can include concurrent voices. |

For an underspecified request such as “find B”, offer the three scopes. For “find speakers”, rank speaker profiles and attach playable excerpt IDs. Use declared aliases or corpus participant IDs to resolve names. The excerpt's `speaker_ids` lists its transcript author, and the frame track identifies which windows had exclusive speech coverage.

One regression case uses B discussing the selling price. The meeting spans 0–1,272,640 ms, the budget discussion spans 455,510–531,810 ms, and B's selling-price excerpt spans 472,410–495,000 ms. The budget discussion contains three speaker-change gaps of at least one second.

## Which example queries to target

| Query | Earliest useful version |
| --- | --- |
| Clean recordings of women speaking rapidly with expressive intonation | Combine corpus participant metadata, excerpt WPM, pitch spread, SNR proxy and clipping after calibration. AMI provides a recorded sex field. Expose the field used for the filter and leave unknown demographic attributes unknown. [AMI participant metadata](https://groups.inf.ed.ac.uk/ami/corpus/participantids.shtml) |
| Frequent interruptions with minimal microphone bleed | Start with overlap frequency and duration as observable turn-taking features. Intentional interruption needs labeled examples. Bleed needs synchronized individual microphone tracks and single-speaker reference intervals. |
| Low background noise with significant reverb | Start with the SNR proxy. Enable the combined query once the reverb estimator passes listening checks. |
| Speakers who frequently vary their pitch | Rank by the share of qualifying excerpts with high within-excerpt pitch variation in Hz and show supporting time ranges. |
| Healthcare conversations with long between-turn pauses | Combine a topic or transcript match with a speaker-change gap in the same conversation. “Project budget” gives a positive test here. Healthcare can legitimately yield zero hits. |
| Thirty minutes of diverse, high-quality speech | This recording has under 22 minutes before filtering. After adding recordings, filter for quality, select nonoverlapping intervals across speakers and topics, and report the distinct duration achieved. |
| Near-duplicate recordings with different noise levels | Add a second recording or a controlled noisy copy first. Retrieve candidates by audio fingerprint, verify time alignment, then compare SNR over matching content. |
