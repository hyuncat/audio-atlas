import {NoiseQuery} from './noise-query';
import {datasets, LibrarySearch, pageSize, type Coverage, type Dataset, type LibraryQuery, type LibraryClip, type SearchResult} from './library-search';
import {ClipCards} from './clip-card';
import {ClipWaveforms} from './clip-waveform';
import {CatalogText} from './catalog-text';
import {recordings, recordingKey} from '../data/catalog';
import {filterPanel} from './filter-panel';
import {fresh, validatePlan, type Plan} from './filter-plan';
import {mediaUrl, staticLibrary} from './library-assets';
import {parseLocal, parseQuery, ModelUnavailable} from './query-parser';
import {QueryProgress} from './query-progress';
import {defaultQuery, initialQuery} from './search';

function emptyQuery(dataset: LibraryQuery['dataset'] = 'all'): LibraryQuery {
  return {text:'', dataset, direction:'min', threshold:null, page:0};
}

class LibraryPage {
  private readonly base = new URL(document.querySelector<HTMLElement>('.library')!.dataset.base!, location.origin);
  private readonly worker = new Worker(new URL('./library.worker.ts', import.meta.url), {type:'module'});
  private readonly cards = new ClipCards();
  private waveforms?: ClipWaveforms;
  private readonly input = document.querySelector<HTMLInputElement>('#query')!;
  private readonly list = document.querySelector<HTMLOListElement>('#library-results')!;
  private readonly filters = [...document.querySelectorAll<HTMLButtonElement>('button[data-dataset]')];
  private readonly count = document.getElementById('count')!;
  private readonly notice = document.getElementById('notice')!;
  private readonly pages = document.getElementById('pages')!;
  private readonly previous = document.querySelector<HTMLButtonElement>('#previous')!;
  private readonly next = document.querySelector<HTMLButtonElement>('#next')!;
  private readonly progress = new QueryProgress();
  private readonly cancel = document.getElementById('cancel-query')!;
  private readonly panel: ReturnType<typeof filterPanel>;
  private sequence = 0;
  private pending?: AbortController;
  private coverage?: Coverage;
  private opening = false;
  private afterOpen?: () => void;
  private cutoff = 3;
  private phrase = '';
  private query = emptyQuery();

  constructor() {
    this.panel = filterPanel((plan, noise) => {
      const active = plan.scope !== 'excerpt' || plan.speaker || plan.topic || plan.rules.length;
      this.input.value = this.phrase = this.query.text;
      this.apply({plan:active ? plan : undefined, ...noise, page:0});
    }, () => this.stop('Apply filters to update the results.'), () => {
      this.input.value = this.phrase = '';
      this.apply({plan:undefined, text:'', threshold:null, page:0});
    });
    this.worker.onmessage = ({data}) => {
      if (data.id !== this.sequence) return;
      if (data.error) return this.error(data.error);
      if (data.step) return this.progress.step(data.step);
      if (data.coverage) {
        this.opening = false;
        this.cutoff = data.cutoff;
        this.coverage = data.coverage;
        const action = this.afterOpen;
        this.afterOpen = undefined;
        if (action) action();
        else this.reflectFilters();
      } else {
        this.render(data.result);
        this.progress.finish(data.message ?? '');
      }
    };
    this.worker.onerror = () => this.error('Could not open the audio library. Reload to try again.');
    this.restore();
    document.getElementById('search-form')!.onsubmit = event => {
      event.preventDefault();
      void this.search(this.input.value.trim());
    };
    this.cancel.onclick = () => this.stop('Search cancelled.');
    document.querySelector<HTMLFormElement>('.suggestions')!.onsubmit = event => {
      event.preventDefault();
      if (!(event.submitter instanceof HTMLButtonElement)) return;
      this.input.value = event.submitter.value;
      void this.search(this.input.value);
    };
    for (const button of this.filters) {
      button.onclick = () => {
        const dataset = button.dataset.dataset as LibraryQuery['dataset'];
        if (this.pending || !this.coverage) {
          this.query.dataset = dataset;
          this.reflectFilters();
        } else this.apply({dataset, page:0});
      };
    }
    this.previous.onclick = () => this.apply({page:this.query.page - 1});
    this.next.onclick = () => this.apply({page:this.query.page + 1});
    window.addEventListener('popstate', () => this.restore());
    window.addEventListener('pagehide', () => { this.cards.pause(); });
  }

  // A click during startup replaces the initial search without opening a second catalog.
  private defer(action: () => void) {
    this.afterOpen = action;
    if (this.opening) return;
    this.opening = true;
    this.count.textContent = 'Opening catalog…';
    this.notice.hidden = true;
    this.worker.postMessage({id:++this.sequence, catalogUrl:new URL('library-assets/audio_metadata.sqlite',this.base).href});
  }

  private stop(message: string) {
    if (this.pending) this.list.setAttribute('aria-busy', 'false');
    this.pending?.abort();
    this.pending = undefined;
    this.progress.clear(message);
    this.cancel.hidden = true;
  }

  private async search(phrase: string, saved?: LibraryQuery) {
    if (!this.coverage) return this.defer(() => void this.search(phrase, saved));
    this.stop('');
    this.sequence++;
    this.phrase = phrase;
    this.query = emptyQuery(this.query.dataset);
    this.reflectFilters();
    this.clearMatches();
    const controller = new AbortController();
    this.pending = controller;
    try {
      this.list.setAttribute('aria-busy', 'true');
      if (phrase) this.progress.start();
      const noiseRequest = LibrarySearch.noiseRequest(phrase, this.cutoff);
      const text = noiseRequest?.text ?? phrase;
      let plan: Plan | undefined;
      if (text) {
        const modelEnabled = !staticLibrary || !!import.meta.env.PUBLIC_QUERY_ENDPOINT;
        plan = parseLocal(text) ?? undefined;
        // Longer subjects can include additional delivery instructions.
        if (modelEnabled && (!plan || /\s/.test(plan.topic))) {
          this.progress.step('Identify the topic and matching filters');
          this.cancel.hidden = false;
          try {
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120000)]);
            ({plan} = await parseQuery(text, signal));
          } catch (error) {
            if (controller.signal.aborted) return;
            if (!(error instanceof ModelUnavailable)) throw error;
            this.progress.step('Use the original wording because the parser is unavailable');
          }
        }
      }
      if (controller.signal.aborted) return;
      if (plan?.scope === 'excerpt' && !plan.rules.length && !plan.speaker && plan.topic.toLowerCase() === text.toLowerCase()) {
        plan = undefined;
      }
      this.retrieve({text:plan ? '' : text, plan, page:saved?.page ?? 0,
        threshold:noiseRequest ? noiseRequest.threshold : saved?.threshold ?? null,
        direction:noiseRequest?.direction ?? saved?.direction ?? 'min'}, !saved);
    } catch (error) {
      if (controller.signal.aborted) return;
      this.stop((error as Error).message);
      if (!saved) this.pushUrl(false);
    }
  }

  private restore() {
    const params = new URLSearchParams(location.search);
    const selected = params.get('dataset') || '';
    const dataset = Object.hasOwn(datasets,selected) ? selected as Dataset : 'all';
    let threshold: number | null = null;
    let direction: 'min' | 'max' = 'min';
    try {
      const saved = NoiseQuery.saved(params);
      direction = saved.direction;
      if (typeof saved.threshold === 'number') threshold = saved.threshold;
    } catch { /* Ignore an invalid bookmarked threshold. */ }
    let plan: Plan | undefined;
    try {
      if (params.has('filters')) {
        const saved = JSON.parse(params.get('filters')!);
        if (typeof saved.selfIntroduction === 'boolean') {
          if (saved.selfIntroduction) saved.topic = ['self-introduction', saved.topic].filter(Boolean).join(' about ');
          delete saved.selfIntroduction;
        }
        plan = validatePlan(saved);
      }
    } catch { /* Older or invalid plans can still be restored from their query. */ }
    this.input.value = this.phrase = initialQuery(params, defaultQuery).slice(0,800);
    this.query = {dataset, plan, text:params.get('text') ?? '',
      direction, threshold,
      page:Math.max(0, Math.floor(Number(params.get('page')) || 1) - 1)};
    if (this.phrase && !plan && !params.has('text')) {
      void this.search(this.phrase, this.query);
    } else this.apply({}, false);
  }

  private apply(change: Partial<LibraryQuery>, write = true) {
    this.stop('');
    this.retrieve(change, write);
  }

  private reflectFilters(updateGroups = true) {
    if (!this.coverage) return;
    const {dataset, direction, threshold, plan} = this.query;
    const meeting = this.coverage.annotated && (dataset === 'all' || dataset === 'ami');
    this.panel(plan ?? fresh(), meeting, dataset === 'all' || dataset === 'librispeech', {threshold, direction},
      dataset === 'all' ? '' : datasets[dataset], updateGroups);
    const hasData = (keys: string[]) => keys.some(k => dataset === 'all' || k === dataset);
    const available = {volume:meeting || hasData(this.coverage.acousticDatasets), quality:hasData(this.coverage.qualityDatasets)};
    const coverage = document.getElementById('filter-coverage')!;
    coverage.textContent = [!available.quality && 'Overall quality ratings are unavailable.',
      !available.volume && 'Pitch and volume measurements are unavailable.'].filter(Boolean).join(' ');
    coverage.hidden = !coverage.textContent;
    for (const button of this.filters) button.setAttribute('aria-pressed', String(button.dataset.dataset === dataset));
  }

  private retrieve(change: Partial<LibraryQuery>, write = true) {
    if (!this.coverage) return this.defer(() => this.retrieve(change, write));
    this.pending = undefined;
    this.cancel.hidden = true;
    this.query = {...this.query, ...change};
    // Paging through the same results preserves any groups the user opened or closed.
    const pageOnly = 'page' in change && Object.keys(change).length === 1;
    this.reflectFilters(!pageOnly);
    const {dataset, plan} = this.query;
    if (write) this.pushUrl(true);
    this.list.setAttribute('aria-busy', 'true');
    this.cards.pause();
    this.progress.retrieve(dataset === 'all' ? 'all datasets' : datasets[dataset], plan);
    this.worker.postMessage({id:++this.sequence, query:this.query});
  }

  private pushUrl(parsed: boolean) {
    const {dataset, direction, threshold, plan, text, page} = this.query;
    const url = new URL(location.href);
    url.search = '';
    if (this.phrase) url.searchParams.set('q',this.phrase);
    if (parsed && (this.phrase || text)) url.searchParams.set('text',text);
    if (dataset !== 'all') url.searchParams.set('dataset',dataset);
    if (plan) url.searchParams.set('filters',JSON.stringify(plan));
    if (threshold !== null) url.searchParams.set('noiseMos',String(threshold));
    if (direction === 'max' && threshold !== null) url.searchParams.set('direction','max');
    if (page) url.searchParams.set('page',String(page+1));
    if (!url.search) url.searchParams.set('q','');
    if (url.href !== location.href) history.pushState(null,'',url);
  }

  private row(clip: LibraryClip, waveforms: ClipWaveforms) {
    const hit = clip.hit;
    const id = clip.recording.split('/').pop()!;
    let url: URL | undefined;
    if (clip.dataset === 'ami') {
      url = new URL('meeting/view/', this.base);
      url.searchParams.set('id', clip.recording);
      if (this.query.plan) url.searchParams.set('filters', JSON.stringify(this.query.plan));
      if (this.query.text) url.searchParams.set('q', this.query.text);
      if (this.query.threshold !== null) {
        url.searchParams.set('noiseMos', String(this.query.threshold));
        url.searchParams.set('direction', this.query.direction);
      }
      url.searchParams.set('at', String(clip.start_ms));
      url.searchParams.set('end', String(clip.end_ms));
    }
    const cut = !staticLibrary && hit && !hit.fullSource ? recordings.find(r => recordingKey(r) === hit.recordingKey)?.clips : undefined;
    const source = cut ? new URL(cut + clip.start_ms + '-' + clip.end_ms + '.wav', this.base)
      : mediaUrl(this.base, clip.media, clip.dataset === 'ami');
    const voices = clip.alignedTranscript?.voices.length ? clip.alignedTranscript.voices : hit?.voices;
    const turnVoice = voices?.findIndex(v => v.speaker === hit?.voices[0]?.speaker) ?? -1;
    const turnScope = voices && voices.length > 1 && turnVoice >= 0
      ? 'The excerpt, word count and speaking rate follow the annotated turn for Voice ' + (turnVoice + 1)
      : 'Excerpt boundaries follow the aligned transcript';
    const row = this.cards.row({
      start:clip.start_ms, end:clip.end_ms, source, cut:!!cut, meeting:url,
      datasetName:clip.dataset === 'ami' ? 'AMI Meeting Corpus' : datasets[clip.dataset], recordingId:id,
      topic:clip.topic ?? undefined, voices, aligned:hit?.aligned,
      text:clip.dataset === 'librispeech' && clip.transcript ? CatalogText.utteranceCase(clip.transcript)
        : clip.transcript ?? (hit?.event ? hit.event : undefined),
      terms:CatalogText.terms(this.query.plan?.topic || this.query.text),
      metrics:{...clip, ...hit?.measurements},
      speechIntervals:clip.speechIntervals,
      showMissingMeasurements:true,
      transcriptScope:clip.dataset === 'librispeech' ? 'Complete source utterance'
        : hit && (this.query.plan?.scope ?? 'excerpt') === 'excerpt' ? turnScope
        : this.query.plan?.scope === 'overlap' ? 'Interval when the aligned words of multiple voices overlap' : undefined,
    }, waveforms.track(clip));
    if (hit) row.id = hit.id;
    return row;
  }

  private render(result: SearchResult) {
    this.list.setAttribute('aria-busy','false');
    this.query.page = result.page;
    const total = result.counts[this.query.dataset];
    this.count.textContent = total.toLocaleString() + (total === 1 ? ' matching clip' : ' matching clips');
    for (const button of this.filters) button.querySelector('span')!.textContent = String(result.counts[button.dataset.dataset as keyof typeof result.counts]);
    this.notice.hidden = total > 0;
    if (!total) {
      this.notice.textContent = this.query.text && !this.query.plan
        ? 'No passages matched this text in the selected dataset. To search by sound or recording quality, choose measurements in Filters.'
        : 'No matching passages in this selection. Choose All datasets or adjust the applied filters. Passages need evidence for every filter.';
    }
    this.cards.pause();
    this.waveforms?.disconnect();
    const waveforms = this.waveforms = new ClipWaveforms(this.base);
    this.list.replaceChildren(...result.clips.map(c => this.row(c, waveforms)));
    this.pages.hidden = total <= pageSize;
    this.previous.disabled = result.page === 0;
    this.next.disabled = (result.page + 1) * pageSize >= total;
    document.getElementById('page-range')!.textContent = `${result.page*pageSize+1}–${Math.min(total,(result.page+1)*pageSize)} of ${total}`;
  }

  private clearMatches() {
    this.cards.pause();
    this.waveforms?.disconnect();
    this.list.replaceChildren();
    this.list.setAttribute('aria-busy','false');
    this.count.textContent = '';
    this.notice.hidden = true;
    this.pages.hidden = true;
    for (const button of this.filters) button.querySelector('span')!.textContent = '';
  }

  private error(message: string) {
    this.opening = false;
    this.afterOpen = undefined;
    this.stop('');
    this.clearMatches();
    this.count.textContent = 'Search unavailable';
    this.notice.textContent = message;
    this.notice.hidden = false;
  }
}

new LibraryPage();
