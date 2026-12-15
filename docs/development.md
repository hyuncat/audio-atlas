# Development guide

## Deploy from Git on Cloudflare Free

Commit the application, lockfile, Worker configuration and the entire `library-assets/` directory. That directory contains the public AMI and LibriSpeech selection, both browser SQLite databases, meeting notes, audio and waveforms. Raw datasets, downloaded analysis models and private processing databases stay on the machine that generated the selection.

In Cloudflare **Workers & Pages**, import the Git repository as a **Worker**. Use the Workers Free plan and the included `workers.dev` address. Set these values in Workers Builds. [Git build settings](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/)

| Setting | Value |
| --- | --- |
| Worker name | `david-search` |
| Production branch | `main` |
| Root directory | Repository root |
| Build command | Leave empty. Wrangler runs `npm run build:cloudflare` from its configuration. |
| Deploy command | `npx wrangler deploy` |

Wrangler builds the Astro frontend, copies the public snapshot and deploys the static files and `POST /api/parse-query` together. The frontend calls the parser on its own origin. Cloudflare supplies the `AI` binding for Granite. Search and playback read static files directly.

Static asset requests are free and unlimited. Workers Free includes 100,000 Worker requests and 10,000 AI neurons per day. Once the AI allowance is exhausted, inference requests fail until the daily reset. Built-in filters, transcript search and playback remain available. The asset limits are 20,000 files per deployment and 25 MiB per file. [Static asset billing](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/) · [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) · [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)

To verify the deployment package from a fresh checkout, run these commands from the repository root with Node 22.19+.

```sh
npm ci
npm run deploy:static:dry-run
```

After publishing, use this live parser check from the repository root. Substitute the Worker URL shown by Cloudflare for `SITE_URL`. A successful response contains a JSON search plan.

```sh
SITE_URL='https://david-search.YOUR-SUBDOMAIN.workers.dev'
curl --fail-with-body -sS "$SITE_URL/api/parse-query" \
  -H 'Content-Type: application/json' \
  --data '{"query":"speaking with high pitch variation"}'
```

## Run against the local processing catalog

With Node 22.19+ and Python 3.11+ available as `python3`, start the local website from the repository root:

```sh
npm ci
npm run dev
```

Open [localhost:4321](http://localhost:4321/). The local site uses the catalog and audio paths in `DatasetProcessor.__init__` at the top of [process_dataset.py](../process_dataset.py). To preview a production build locally, run `npm run build` and then `npm run preview`. Both commands for serving the website use localhost.

## Refresh the published dataset

From the repository root, use the Python environment with `processing/catalog-requirements.txt` installed. Run the importer after changing the selection in `DatasetProcessor.__init__`. It reuses completed measurements. The pilot contains 59 min 12 s of AMI and selects up to 60 min of LibriSpeech. Both use the same NISQA v2 model for scoring.

```sh
source .venv/bin/activate
python process_dataset.py
npm run build:static
npm run preview:static
```

Open [the static preview](http://127.0.0.1:4321/). The build reads the active catalog, checks source hashes and writes the finished site to `work/site/`. A failed validation keeps the previous export available. If the export already exists, `npm run preview:static` serves it without rebuilding.

The default static preview handles built-in filters locally. For example, “Loud speaking and high quality recording conditions” selects clips with median volume at or above the loud cutoff and predicted overall quality at or above its high cutoff (the catalog mean plus one standard deviation). Other phrases use transcript and topic search. To use an LLM for those phrases, run `npm run dev` with local Ollama, or set `PUBLIC_QUERY_ENDPOINT` to your hosted parser’s full `/api/parse-query` URL before running `npm run build:static`. For a cross-origin static preview, set the parser Worker’s `FRONTEND_ORIGIN` to `http://127.0.0.1:4321` and open the preview at that address. The Git deployment configures the same-origin endpoint automatically.

After reviewing the local preview, sync the validated selection into the repository and refresh the shared search cutoffs. Commit the changes to `library-assets/` and `src/data/feature-reference.json` to publish the selection.

```sh
rsync -a --delete work/site/library-assets/ library-assets/
python3 -m processing.web.filter_reference
```

Audio requests start on Play. Short files use their original WAV or FLAC format. The exporter trims a partial final recording to its selected frames. AMI uses 10-second PCM WAV files and a manifest of absolute millisecond bounds. At 12:34, the player requests part 75 (12:30–12:40), starts four seconds in and buffers part 76 if playback continues beyond 12:40. Seeking cancels the previous queue. The waveform loads 30-second JSON tiles independently.

## Backend walkthrough

Edit `self.paths` at the top of [process_dataset.py](../process_dataset.py) to change the catalog, dataset, model and output locations. Paths default to locations relative to that script. The two processing options are `--mpd` (minutes per dataset, default 60) and `--workers` (default is the available CPU count). Set `self.min_per_dataset` to change the default duration.

The website and CLI use the same paths to locate recordings, including files moved since the last import. Meeting notes use the AMI folder or its parent to locate `annotations.zip` and the cache directory to store the search index.

The dataset command imports the pipeline, catalog and worker pool from [processing](../processing/__init__.py). Inside the package, import each class from its defining module, such as `from processing.workers import WorkerPool`. This keeps internal modules independent of the package's initialization order.

| Step | Code to open | Responsibility |
| --- | --- | --- |
| 1. Start processing | [DatasetProcessor](../process_dataset.py) | `run()` validates the two options, limits native math threads, then calls `process()`. |
| 2. Find recordings | [DatasetAdapter and its subclasses](../processing/datasets/sources.py) | Convert each corpus's naming and metadata into the same `SourceRecording` fields. |
| 3. Plan the import | [DatasetPipeline](../processing/pipeline.py) → [NisqaWindowPlanner](../processing/audio/windows.py) | For each dataset, `pipeline.plan()` applies the time budget, hashes selected files, splits them into sample intervals and finds missing measurements. |
| 4. Measure and save | [WorkerPool](../processing/workers.py) → [audio estimators](../processing/audio/) → [SQLiteCatalog](../processing/storage/catalog.py) | `pipeline.score()` measures missing windows across datasets and saves checkpoints. After reporting and topic indexing succeed, `catalog.activate()` publishes both selections and their embedding versions together. |
| 5. Build the website | [StaticLibrary](../processing/web/export.py) → [WebCatalog](../processing/web/catalog.py), [MeetingExporter](../processing/web/meetings.py), [MediaExporter](../processing/web/media.py) | Read one active database snapshot. Write public search rows, AMI notes, audio and waveform tiles. Validate the staged directory before replacing the previous site. |
| 6. Search and play | [LibrarySearch](../src/lib/library-search.ts), [StaticMeetingIndex](../src/lib/static-meetings.ts), [SegmentedPlayback](../src/lib/segmented-playback.ts) | Filter records in the browser and translate absolute times into audio requests. Both result cards and the full meeting use the same player. |

### Where to put changes

- **New corpus** — Register a reader in `DATASETS` in [sources.py](../processing/datasets/sources.py) and add its directory to `self.paths` under the same key. Add the dataset ID to the catalog with a new migration, then update the browser labels and attribution.
- **New measurement** — Put the calculation in `processing/audio/`. Give the estimator a version, add storage and checkpoint handling in `processing/storage/`, schedule missing values in `DatasetPipeline` and expose the result through `WebCatalog` and the browser filters.
- **AMI work** — `processing/meetings/` owns XML, speaker timelines, passages and note searches. The dataset command builds meeting reports. Use `python -m processing.search_index` only to refresh the example browser assets. [Feature guide](../processing/README.md)
- **Entrypoints and tests** — `scripts/*.py` start Python commands. `scripts/local/` serves the local catalog and byte ranges. `worker/parse-query.js` implements the optional hosted query parser. Python fixtures live in `tests/backend/`, browser and query tests in `tests/browser/`.
- **Local inputs** — Place audio and annotations in `resources/datasets/`. Downloaded analysis models live in `resources/models/`. Both directories are ignored by Git.
### Which local files should I keep?

The importer creates two local SQLite files under `results/`. Keep them together. The normal import no longer writes per-dataset JSON or JSONL reports. The optional `SQLiteCatalog.export_results()` helper can still create readable clip exports.

| Path | What it contains | If it is missing |
| --- | --- | --- |
| `results/audio_metadata.sqlite` | The shared database for all datasets. It records source paths, hashes, clip boundaries, measured values, completed work, the search cutoff and the last successful selection. Audio stays in `resources/datasets/`. | Restore a backup or run `python process_dataset.py`. Without a backup the selected audio needs measuring again. Local search and new static exports require this database. Existing static sites keep their own search data. |
| `results/embeddings.sqlite` | Deduplicated 64-dimensional float32 vectors for transcripts, topics and descriptions. Dataset and passage IDs link each entry to the catalog. | Restore the matching database or rerun the importer to rebuild the vectors. |
| `work/site/` | The complete static website after `npm run build:static`. | Rebuild when you need a deployable copy. |

SQLite manages the adjacent `-wal` and `-shm` files. Leave them with the database. Use SQLite's backup command for a live database. The dataset exports omit inactive measurements and checkpoint history, so they cannot restore the full database.

The website loads `library-assets/audio_metadata.sqlite` for browsing. Semantic search fetches `library-assets/embeddings.sqlite` on demand and reuses the decoded vectors. Both local and static builds project the active vector generations alongside the bundled example from `src/data/embeddings.sqlite`. Verified text comes from the catalog, with example data from `src/data/audio_metadata.sqlite`. The vector file contains vector data, lookup keys and encoder metadata. Unpublished generations and private inference checkpoints stay local.

The public `audio_metadata.sqlite` stores one nonempty transcript per track in `recordings`. Each row in `segments` points to a track and covers the interval from `start_ms` up to, but excluding, `end_ms`. The `clips` view uses the same column names and exposes `noisiness_mos` directly as `noise_score`. Median volume uses `volume_dbfs` and the volume difference uses `volume_range_db`. Both `pitch_hz` and `pitch_range_hz` use Hz. Ranges are the 90th percentile minus the 10th. Try `pitch range above 35 Hz and volume range at most 12 dB`.

For LibriSpeech, `recordings.source_id` is the original utterance ID and matches the single `passage_id` in both `topic_descriptions` and the embeddings database. Match on `dataset` too. AMI has multiple passages per meeting. Its aligned passages are available in the meeting notes.

### What remains in work?

| Path | Purpose |
| --- | --- |
| `work/cache/compiled-browser-tests/` | esbuild compiles the TypeScript in `tests/browser/` into JavaScript that Node can run. `npm test` rebuilds these files. |
| `work/cache/astro-pages/` | Astro writes HTML, JavaScript and styles here. The static exporter adds selected audio and search data when creating `work/site/`. |
| `work/cache/meeting-notes.sqlite` | The local server indexes the AMI annotations on the first notes request and reuses that index. |
| `work/cache/semantic-labels.json` | Legacy input. The importer copies existing labels into SQLite and leaves the original file untouched. New labels go directly to SQLite. |
| `work/scratch/` | Earlier manual checks and saved test outputs. Keep any experiments you still need. |
| `work/topic-env/` | An existing Python virtual environment for topic analysis. Its activation scripts reference this exact path. |

## Search both datasets

The homepage opens with **Low quality recording conditions**, which finds clips with predicted overall quality at or below the catalog mean minus one standard deviation. **Reset** shows all clips in the selected dataset. Each example starts a new search. **Noisy clips** uses the catalog's inclusive noise cutoff. Open **Filters** to see the measurements grouped as in the About page. **Any** leaves a metric unrestricted. Set either end of a numeric range by dragging a handle, using the arrow keys, or typing an exact value. The MOS sliders span 1–5 and snap near whole numbers while dragging. Slider colors mark the mean and population standard deviations across the published selection. Select **Apply filters** to update results. Dataset buttons show counts for the current search.

| Filter | Available evidence |
| --- | --- |
| NISQA quality | Find overall quality, continuity, natural tone and volume comfort under **Subjective acoustic quality**. Find the subjective noise score under **Background noise**. Each mean opinion score (MOS) uses a 1–5 scale. A higher score means better quality, less noise, fewer breaks, less coloration or a more suitable listening level. |
| Duration and noisiness | Both corpora use the stored time boundaries and the same NISQA noise scale. A clip without a noise score can appear when **Subjective noise score** is set to **Any**. |
| Median pitch, median volume, pitch and volume ranges, estimated SNR | ES2002a already has measurements for annotated excerpts. Running the incremental importer adds window measurements for both corpora. Pitch needs voiced frames and SNR needs both voiced and quiet frames. |
| Distinct speakers and speaking rate | ES2002a has aligned speaker turns and timed utterances. LibriSpeech identifies single-reader utterances. Dataset Search counts each complete LibriSpeech transcript once. AMI recording windows use the aligned word midpoints inside playback. |
| Conversation, whole meeting, overlap, between-speaker pauses, attributed laughter and individual speakers | The bundled ES2002a annotations support these searches from **All datasets** or **AMI**. Speaker A–D refer to that recording. |

Try `quality ≥ 4 and discontinuity above 3.5` or `coloration MOS below 3`. Use `noisiness at least 4` for cleaner audio on the NISQA 1–5 scale. Use median volume in dBFS to distinguish quiet from loud speech. The loudness MOS reflects how suitable the level sounds. Numeric filters compare the stored values before display rounding.

For example, choose **Overlap over 1s**, then set the **Subjective noise score** maximum to `3.6` and apply. Results show speaker transcripts and playable excerpts. **Open full meeting** opens the waveform at the excerpt’s position. For annotated passages, each NISQA prediction and the noise score are averaged over catalog windows, weighted by the time each window overlaps playback. A comparison requires that rating across the entire passage. The website ties the passage index to the source audio hash and active selection. LibriSpeech combines ratings from consecutive analysis windows into one duration-weighted score per complete utterance before filtering. Dataset counts reflect those playback units.

On page load the local server reads the active selection from `results/audio_metadata.sqlite` in a read-only transaction. It serves a small SQLite snapshot with clip boundaries, measurements, source text, media keys, and the preset cutoff. A browser worker combines it with the existing passage index, filters and paginates the results. Reload after running the importer to see new measurements.

The local server supplies `library-assets/audio_metadata.sqlite` and `library-assets/media/<key>` at runtime. The ordinary build in `dist/` uses that server for the catalog and range requests. The static export packages the selected media alongside the snapshot in `work/site/`.

Dataset results and timed meeting notes use the same clip card. In Dataset Search, **More information** lists the same standard measurements for both corpora and marks missing values as **Unavailable**. The upper-right topic field shows the verified Ollama label for the AMI passage or LibriSpeech source utterance. AMI falls back to the human topic annotation linked to the passage. A double dash means neither source supplies a topic for that result.

LibriSpeech's `*.trans.txt` files give one transcript per utterance. The website displays uppercase transcripts in sentence case and bolds literal search terms. For a partial recording, the **Transcript timing** field in **More information** identifies the scope of the text. The original capitalization is retained in SQLite.

## Meeting notes

**Meeting notes** opens with **Talking about a product**. Choose a recording date to narrow the results or **Reset** to browse meetings on the selected date. Search for `remote` to find matching summary sentences, decisions, action items, open questions and speaker excerpts across both cached meetings. **Open full meeting** carries the query into that recording. Selecting an individual excerpt takes you to its place in the full note. [Browse meeting notes on localhost](http://localhost:4321/meeting/)

Both meeting views use the same grouped filters as Dataset Search. **Meeting result type** selects speaker excerpts, conversations, whole meetings, simultaneous speech or laughter. Try `overlap over 1 second` to find intervals with at least two simultaneous voices. Pick a meeting to see every qualifying interval on its waveform. Scope, topic, recording date and noisiness carry through the result links. Speaker letters are interpreted within each recording. Pitch, level, variation, SNR and speaking rate use available measurements. An unattributed catalog window can supply a window-level acoustic match for recordings without measured speaker excerpts. The noisiness score requires full coverage of the result by scored windows.

Try `Favorite animal` to retrieve the ES2002a animal-drawing exercise. The notes index resolves AMI’s annotated topics, transcript turns and links between summary sentences and dialogue acts. The chapter narrows the search. Timed hits need evidence in their words, verified passage descriptions, or AMI summary links. A named answer such as “A beagle” can match alongside turns that explicitly mention a favourite animal. Matching summary sentences remain readable alongside the timed results.

AMI corpus annotators wrote the summaries, action items, decisions and open questions. The website imports them from `abstractive/<meeting>.abssumm.xml` inside the local annotation archive. These searches and summaries work with Ollama switched off.

On the meeting page, the search box applies to that recording. The full note and expandable chronological transcript remain available even when a search finds nothing. Each timed entry has a play button and a clip-relative slider. Switching clips preserves their individual positions. The waveform marks timed matches and loads 30-second sections of the original headset mix as you scroll or seek. Summary sentences have no playback offset.

The local server looks for `resources/datasets/ami/annotations.zip` first and also accepts `resources/datasets/annotations.zip`. The first notes request indexes records for active AMI recordings in `work/cache/meeting-notes.sqlite`. The `meetings` table stores the recording key, ISO recording date, nullable local start time, duration, speaker count and audio revision. The `notes` table stores the AMI annotation ID, section, text, and speaker and millisecond offsets when available. The `units` table stores timed search intervals and their topic membership. The `unit_details` table stores available verified passage labels, actions and speaking-rate evidence. The `summary_evidence` table links summaries to their transcript evidence. Dates and times come from `corpusResources/meetings.xml`. ES2002a and ES2002b both have the date 2004-12-13 and an empty start time. Meeting IDs distinguish recordings even when the date and time coincide.

Subsequent searches query the notes index. A changed annotation archive or active set of AMI recordings refreshes it in a transaction. The all-meetings endpoint returns up to three excerpts per matching meeting. Opening a recording fetches its full note and transcript. Notes browsing requires no audio import or model run.

## Annotated AMI passages

From **Dataset search**, try “overlapping speech”, “overlap over 1 second”, or “three speakers at once”. Each overlap result has a seekable, lossless clip cut to its estimated interval. **Open full meeting** takes you to the corresponding recording and time.

Choose **Laughter** or type “speaker B laughing” for attributed AMI annotations and possible laughter detected in the recording. A timestamp-only annotation plays one second of context on either side and is excluded from duration comparisons.

## Local SQLite pilot across two datasets

Both the catalog and the AMI report require [Attune](https://github.com/hyuncat/Attune) on the Python import path. Use revision `e090a33a92898fa09ae28c90a0a7b22976932bd4` for the current measurements. For a new virtual environment, install the catalog dependencies below, then register the absolute path of your Attune checkout once from the repository root.

```sh
.venv/bin/python -c 'import site, pathlib, sys; (pathlib.Path(site.getsitepackages()[0]) / "attune.pth").write_text(str(pathlib.Path(sys.argv[1]).resolve()) + "\n")' /path/to/Attune
```

Run the importer from the repository root.

```sh
source .venv/bin/activate
python process_dataset.py
```

The default run selects up to 60 minutes **per dataset** in stable source order. The AMI sample here has 59.21 minutes available. For a smaller run, use `python process_dataset.py --mpd 5 --workers 2`. Restoring the larger budget reuses previously measured intervals. LibriSpeech stops before the first utterance that would exceed the budget. An AMI selection may end inside a meeting. Use the website to search the active clips.

**Parallel processing.** Threads hash files and run NISQA on selected windows using one shared model. The parent commits each NISQA result as soon as it arrives. Each recording process computes acoustics, the recording summary and clip statistics from one in-memory profile. The parent commits all three together as each recording finishes. SQLite WAL mode allows concurrent readers. Transcript or annotation changes can reuse cached audio profiles. The final activation publishes the selected summary versions and verified topics together. Vector generations are committed before the catalog activates their identifiers. After all recording and acoustic reports finish, a separate topic stage processes one dataset at a time. The importer sends one uncached transcript at a time to local Ollama and saves each label before requesting the next, regardless of `--workers`. Lower `--workers` to reduce peak memory when analyzing long files. The minute budget controls selected clips. A partially selected AMI meeting still supplies the full context for recording measurements.

**Recording reports.** Read `active_recording_summaries` for the published recording metrics. Each row includes the full summary as SQL-queryable JSON, with a `topics` array joined from the published passage annotations. The acoustic pass writes `summary_checkpoints` immediately and topic generation follows separately. Detailed AMI reports live in `recording_summaries.meeting_report` as gzip-compressed JSON. `topic_annotations` associates verified labels and actions with recording revisions and passages. `semantic_labels` and `verification_results` checkpoint raw responses and verification decisions separately. Recording rows include pitch, volume, SNR, clipping, spectral edge, integrated LUFS, speech intervals, pauses and laughter. FFmpeg is required for LUFS. Speech classification uses its own 16 kHz copy. Where transcripts exist, the importer adds vocabulary, rate and topic vectors. Local Ollama with `llama3.1:8b` supplies additional descriptions. If unavailable, transcript vectors still work. Aligned AMI annotations enable speaker, overlap and passage reports. The browser asset build remains separate.

**Upgrading a noise-only catalog.** Run `python process_dataset.py` once from the repository root in the activated environment. The importer upgrades SQLite and re-scores selected windows because the previous version discarded four outputs. Each NISQA call now saves all five predictions together. The first full-recording pass replaces the old per-window estimates. Later imports reuse matching full-recording checkpoints. If interrupted, run the same command to resume. The last successful selection remains active until the new import succeeds. Refresh the local website or run `npm run build:static` to regenerate the static snapshot.

**Acoustic measurements.** Both datasets use Attune for pitch and voicing. Attune uses the original sample rate and a mono mix. It detects 50 ms frames spaced 20 ms apart, tracks pitch with its HMM and applies the final voicing decision across the whole file. RMS level and spectral edge use that same frame grid across NISQA boundaries. SQLite stores pitch, confidence, power and RMS level curves by audio revision, plus the recording-wide spectral edge. Search clips summarize complete cached frames inside their bounds. The balanced NISQA planner and updated recording profiles have new cache versions, so the next import rebuilds them once. The first catalog upgrade removes old librosa pYIN acoustic rows and keeps NISQA checkpoints. Variation is the 10th–90th percentile range. SNR compares voiced and quiet unvoiced frame power. Whole-transcript WPM includes pauses between verified speech endpoints and uses playback duration when those endpoints are uncertain. The bundled AMI passages retain their original speaker-aligned measurements.

**Fresh checkout.** Use Python 3.11 or 3.12 and install FFmpeg. Create the environment once with `python -m venv .venv`, activate it, and run `python -m pip install -r processing/catalog-requirements.txt`. Unpack the source data into the following folders or edit the roots in `DatasetProcessor.__init__`. The importer reads local corpus files. First-time inference downloads and verifies the small NISQA model, then reuses the local cache.

| Corpus | Default input |
| --- | --- |
| AMI | `resources/datasets/ami/` with the original `*.Mix-Headset.wav` files. The pilot uses ES2002a and ES2002b. [AMI recordings](https://groups.inf.ed.ac.uk/ami/download/) |
| LibriSpeech | `resources/datasets/librispeech/dev-clean/` with the original chapter directories, FLAC utterances, and `*.trans.txt` files. [OpenSLR dev-clean](https://www.openslr.org/12/) |


**Shared noisiness filter.** Every corpus uses the same local NISQA v2 model and mono 48 kHz preprocessing. NISQA scores each selected span up to 12 seconds once, including spans under 6 seconds. Longer spans split into equal 6–12 second clips targeting 10 seconds, with at most one sample difference. A 13-second selection yields two 6.5-second predictions. Only inputs below 140 ms receive reflection padding to form one model segment. Playback bounds stay unchanged. Digital silence receives an unavailable reason. The subjective noise score uses the original NISQA noisiness prediction. Higher scores mean less audible noise. The pilot’s **Noisy clips** preset selects scores at or below **3 out of 5**. [Model and weights license](https://github.com/gabrielmittag/NISQA#license)

```sh
python -m unittest discover -s tests/backend -p 'test_dataset_catalog.py' -v
```

For an inference check on the populated pilot, run `TEST_NOISINESS_PILOT=1 python -m unittest discover -s tests/backend -p 'test_noisiness_pilot.py' -v`. It takes the cleanest scored window from each corpus, mixes in reproducible equal-power noise in memory, and checks that the same model moves both across the shared cutoff.

**Storage and recovery.** `results/audio_metadata.sqlite` holds source identities, audio hashes and format, file metadata, window boundaries, model versions, predictions, and the shared preset. Each completed window commits independently. A retry checks the source SHA-256 and reuses scores for the same recording revision, frame bounds, and estimator version. Transcript edits refresh metadata without scoring audio again. After both imports succeed, one transaction makes their selections searchable together. An interrupted or incomplete import preserves finished checkpoints and the last successful selection.

`searchable_noisiness` is the read interface. For example:

```sql
SELECT dataset, native_key, start_ms, end_ms, ROUND(noise_score, 3) AS noisiness
FROM searchable_noisiness
WHERE noise_score <= (SELECT max_noisiness_mos FROM filter_presets WHERE name = 'noisy')
ORDER BY noise_score ASC, segment_id
LIMIT 20;
```

Local search uses the cached scores and costs nothing to host on your own machine. The processing catalog stores filesystem paths. The website's snapshot contains opaque media keys instead. The player presents excerpts using catalog timestamps. The NISQA model weights have a separate noncommercial license. [Mittag, Naderi, Chehadi and Möller (2021)](https://arxiv.org/abs/2104.09494) · [Model license](https://github.com/gabrielmittag/NISQA#license)

## Python audio features

The offline extractor indexes meetings, topic conversations and speaker excerpts. The processing guide covers the reproducible command, available measurements and the checklist for natural-language search. [Python feature guide](../processing/README.md)

## Rebuild the optional ES2002a demo audio

The included index and AAC file were generated from the [official headset mix](https://groups.inf.ed.ac.uk/ami/AMICorpusMirror/amicorpus/ES2002a/audio/ES2002a.Mix-Headset.wav) and the [AMI manual annotations archive](https://groups.inf.ed.ac.uk/ami/AMICorpusAnnotations/ami_public_manual_1.6.2.zip). Download those files and run the following with Python 3 and FFmpeg installed.

```sh
python3 scripts/prepare_meeting.py ami_public_manual_1.6.2.zip ES2002a.Mix-Headset.wav
```

The index intersects nonempty word intervals on distinct speakers’ tracks. Each match is a continuous interval with at least the requested number of speakers active. Changing between two and three speakers can change match boundaries. Silence splits matches. Punctuation and nonlexical event tags are excluded. Word times come from forced alignment and can be imprecise. The bold words in a transcript row intersect the interval. The waveform uses 25 ms RMS bins from the original mono PCM samples. The passage WAV files are sample-exact slices from that PCM source.

Audio and transcriptions by the [AMI Meeting Corpus](https://groups.inf.ed.ac.uk/ami/corpus/) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The audio has been re-encoded, and the word timings and transcript have been processed into an overlap index. The supplied license notice is included in `public/AMI-LICENCE.txt`.

## AMI meeting query filters

Type “one speaker, low volume” or open **Filters** and add numeric comparisons. Both use the same search plan. Counts refer to distinct aligned speakers in the playback interval. **Simultaneous speech** searches the existing minimum-overlap tiers. For a conversation or meeting, speaker-specific measurements must match the same excerpt. Missing measurements are excluded from numeric matches.

The search box and both filter panels share cutoffs calculated from the published AMI and LibriSpeech selection. Each measured catalog clip contributes once to the acoustic baseline. Slider endpoints also include searchable AMI turns and clauses. Duration and speaker count use the selected result type, and pause statistics use the relevant conversations or meetings. Speaking rate uses aligned AMI speaker excerpts and measured LibriSpeech utterances. The low and high cutoffs are the mean minus and plus one standard deviation, rounded to two decimal places. Run `python3 -m processing.web.filter_reference` to refresh them from the published measurements.

For AMI speaker excerpts, speaking rate uses the transcript word count and the time from the first to the last detected speech in the excerpt, minus laughter-only intervals. Ordinary pauses between words count toward WPM. When the detector cannot time both endpoints, WPM uses elapsed playback time. Spoken duration separately totals detected speech inside playback, excluding pauses.

Complete built-in filter expressions run in the browser. In local development and builds configured for a query service, other typed queries go to the configured parser with the available criteria. It identifies what the audio must sound like and extracts any independent transcript subject. Manual filters and suggested searches run in the browser. When the model is unavailable, the browser can still apply complete built-in filter expressions. During local development the model runs through the local Ollama server with `npm run dev`. The default model is `llama3.1:8b`. Set `PUBLIC_OLLAMA_MODEL` to another installed instruct model before starting Astro. The model receives the question and the filter specification. Results and playback times come from the feature index. Run the search regression suite with `npm test`. To include live parsing checks, set `TEST_OLLAMA_URL` to the local Ollama chat endpoint when running the tests.

Topic search covers 391 speaker-attributed passages in the example. Each stores word-aligned start and end times in the original recording. Preprocessing splits each speaker's track at sentence, clause, gap and discussion boundaries. A sentence can span multiple transcriber turns, including during another person's speech. The 237 original turns still supply the reference distribution for numeric filters. There are 110 simultaneous-speech intervals with at least two aligned voices, nine with at least three and one with four.

Search for “coffee maker” to hear speaker D mention a coffee machine, or “price limit” for speaker B's upper bound on cost. The bold transcript contains the matching speaker's sentence or clause. Playback retains the meeting mix. “Only one voice” adds an explicit exclusivity filter.

Run `python -m processing.search_index` after feature extraction with `llama3.1:8b` in local Ollama. The indexer generates a topic and action description for each distinct transcript. An offline verifier checks its support in the quoted words. The browser embeds any free-text topic at search time and compares it to stored transcript and accepted description vectors. The static build includes the index and query encoder. [Model2Vec](https://huggingface.co/minishlab/potion-base-2M) · [Passage verifier](https://huggingface.co/cross-encoder/nli-deberta-v3-xsmall)

The Cloudflare deployment uses `worker/parse-query.js` and the Workers AI binding in `wrangler.jsonc` for hosted parsing. For a separately hosted frontend, set `PUBLIC_QUERY_ENDPOINT` to the full parser URL when running `npm run build:static` and set the Worker variable `FRONTEND_ORIGIN` to that frontend's origin.
