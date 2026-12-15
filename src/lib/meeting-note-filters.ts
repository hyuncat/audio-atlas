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
  private displayedNoise?: number | null;

  constructor(private readonly params: URLSearchParams, phrase: string) {
    const noise = NoiseQuery.noiseRequest(phrase, 'preset');
    const text = noise?.text ?? phrase;
    const parsed = params.has('filters') ? validatePlan(JSON.parse(params.get('filters')!)) : text && parseLocal(text);
    this.text = parsed ? '' : text;
    this.plan = parsed || {...fresh(), topic:this.text.length <= 160 ? this.text : ''};
    const saved = NoiseQuery.saved(params);
    this.noise = saved.threshold ?? noise?.threshold ?? null;
    this.direction = saved.threshold === null && noise ? noise.direction : saved.direction;
    this.active = Boolean(this.plan.scope !== 'excerpt' || this.plan.rules.length || this.plan.speaker || this.plan.topic || this.text || this.noise !== null);
    this.reflect = filterPanel((plan, noise) => {
      const url = this.page;
      if (plan.scope !== 'excerpt' || plan.speaker || plan.topic || plan.rules.length)
        url.searchParams.set('filters',JSON.stringify(plan));
      if (noise.threshold !== null) {
        url.searchParams.set('noiseMos',String(noise.threshold));
        url.searchParams.set('direction',noise.direction);
      }
      location.assign(url);
    }, () => {}, () => location.assign(this.page));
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
    this.show(3);
  }

  private get page() {
    const url = new URL(location.href);
    for (const key of ['filters','q','noise','noiseMos','direction','entry','at','end']) url.searchParams.delete(key);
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
        url.searchParams.set('noiseMos',String(noise.threshold));
        url.searchParams.set('direction',noise.direction);
      } else if (query && !noise && this.noise !== null) {
        url.searchParams.set('noiseMos',String(this.noise));
        url.searchParams.set('direction',this.direction);
      }
      location.assign(url);
    } catch (error) {
      document.getElementById('notes-status')!.textContent = (error as Error).message;
    }
  }

  show(cutoff: number) {
    const threshold = this.noise === 'preset' ? cutoff : this.noise;
    if (threshold === this.displayedNoise) return;
    this.displayedNoise = threshold;
    const date = this.params.get('date');
    this.reflect(this.plan, true, false, {threshold, direction:this.direction}, date ? 'Recorded ' + date : '');
  }

  request(params: URLSearchParams) {
    params.set('filters', JSON.stringify(this.plan));
    if (this.text) params.set('q',this.text);
    if (this.noise !== null) {
      params.set('noiseMos',String(this.noise));
      params.set('direction',this.direction);
    }
  }

  copyTo(params: URLSearchParams) {
    for (const key of ['filters','noise','noiseMos','direction']) {
      const value = this.params.get(key);
      if (value !== null) params.set(key,value);
    }
  }
}
