import {fresh, isMos, metrics, planLabels, ruleLabel, validatePlan, type Metric, type Plan, type Rule, type Scope} from './filter-plan';
import {MetricRange} from './metric-range';

type NoiseLimit = {direction: 'min' | 'max'; threshold: number | null};

export function filterPanel(apply: (p: Plan, noise: NoiseLimit) => void, onEdit: () => void, onReset: () => void) {
  const box = document.querySelector<HTMLDetailsElement>('#filter-box')!;
  const form = box.querySelector('form')!;
  const scopeSelect = form.querySelector<HTMLSelectElement>('#filter-scope');
  const topic = form.querySelector<HTMLInputElement>('#filter-topic')!;
  const topicGroup = topic.closest('details')!;
  const contextGroup = form.querySelector<HTMLDetailsElement>('#context-group')!;
  const groups = form.querySelectorAll<HTMLDetailsElement>('details.filter-group');
  const tier = form.querySelector<HTMLSelectElement>('#overlap-tier')!;
  const voicesDescription = form.querySelector<HTMLElement>('[data-overlap-description]')!;
  const distinctDescription = voicesDescription.textContent;
  const error = document.getElementById('filter-error')!;
  const chips = document.getElementById('active-filters')!;
  const fields = new Map(Array.from(form.querySelectorAll<HTMLElement>('[data-field]'), el => {
    const field = el.dataset.field as Metric;
    return [field, {el, range:new MetricRange(el, field)}] as const;
  }));
  let catalogNoise: Rule | undefined;
  let scope: Scope = 'excerpt';
  let speaker = '';
  let annotated = true;
  let readerCounts = true;
  const compact = matchMedia('(max-width: 800px)');
  box.open = !compact.matches;
  compact.addEventListener('change', () => { box.open = !compact.matches; });

  function available(field: Metric) {
    if (isMos(field) || field === 'duration') return true;
    if (scope === 'overlap') return field === 'speakers';
    if (scope === 'laughter') return false;
    if (field === 'gap') return annotated && scope !== 'excerpt';
    if (field === 'speakers' || field === 'rate') return annotated || readerCounts;
    return true;
  }

  function updateScope() {
    topic.disabled = scope === 'laughter' || scope === 'overlap';
    topicGroup.hidden = topic.disabled;
    for (const [field, {el, range}] of fields) {
      el.hidden = !available(field);
      range.setScope(scope);
    }
    // An overlap tier identifies one precomputed index. Ordinary distinct-speaker counts are ranged.
    const voices = fields.get('speakers')!.el;
    tier.hidden = scope !== 'overlap';
    voices.querySelector<HTMLElement>('.metric-range')!.hidden = !tier.hidden;
    voices.querySelector('.metric-name')!.textContent = tier.hidden ? metrics.speakers.label : 'Minimum voices at once';
    voicesDescription.textContent = tier.hidden ? distinctDescription : voicesDescription.dataset.overlapDescription!;
    for (const group of form.querySelectorAll<HTMLDetailsElement>('.filter-group:has(.metric-filter)')) {
      group.hidden = !group.querySelector('.metric-filter:not([hidden])');
    }
  }

  if (scopeSelect) scopeSelect.onchange = () => {
    const previous = scope;
    scope = scopeSelect.value as Scope;
    if (scope === 'overlap' || scope === 'laughter') topic.value = '';
    if (scope === 'overlap') { speaker = ''; tier.value = '2'; }
    for (const [field, {range}] of fields) {
      if (!available(field) || (field === 'speakers' && (previous === 'overlap' || scope === 'overlap'))) range.show([]);
    }
    updateScope();
  };
  form.addEventListener('input', onEdit);
  form.addEventListener('invalid', event => {
    if (event.target instanceof HTMLElement) {
      const section = event.target.closest('details');
      if (section) section.open = true;
    }
  }, true);
  document.getElementById('clear-filters')!.onclick = onReset;
  form.onsubmit = event => {
    event.preventDefault();
    const plan = fresh(scope);
    plan.speaker = speaker;
    plan.topic = topic.disabled ? '' : topic.value.trim();
    const noise: NoiseLimit = {threshold:null, direction:'min'};
    for (const [field, {range}] of fields) {
      if (field === 'speakers' && scope === 'overlap') {
        plan.rules.push({field, op:'gte', value:Number(tier.value)});
        continue;
      }
      const limits = range.read();
      // Catalog-wide noise presets keep their original selection and sort order on reapply.
      const cutoff = field === 'rawMos' && catalogNoise
        ? limits.find(r => r === catalogNoise) ?? limits.find(r => r.op === catalogNoise!.op) : undefined;
      if (cutoff) {
        noise.threshold = cutoff.value;
        noise.direction = cutoff.op === 'lte' ? 'max' : 'min';
      }
      plan.rules.push(...limits.filter(r => r !== cutoff));
    }
    try {
      apply(validatePlan(plan), noise);
      if (compact.matches) { box.open = false; box.querySelector('summary')!.focus(); }
    } catch (e) { error.textContent = (e as Error).message; error.hidden = false; }
  };

  return function reflect(plan: Plan, hasMeeting: boolean, hasReaders: boolean, noise: NoiseLimit, context = '', updateGroups = true) {
    annotated = hasMeeting;
    readerCounts = hasReaders;
    scope = plan.scope;
    speaker = plan.speaker;
    topic.value = plan.topic;
    if (scopeSelect) scopeSelect.value = scope;
    if (scope === 'overlap') tier.value = String(plan.rules.find(r => r.field === 'speakers')?.value ?? 2);
    const labels = planLabels(plan);
    if (scope === 'excerpt') labels.shift();
    if (context) labels.unshift(context);
    catalogNoise = noise.threshold === null ? undefined :
      {field:'rawMos', op:noise.direction === 'min' ? 'gte' : 'lte', value:noise.threshold};
    if (catalogNoise) labels.push(ruleLabel(catalogNoise, scope));
    updateScope();
    const activeGroups = new Set<HTMLDetailsElement>();
    if (context || (scopeSelect && scope !== 'excerpt')) activeGroups.add(contextGroup);
    if (!topic.disabled && topic.value) activeGroups.add(topicGroup);
    for (const [field, {range, el}] of fields) {
      const limits = plan.rules.filter(rule => rule.field === field);
      if (field === 'rawMos' && catalogNoise) limits.push(catalogNoise);
      range.show(limits);
      // Keep bookmarked rules editable even when the selected corpus has no measurements.
      if (limits.length) {
        const group = el.closest('details')!;
        el.hidden = group.hidden = false;
        activeGroups.add(group);
      }
    }
    if (updateGroups) {
      for (const group of groups) group.open = activeGroups.has(group);
    }
    error.hidden = true;
    chips.replaceChildren(...labels.map(label => {
      const chip = document.createElement('span'); chip.textContent = label; return chip;
    }));
  };
}
