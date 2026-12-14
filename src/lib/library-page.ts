import {datasets, LibrarySearch, pageSize, type Coverage, type Dataset, type LibraryQuery, type LibraryClip, type SearchResult} from './library-search';
import {ClipCards} from './clip-card';
import {CatalogText} from './catalog-text';
import {recordings, recordingKey} from '../data/catalog';
import {filterPanel} from './filter-panel';
import {fresh, validatePlan, type Plan} from './filter-plan';
import {mediaUrl, staticLibrary} from './library-assets';
import {parseLocal, parseQuery, ModelUnavailable} from './query-parser';
import {defaultQuery, initialQuery} from './search';

class LibraryPage {
  private readonly base = new URL(document.querySelector<HTMLElement>('.library')!.dataset.base!, location.origin);
  private readonly worker = new Worker(new URL('./library.worker.ts', import.meta.url), {type:'module'});
  private readonly cards = new ClipCards();
  private readonly input = document.querySelector<HTMLInputElement>('#query')!;
  private readonly threshold = document.querySelector<HTMLInputElement>('#threshold')!;
  private readonly direction = document.querySelector<HTMLSelectElement>('#direction')!;
  private readonly list = document.querySelector<HTMLOListElement>('#library-results')!;
  private readonly filters = [...document.querySelectorAll<HTMLButtonElement>('button[data-dataset]')];
  private readonly count = document.getElementById('count')!;
  private readonly notice = document.getElementById('notice')!;
  private readonly pages = document.getElementById('pages')!;
  private readonly previous = document.querySelector<HTMLButtonElement>('#previous')!;
  private readonly next = document.querySelector<HTMLButtonElement>('#next')!;
  private readonly status = document.getElementById('query-status')!;
  private readonly cancel = document.getElementById('cancel-query')!;
  private readonly panel: ReturnType<typeof filterPanel>;
  private sequence = 0;
  private pending?: AbortController;
  private coverage?: Coverage;
  private afterOpen?: () => void;
  private cutoff = 0.5;
  private phrase = '';
  private query: LibraryQuery = {text:'', dataset:'all', direction:'min', threshold:null, page:0};

  constructor() {
    this.panel = filterPanel(plan => {
      const active = plan.scope !== 'excerpt' || plan.speaker || plan.topic || plan.rules.length;
      const threshold = this.direction.value === 'any' ? null : this.threshold.valueAsNumber;
      this.input.value = this.phrase = this.query.text;
      this.apply({plan:active ? plan : undefined, threshold, direction:this.direction.value === 'max' ? 'max' : 'min', page:0});
    }, () => this.stop('Apply filters to update the results.'), () => {
      this.input.value = this.phrase = '';
      this.apply({plan:undefined, text:'', threshold:null, page:0});
    });
    this.worker.onmessage = ({data}) => {
      if (data.id !== this.sequence) return;
      if (data.error) return this.error(data.error);
      if (data.coverage) {
        this.cutoff = data.cutoff;
        this.coverage = data.coverage;
        this.afterOpen?.();
        this.afterOpen = undefined;
      } else {
        this.cancel.hidden = true;
        this.status.textContent = data.message ?? '';
        this.render(data.result);
      }
    };
    this.worker.onerror = () => this.error('Could not open the audio library. Reload to try again.');
    this.restore();
    document.getElementById('search-form')!.onsubmit = event => {
      event.preventDefault();
      void this.search(this.input.value.trim());
    };
    this.input.oninput = () => this.stop('');
    this.cancel.onclick = () => this.stop('Search cancelled.');
    document.querySelector<HTMLFormElement>('.suggestions')!.onsubmit = event => {
      event.preventDefault();
      if (!(event.submitter instanceof HTMLButtonElement)) return;
      this.input.value = event.submitter.value;
      void this.search(this.input.value, 'example');
    };
    for (const button of this.filters) {
      button.onclick = () => {
        this.query.dataset = button.dataset.dataset as LibraryQuery['dataset'];
        if (this.coverage) this.apply({page:0});
      };
    }
    this.direction.onchange = () => this.showThreshold();
    this.previous.onclick = () => this.apply({page:this.query.page - 1});
    this.next.onclick = () => this.apply({page:this.query.page + 1});
    window.addEventListener('popstate', () => this.restore());
    window.addEventListener('pagehide', () => { this.cards.pause(); });
  }

  // A click during startup replaces the initial search without opening a second catalog.
  private defer(action: () => void) {
    const opening = !!this.afterOpen;
    this.afterOpen = action;
    if (opening) return;
    this.count.textContent = 'Opening catalog…';
    this.notice.hidden = true;
    this.worker.postMessage({id:++this.sequence, catalogUrl:new URL('library-assets/audio_metadata.sqlite',this.base).href});
  }

  private showThreshold() {
    this.threshold.disabled = this.direction.value === 'any';
    this.threshold.required = !this.threshold.disabled;
    document.getElementById('threshold-label')!.hidden = this.threshold.disabled;
  }

  private stop(message: string) {
    this.pending?.abort();
    this.pending = undefined;
    this.status.textContent = message;
    this.cancel.hidden = true;
  }

  private async search(phrase: string, source: 'form' | 'example' | 'url' = 'form') {
    if (!this.coverage) return this.defer(() => void this.search(phrase, source));
    this.stop('');
    const controller = new AbortController();
    this.pending = controller;
    this.sequence++;
    try {
      const noiseRequest = LibrarySearch.noiseRequest(phrase, this.cutoff);
      const text = noiseRequest?.text ?? phrase;
      const noise: Partial<LibraryQuery> = noiseRequest ? {threshold:noiseRequest.threshold, direction:noiseRequest.direction}
        : source === 'example' ? {threshold:null, direction:'min'} : {};
      let plan: Plan | undefined;
      if (text) {
        plan = parseLocal(text) ?? undefined;
        if (!plan && (!staticLibrary || import.meta.env.PUBLIC_QUERY_ENDPOINT)) {
          this.status.textContent = 'Interpreting search…';
          this.cancel.hidden = false;
          try {
            ({plan} = await parseQuery(text, AbortSignal.any([controller.signal, AbortSignal.timeout(120000)])));
          } catch (error) {
            if (!(error instanceof ModelUnavailable)) throw error;
            // Keyword searches can still use local transcripts.
          }
        }
      }
      if (controller.signal.aborted) return;
      if (plan?.scope === 'excerpt' && !plan.rules.length && !plan.speaker && plan.topic.toLowerCase() === text.toLowerCase()) {
        plan = undefined;
      }
      // Typed noise refinements keep the current search. Examples always start fresh.
      if (source === 'form' && noiseRequest && !text && noiseRequest.threshold !== null && (this.query.plan || this.query.text)) {
        this.input.value = this.phrase;
        this.apply({...noise, page:0});
      } else {
        this.phrase = phrase;
        this.apply({...noise, text:plan ? '' : text, plan, page:0}, source !== 'url');
      }
    } catch (error) {
      if (!controller.signal.aborted) this.stop((error as Error).message);
    }
  }

  private restore() {
    const params = new URLSearchParams(location.search);
    const selected = params.get('dataset') || '';
    const dataset = Object.hasOwn(datasets,selected) ? selected as Dataset : 'all';
    const threshold = params.has('noise') ? Number(params.get('noise')) : null;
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
      direction:params.get('direction') === 'max' ? 'max' : 'min',
      threshold:threshold !== null && Number.isFinite(threshold) && threshold >= 0 && threshold <= 1 ? threshold : null,
      page:Math.max(0, Math.floor(Number(params.get('page')) || 1) - 1)};
    if (this.phrase && !plan && !params.has('text')) {
      void this.search(this.phrase, 'url');
    } else this.apply({}, false);
  }

  private apply(change: Partial<LibraryQuery>, write = true) {
    if (!this.coverage) return this.defer(() => this.apply(change, write));
    this.stop('');
    Object.assign(this.query, change);
    const {dataset, direction, threshold, plan} = this.query;
    this.threshold.value = String(threshold ?? this.cutoff);
    this.direction.value = threshold === null ? 'any' : direction;
    this.showThreshold();
    const meeting = this.coverage.annotated && (dataset === 'all' || dataset === 'ami');
    this.panel(plan ?? fresh(), meeting, dataset === 'all' || dataset === 'librispeech',
      threshold === null ? '' : 'Noisiness ' + (direction === 'min' ? '≥ ' : '≤ ') + threshold);
    const hasData = (keys: string[]) => keys.some(k => dataset === 'all' || k === dataset);
    const available = {meeting, volume:meeting || hasData(this.coverage.acousticDatasets),
      quality:hasData(this.coverage.qualityDatasets)};
    for (const button of document.querySelectorAll<HTMLButtonElement>('[data-needs]')) {
      button.hidden = !available[button.dataset.needs as keyof typeof available];
    }
    const coverage = document.getElementById('filter-coverage')!;
    coverage.textContent = [!available.quality && 'Overall quality ratings are unavailable.',
      !available.volume && 'Pitch and volume measurements are unavailable.'].filter(Boolean).join(' ');
    coverage.hidden = !coverage.textContent;
    for (const button of this.filters) button.setAttribute('aria-pressed', String(button.dataset.dataset === dataset));
    if (write) {
      const url = new URL(location.href);
      url.search = '';
      if (this.phrase) url.searchParams.set('q',this.phrase);
      if (this.phrase || this.query.text) url.searchParams.set('text',this.query.text);
      if (dataset !== 'all') url.searchParams.set('dataset',dataset);
      if (plan) url.searchParams.set('filters',JSON.stringify(plan));
      if (threshold !== null) url.searchParams.set('noise',String(threshold));
      if (direction === 'max' && threshold !== null) url.searchParams.set('direction','max');
      if (this.query.page) url.searchParams.set('page',String(this.query.page+1));
      if (!url.search) url.searchParams.set('q','');
      if (url.href !== location.href) history.pushState(null,'',url);
    }
    this.list.setAttribute('aria-busy', 'true');
    this.cards.pause();
    this.status.textContent = 'Searching passages…';
    this.worker.postMessage({id:++this.sequence, query:this.query});
  }

  private row(clip: LibraryClip) {
    const hit = clip.hit;
    const id = clip.recording.split('/').pop()!;
    let url: URL | undefined;
    if (clip.dataset === 'ami') {
      url = new URL('meeting/view/', this.base);
      url.searchParams.set('id', clip.recording);
      if (this.query.plan) url.searchParams.set('filters', JSON.stringify(this.query.plan));
      if (this.query.text) url.searchParams.set('q', this.query.text);
      if (this.query.threshold !== null) {
        url.searchParams.set('noise', String(this.query.threshold));
        url.searchParams.set('direction', this.query.direction);
      }
      url.searchParams.set('at', String(clip.start_ms));
      url.searchParams.set('end', String(clip.end_ms));
    }
    const cut = !staticLibrary && hit && !hit.fullSource ? recordings.find(r => recordingKey(r) === hit.recordingKey)?.clips : undefined;
    const source = cut ? new URL(cut + clip.start_ms + '-' + clip.end_ms + '.wav', this.base)
      : mediaUrl(this.base, clip.media, clip.dataset === 'ami');
    const row = this.cards.row({
      start:clip.start_ms, end:clip.end_ms, source, cut:!!cut, meeting:url,
      datasetName:clip.dataset === 'ami' ? 'AMI Meeting Corpus' : datasets[clip.dataset], recordingId:id,
      topic:hit?.topic, voices:hit?.voices, aligned:hit?.aligned,
      text:clip.dataset === 'librispeech' && clip.transcript ? CatalogText.utteranceCase(clip.transcript)
        : clip.transcript ?? (hit?.event ? hit.event : undefined),
      terms:CatalogText.terms(this.query.plan?.topic || this.query.text),
      metrics:{...clip, ...hit?.measurements},
      transcriptScope:clip.transcript && clip.whole_recording === 0 ? 'Source recording, without word alignment' : undefined,
    });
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
    this.list.replaceChildren(...result.clips.map(c => this.row(c)));
    this.pages.hidden = total <= pageSize;
    this.previous.disabled = result.page === 0;
    this.next.disabled = (result.page + 1) * pageSize >= total;
    document.getElementById('page-range')!.textContent = `${result.page*pageSize+1}–${Math.min(total,(result.page+1)*pageSize)} of ${total}`;
  }

  private error(message: string) {
    this.afterOpen = undefined;
    this.stop('');
    this.list.setAttribute('aria-busy','false');
    this.count.textContent = 'Search unavailable';
    this.notice.textContent = message;
    this.notice.hidden = false;
    this.pages.hidden = true;
    this.list.replaceChildren();
    this.cards.pause();
  }
}

new LibraryPage();
