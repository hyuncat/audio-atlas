import {fresh, validatePlan, type Plan} from './filter-plan';
import {filterPanel} from './filter-panel';
import {NoiseQuery} from './noise-query';
import {parseLocal} from './query-parser';

export class MeetingNoteFilters {
  readonly plan: Plan;
  readonly text: string;
  readonly noise: number | 'preset' | null;
  readonly direction: 'min' | 'max';
  readonly active: boolean;
  private readonly reflect: ReturnType<typeof filterPanel>;
  private readonly comparison = document.querySelector<HTMLSelectElement>('#direction')!;
  private readonly threshold = document.querySelector<HTMLInputElement>('#threshold')!;

  constructor(private readonly params: URLSearchParams, phrase: string) {
    const noise = NoiseQuery.noiseRequest(phrase, 'preset');
    const text = noise?.text ?? phrase;
    const parsed = params.has('filters') ? validatePlan(JSON.parse(params.get('filters')!)) : text && parseLocal(text);
    this.text = parsed ? '' : text;
    this.plan = parsed || {...fresh(), topic:this.text.length <= 160 ? this.text : ''};
    const saved = params.get('noise');
    this.noise = saved === null ? noise?.threshold ?? null : saved === 'preset' ? saved : Number(saved);
    if (typeof this.noise === 'number' && (!Number.isFinite(this.noise) || this.noise < 0 || this.noise > 1))
      throw Error('Choose a noisiness score between 0 and 1.');
    this.direction = saved === null && noise ? noise.direction : params.get('direction') === 'max' ? 'max' : 'min';
    this.active = Boolean(this.plan.scope !== 'excerpt' || this.plan.rules.length || this.plan.speaker || this.plan.topic || this.text || this.noise !== null);
    this.reflect = filterPanel(plan => this.apply(plan), () => {}, () => location.assign(this.page));
    this.comparison.onchange = () => this.showThreshold();
    const input = document.querySelector<HTMLInputElement>('#query')!;
    const form = document.querySelector<HTMLFormElement>('#search-form')!;
    form.onsubmit = event => { event.preventDefault(); this.navigate(input.value.trim()); };
    for (const button of document.querySelectorAll<HTMLButtonElement>('[data-query]')) {
      button.onclick = () => {
        input.value = button.dataset.query!;
        this.navigate(input.value, true);
      };
    }
    const date = document.querySelector<HTMLInputElement>('#meeting-date')!;
    date.onchange = () => {
      const url = new URL(location.href);
      if (!this.params.size) url.searchParams.set('q',phrase);
      if (date.value) url.searchParams.set('date',date.value);
      else url.searchParams.delete('date');
      if (!url.search) url.searchParams.set('q','');
      location.assign(url);
    };
    this.show(.5);
  }

  private get page() {
    const url = new URL(location.href);
    for (const key of ['filters','q','noise','direction','entry','at','end']) url.searchParams.delete(key);
    if (!url.search) url.searchParams.set('q','');
    return url;
  }

  private navigate(query: string, example = false) {
    const url = this.page;
    url.searchParams.set('q',query);
    if (example) return location.assign(url);
    try {
      const noise = NoiseQuery.noiseRequest(query,'preset');
      if (noise && !noise.text && noise.threshold !== null && (this.plan.topic || this.plan.speaker ||
          this.plan.rules.length || this.plan.scope !== 'excerpt')) {
        url.searchParams.set('filters',JSON.stringify(this.plan));
        url.searchParams.set('noise',String(noise.threshold));
        url.searchParams.set('direction',noise.direction);
      } else if (query && !noise && this.noise !== null) {
        url.searchParams.set('noise',String(this.noise));
        url.searchParams.set('direction',this.direction);
      }
      location.assign(url);
    } catch (error) {
      document.getElementById('notes-status')!.textContent = (error as Error).message;
    }
  }

  private apply(plan: Plan) {
    const url = this.page;
    if (plan.scope !== 'excerpt' || plan.speaker || plan.topic || plan.rules.length)
      url.searchParams.set('filters',JSON.stringify(plan));
    if (this.comparison.value !== 'any') {
      url.searchParams.set('noise',this.threshold.value);
      url.searchParams.set('direction',this.comparison.value);
    }
    location.assign(url);
  }

  private showThreshold() {
    const any = this.comparison.value === 'any';
    this.threshold.disabled = any;
    this.threshold.required = !any;
    document.getElementById('threshold-label')!.hidden = any;
  }

  show(cutoff: number) {
    const threshold = typeof this.noise === 'number' ? this.noise : cutoff;
    this.comparison.value = this.noise === null ? 'any' : this.direction;
    this.threshold.value = String(threshold);
    this.showThreshold();
    this.reflect(this.plan, true, false, this.noise === null ? '' : 'Noisiness ' +
      (this.direction === 'min' ? '≥ ' : '≤ ') + threshold);
  }

  request(params: URLSearchParams) {
    params.set('filters', JSON.stringify(this.plan));
    if (this.text) params.set('q',this.text);
    if (this.noise !== null) {
      params.set('noise',String(this.noise));
      params.set('direction',this.direction);
    }
  }

  copyTo(params: URLSearchParams) {
    for (const key of ['filters','noise','direction']) {
      const value = this.params.get(key);
      if (value !== null) params.set(key,value);
    }
  }
}
