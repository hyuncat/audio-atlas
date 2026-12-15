import data from '../data/feature-reference.json';
import {isMos, metrics, operators, type Metric, type Rule, type Scope} from './filter-plan';

interface Distribution {
  count: number;
  min: number | null;
  max: number | null;
  p01: number | null;
  p99: number | null;
  mean: number | null;
  sd: number | null;
}
const timing: Partial<Record<Scope, Partial<Record<Metric, Distribution>>>> = data.scopes;
const colors = ['purple', 'magenta', 'pink', 'coral', 'ochre'];
const format = new Intl.NumberFormat('en-US', {maximumFractionDigits:3});

// Native handles support the keyboard. The number fields retain exact values, including saved strict comparisons.
export class MetricRange {
  private readonly values: HTMLInputElement[];
  private readonly handles: HTMLInputElement[];
  private readonly labels: HTMLElement[];
  private readonly track: HTMLElement;
  private readonly ticks: HTMLElement;
  private readonly stats: HTMLElement;
  private original: Rule[] = [];
  private bounds: (Rule | undefined)[] = [];
  private min = 0;
  private max = 1;
  private distribution?: Distribution;

  constructor(group: HTMLElement, private readonly field: Metric) {
    this.values = Array.from(group.querySelectorAll<HTMLInputElement>('input[type="number"]'));
    this.handles = Array.from(group.querySelectorAll<HTMLInputElement>('input[type="range"]'));
    this.labels = Array.from(group.querySelectorAll<HTMLElement>('.range-bounds label span'));
    this.track = group.querySelector<HTMLElement>('.range-track')!;
    this.ticks = group.querySelector<HTMLElement>('.range-ticks')!;
    this.stats = group.querySelector<HTMLElement>('.range-stats')!;
    this.values.forEach(input => input.oninput = () => this.sync());
    this.handles.forEach((handle, side) => {
      handle.oninput = () => {
        const position = handle.valueAsNumber;
        const limit = this.values[1-side].valueAsNumber;
        const next = Number.isFinite(limit)
          ? (side ? Math.max(position, limit) : Math.min(position, limit))
          : position;
        // The outside handle opens its side even if the other bound was typed beyond the track.
        this.values[side].value = position === (side ? this.max : this.min) ? '' : String(next);
        this.sync();
      };
    });

    let dragging: number | undefined;
    let sharedPosition: number | undefined;
    const position = (event: PointerEvent) => {
      const rect = this.track.getBoundingClientRect();
      return this.min + (this.max - this.min) * (event.clientX - rect.left) / rect.width;
    };
    const move = (value: number, side: number) => {
      const integer = Math.round(value);
      // Magnetism is pointer-only so an arrow key can step away from an integer by 0.01.
      const snap = isMos(this.field) && Math.abs(value - integer) <= 0.08;
      this.handles[side].value = String(snap ? integer : value);
      this.handles[side].dispatchEvent(new Event('input', {bubbles:true}));
    };
    this.track.onpointerdown = event => {
      if (event.button !== 0 || !event.isPrimary || this.handles[0].disabled) return;
      const value = position(event);
      const [lower, upper] = this.handles.map(handle => handle.valueAsNumber);
      event.preventDefault();
      this.track.setPointerCapture(event.pointerId);
      // When both handles coincide, the direction of the drag identifies the intended end.
      if (lower === upper && Math.abs(value - lower) * this.track.clientWidth <= 8 * (this.max - this.min)) {
        sharedPosition = lower;
        return;
      }
      dragging = value < (lower + upper) / 2 ? 0 : 1;
      this.handles[dragging].focus({preventScroll:true});
      move(value, dragging);
    };
    this.track.onpointermove = event => {
      if (!this.track.hasPointerCapture(event.pointerId)) return;
      const value = position(event);
      if (sharedPosition !== undefined && value !== sharedPosition) {
        dragging = value < sharedPosition ? 0 : 1;
        sharedPosition = undefined;
        this.handles[dragging].focus({preventScroll:true});
      }
      if (dragging !== undefined) move(value, dragging);
    };
    this.track.onlostpointercapture = () => { dragging = undefined; sharedPosition = undefined; };
    this.setScope('excerpt');
  }

  setScope(scope: Scope) {
    const distribution = timing[scope]?.[this.field] ?? data.metrics[this.field];
    if (this.distribution === distribution) return;
    this.distribution = distribution;
    const {count, min, max, p01, p99, mean, sd} = distribution;
    const mos = isMos(this.field);
    const speakers = this.field === 'speakers';
    const percentileScale = !mos && !speakers;
    const time = this.field === 'gap' || this.field === 'duration';
    const precision = speakers ? 1 : time ? 1000 : 100;
    const fullMin = mos ? 1 : Math.floor((min ?? (speakers ? 1 : 0)) * precision + 1e-8) / precision;
    const fullMax = mos ? 5 : Math.ceil((max ?? (speakers ? 4 : 1)) * precision - 1e-8) / precision;
    const labelPrecision = time ? precision : 1;
    const roundEndpoint = (n: number) => Math.round(n * labelPrecision) / labelPrecision;
    this.min = percentileScale && p01 !== null ? Math.max(fullMin, roundEndpoint(p01)) : fullMin;
    this.max = percentileScale && p99 !== null ? Math.min(fullMax, roundEndpoint(p99)) : fullMax;
    // A concentrated sample can have identical percentiles and still have searchable outliers.
    if (this.min >= this.max) {
      this.min = fullMin;
      this.max = fullMax;
    }
    const fixed = this.max === this.min;
    for (const handle of this.handles) {
      handle.min = String(this.min);
      handle.max = String(this.max);
      handle.step = String(1 / precision);
      handle.disabled = fixed || (!count && !mos && !speakers);
    }

    const unit = metrics[this.field].unit;
    const suffix = unit && !mos ? ' ' + unit : '';
    this.stats.textContent = mean === null || sd === null ? 'No measured values' :
      'Mean ' + format.format(mean) + ' · SD ' + format.format(sd) + suffix;
    this.stats.title = count.toLocaleString('en-US') + ' measured values';
    this.track.style.removeProperty('--distribution');
    const markers: HTMLElement[] = [];
    if (mean !== null && sd !== null) {
      const percent = (n: number) => fixed ? 50 : 100 * (n - this.min) / (this.max - this.min);
      const stops = colors.map((color, i) => 'var(--' + color + ') ' + percent(mean + (i-2)*sd) + '%');
      this.track.style.setProperty('--distribution', sd ? 'linear-gradient(to right, ' + stops.join(',') + ')' : 'var(--pink)');
      for (const k of sd ? [-1, 0, 1] : [0]) {
        const p = percent(mean + k*sd);
        if (p < 0 || p > 100) continue;
        const mark = document.createElement('i');
        mark.className = k === 0 ? 'mean-marker' : 'sd-marker';
        mark.style.left = p + '%';
        mark.setAttribute('aria-hidden', 'true');
        markers.push(mark);
      }
    }
    this.track.querySelectorAll('i').forEach(mark => mark.remove());
    this.track.append(...markers);
    const ticks = mos || speakers ? Array.from({length:this.max - this.min + 1}, (_, i) => this.min + i)
      : fixed ? [this.min] : [this.min, this.max];
    this.ticks.replaceChildren(...(count || mos || speakers ? ticks : []).map(value => {
      const tick = document.createElement('span');
      const lowerTail = percentileScale && value === this.min && min !== null && min < value;
      const upperTail = percentileScale && value === this.max && max !== null && max > value;
      const comparison = lowerTail ? operators.lte + ' ' : upperTail ? operators.gte + ' ' : '';
      tick.textContent = comparison + format.format(value).replace('-', '−');
      return tick;
    }));
    this.sync();
  }

  show(rules: Rule[]) {
    this.original = rules;
    // Each side shows the tightest bound. At a tie the strict comparison wins.
    const lower = rules.filter(r => ['gt','gte','eq'].includes(r.op))
      .sort((a,b) => b.value - a.value || Number(b.op === 'gt') - Number(a.op === 'gt'))[0];
    const upper = rules.filter(r => ['lt','lte','eq'].includes(r.op))
      .sort((a,b) => a.value - b.value || Number(b.op === 'lt') - Number(a.op === 'lt'))[0];
    this.bounds = [lower, upper];
    this.values.forEach((input, side) => { input.value = this.bounds[side]?.value.toString() ?? ''; });
    this.sync();
  }

  private unchanged(side: number) {
    const value = this.values[side].value;
    return value === '' ? !this.bounds[side] : Number(value) === this.bounds[side]?.value;
  }

  private sync() {
    this.handles.forEach((handle, side) => {
      const input = this.values[side];
      handle.value = input.value || String(side ? this.max : this.min);
      const percent = this.max === this.min ? 50 : 100 * (handle.valueAsNumber - this.min) / (this.max - this.min);
      this.track.style.setProperty(side ? '--upper' : '--lower', percent + '%');
      const originalOp = this.unchanged(side) && this.bounds[side]?.op;
      this.labels[side].textContent = originalOp === 'gt' ? 'Above' : originalOp === 'lt' ? 'Below' : side ? 'Maximum' : 'Minimum';
      handle.setAttribute('aria-valuetext', input.value ? this.labels[side].textContent + ' ' + input.value : 'Any');
    });
    this.handles[0].setAttribute('aria-valuemax', this.handles[1].value);
    this.handles[1].setAttribute('aria-valuemin', this.handles[0].value);
    const [min, max] = this.values;
    const crossed = min.valueAsNumber > max.valueAsNumber;
    max.setCustomValidity(crossed && !(this.unchanged(0) && this.unchanged(1)) ? 'Maximum must be at least the minimum.' : '');
    this.track.classList.toggle('in-use', !!(min.value || max.value));
  }

  read(): Rule[] {
    if (this.unchanged(0) && this.unchanged(1)) return this.original;
    return this.values.flatMap((input, side) => {
      if (!input.value) return [];
      const bound = this.bounds[side];
      if (this.unchanged(side) && bound && bound.op !== 'eq') return [bound];
      return [{field:this.field, op:side ? 'lte' : 'gte', value:input.valueAsNumber}];
    });
  }
}
