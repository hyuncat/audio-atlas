# David Search

David Search is a user-facing tool for filtering and searching spoken audio datasets by spoken content, speaking style, and recording quality.

<img src="docs/screenshots/search-overview.png" width="660" alt="David Search interprets “Low quality recording conditions” as an overall quality score of 2.26 out of 5 or less, then retrieves matching passages.">

For local setup and Cloudflare hosting, see the [development guide](docs/development.md).

## Two Search Modes

This tool features two modes:

### (1) Dataset Search

The *Dataset Search* page filters clips in audio datasets by metrics such as background noise, pitch, and speaking rate, which can filter for potential training data for generative audio models and allow developers to aurally evaluate their own filters.

<img src="docs/screenshots/dataset-search.png" width="840" alt="The overall quality filter returns 221 matching clips. AMI and LibriSpeech results include transcripts, waveforms, and playback controls.">

### (2) Meeting Notes

The *Meeting Notes* page extends this search to longer recordings (e.g., searching your meeting notes for a topic) and segments each recording by speaker and conversation, so individual clips can be played back as well.

<img src="docs/screenshots/meeting-notes.png" width="840" alt="Filtering an AMI meeting by the topic “product” finds 22 entries. The waveform highlights an excerpt about designing a new remote control.">

## Audio Filtering / Search Metrics

Search by discussion topic or by words in the transcript. Audio filters cover subjective acoustic quality, prosody, background noise, timing, speaker overlap, and laughter.

### Pre-processing Pipeline
David Search pre-processes included audio tracks for its searchable through the following pipeline. (Note: Model and database decisions were made to keep this demo project free, and parallelization was chosen with Python's GIL and my M1 Macbook Pro's limitations in mind.)

![AMI and LibriSpeech audio passes through quality scoring, acoustic analysis, topic description, and embedding. Parallel workers process audio, and one writer saves the results to SQLite.](docs/screenshots/preprocessing.png)

### Spoken Content

| Search by | Description |
| --- | --- |
| Discussion topic | Searches transcripts and topic descriptions. The [DeBERTa v3 xsmall](https://huggingface.co/cross-encoder/nli-deberta-v3-xsmall) model checks each description against the speaker’s words. |
| Transcript text | Words that appear in the transcript. |

### Subjective acoustic quality

[NISQA v2](https://github.com/gabrielmittag/NISQA) predicts mean opinion scores from 1 (poor) to 5 (excellent). Each audio window contributes to a passage’s score in proportion to the time it overlaps the passage.

| Metric | Description |
| --- | --- |
| Overall quality | Overall listening experience. Low and high scores are at least one standard deviation below or above the catalog mean. |
| Continuity | Higher scores mean fewer breaks or dropouts. |
| Natural tone | Higher scores mean speech sounds less muffled or tinny. |
| Volume comfort | How comfortable the listening level sounds. |

### Prosody

Pitch and volume use 50 ms frames sampled every 20 ms.

| Metric | Description |
| --- | --- |
| Median pitch | Median fundamental frequency of voiced frames (Hz). |
| Pitch range | Spread of voiced pitch (Hz). Spans the clip’s 10th to 90th percentiles. |
| Median volume | Median frame level (dBFS). Values closer to zero are louder. |
| Volume range | Spread of frame levels (dB). Spans the clip’s 10th to 90th percentiles. |
| Speaking rate | Transcript words per minute, including pauses between words. Uses the clip duration when speech endpoints are uncertain. |

### Background Noise

| Metric | Description |
| --- | --- |
| Subjective noise score ([NISQA](https://github.com/gabrielmittag/NISQA)) | Predicted noisiness on a 1–5 scale. Lower scores mean more audible background noise. |
| Estimated signal-to-noise ratio (SNR) | 10 × log₁₀(speech power ÷ background power), in dB. Speech power excludes estimated background noise. |

### Timing & Speakers

| Metric | Description |
| --- | --- |
| Duration | Time from playback start to end, including pauses (s). |
| Distinct speakers | Number of different speakers in the passage. |
| Voices at once | Minimum number of speakers whose words overlap throughout the clip. |
| Longest between-speaker pause | Longest gap of at least 250 ms when speakers change. |
| Spoken words | Transcript word count, excluding punctuation and sound tags. |
| Spoken duration | Total time with detected speech inside the clip (s). Pauses are excluded and simultaneous voices count once. |

### Laughter

| Metric | Description |
| --- | --- |
| Laughter duration | Time from the start to the end of an event (ms). An event with a single timestamp has unknown duration. |
| Peak laughter detection score | Peak laughter score in a run of at least four consecutive 40 ms frames that each score at least 0.10. The peak must reach 0.20. |

## Credits

### Datasets

David Search segments and indexes the audio and transcripts and re-encodes the audio for playback. Both datasets are distributed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

| Dataset | Contributors | Material used |
| --- | --- | --- |
| [AMI Meeting Corpus](https://groups.inf.ed.ac.uk/ami/corpus/) | Carletta et al. | Meeting audio, transcripts, speaker annotations, and summaries. [License notice](public/AMI-LICENCE.txt) |
| [LibriSpeech](https://www.openslr.org/12/) | Panayotov et al. | Audiobook excerpts and transcripts from the dev-clean subset. |

### External Models Used

| Model | Contributors | Use in David Search | License |
| --- | --- | --- | --- |
| [NISQA v2](https://github.com/gabrielmittag/NISQA) | [Mittag et al.](https://arxiv.org/abs/2104.09494) | Predicts speech quality | [CC BY-NC-SA 4.0 weights](https://creativecommons.org/licenses/by-nc-sa/4.0/) |
| [Attune](https://myattune.org/) | Sarah Hong | Measures pitch and volume | (Myself) |
| EfficientSED | Morocutti et al. · [ONNX export by Abhinavbilla](https://huggingface.co/Abhinavbilla/efficientsed-fmn10-tf256-onnx) | Detects speech and laughter | [MIT license](https://opensource.org/license/mit) |
| [Llama 3.1 8B](https://ollama.com/library/llama3.1:8b) | Meta | Generates topics and descriptions via [Ollama](https://ollama.com/) | [Llama 3.1 Community License](https://www.llama.com/llama3_1/license/) |
| [NLI DeBERTa v3 xsmall](https://huggingface.co/cross-encoder/nli-deberta-v3-xsmall) | Sentence Transformers | Checks generated descriptions against transcripts | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) |
| [Model2Vec potion-base-2M](https://huggingface.co/minishlab/potion-base-2M) | MinishLab | Encodes text into 64-dimensional embeddings | [MIT license](public/POTION-LICENCE.txt) |
| [Granite 4.0 H Micro](https://huggingface.co/ibm-granite/granite-4.0-h-micro) | IBM | Parses search queries | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) |
