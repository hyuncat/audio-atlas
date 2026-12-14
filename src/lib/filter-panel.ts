import { fresh, isMos, metrics, operators, planLabels, predictions, validatePlan, type Metric, type Plan, type Rule, type Scope } from './filter-plan';

export function filterPanel(apply: (p: Plan) => void, onEdit: () => void, onReset: () => void) {
  let annotated = true;
  let readerCounts = true;
  const panel = document.getElementById('filter-panel')!;
  const form = document.querySelector<HTMLFormElement>('#filter-form')!;
  const scope = form.querySelector<HTMLSelectElement>('#filter-scope')!;
  const speaker = form.querySelector<HTMLSelectElement>('#filter-speaker')!;
  const topic = form.querySelector<HTMLInputElement>('#filter-topic')!;
  const rules = document.getElementById('filter-rules')!;
  const error = document.getElementById('filter-error')!;
  const chips = document.getElementById('active-filters')!;
  const toggle = document.getElementById('toggle-filters')!;
  function show(open: boolean) { panel.hidden = !open; toggle.setAttribute('aria-expanded', String(open)); }
  show(!matchMedia('(max-width: 800px)').matches);
  toggle.onclick = () => { show(panel.hidden); if (!panel.hidden) scope.focus(); };
  function select(label: string, choices: Record<string,string>, value: string) {
    const el = document.createElement('select');
    el.setAttribute('aria-label',label);
    for (const [key, text] of Object.entries(choices)) el.add(new Option(text,key));
    el.value = value;
    return el;
  }
  function addRule(rule?: Rule) {
    const overlap = scope.value === 'overlap';
    const laughter = scope.value === 'laughter';
    const options = Object.fromEntries(Object.entries(metrics)
      .filter(([key]) => key === rule?.field || annotated ||
        !(key === 'gap' || (['rate','speakers'].includes(key) && !readerCounts)))
      .filter(([key]) => {
        if (Object.hasOwn(predictions,key)) return true;
        if (laughter) return key === 'duration';
        if (overlap) return key === 'speakers' || key === 'duration';
        return scope.value !== 'excerpt' || key !== 'gap';
      })
      .map(([key,m]) => [key, (key === 'speakers' && overlap ? 'Voices at once' : m.label)
        + (isMos(key) ? ' (1–5)' : m.unit ? ' (' + m.unit + ')' : '')]));
    const field = select('Feature', options, rule?.field ?? (overlap || laughter ? 'duration' : 'pitch'));
    field.className = 'field';
    const comparison = select('Comparison', operators, rule?.op ?? 'gte');
    const value = document.createElement('input');
    value.type = 'number'; value.step = 'any'; value.required = true;
    value.setAttribute('aria-label','Threshold'); value.placeholder = 'Value';
    function describe() {
      const mos = isMos(field.value);
      value.min = mos ? '1' : '';
      value.max = mos ? '5' : '';
      value.placeholder = mos ? '1–5' : 'Value';
      field.title = metrics[field.value as Metric].description;
    }
    field.onchange = describe;
    describe();
    if (rule) value.value = String(rule.value);
    const remove = document.createElement('button');
    remove.type = 'button'; remove.textContent = '×'; remove.setAttribute('aria-label','Remove numeric filter');
    const row = document.createElement('div'); row.className = 'numeric-rule';
    row.append(field, comparison, value, remove); rules.append(row);
    remove.onclick = () => { onEdit(); row.remove(); };
    return value;
  }
  function populate(p: Plan) {
    scope.value = p.scope; speaker.value = p.speaker; topic.value = p.topic;
    speaker.disabled = !annotated || p.scope === 'overlap';
    topic.disabled = p.scope === 'overlap' || p.scope === 'laughter';
    rules.replaceChildren(); p.rules.forEach(addRule);
    error.hidden = true;
  }
  function reflect(p: Plan, hasMeeting: boolean, hasReaders: boolean, noise: string) {
    annotated = hasMeeting;
    readerCounts = hasReaders;
    document.getElementById('speaker-label')!.hidden = !annotated;
    for (const option of scope.options) {
      option.hidden = !annotated && option.value !== 'excerpt' && option.value !== p.scope;
    }
    populate(p);
    const labels = planLabels(p).slice(1).map(label => label.startsWith('Speaker ') ? (panel.dataset.speakerPrefix ?? '') + label : label);
    if (p.scope !== 'excerpt') labels.unshift(planLabels(p)[0]);
    if (noise) labels.push(noise);
    chips.replaceChildren(...labels.map(label => {
      const chip = document.createElement('span'); chip.textContent = label; return chip;
    }));
  }
  function readRules(): Rule[] {
    return Array.from(rules.children, row => {
      const [field,op] = row.querySelectorAll('select');
      return {field:field.value as Metric,op:op.value as Rule['op'],value:row.querySelector('input')!.valueAsNumber};
    });
  }
  form.addEventListener('input',onEdit);
  scope.onchange = () => {
    const p = fresh(scope.value as Scope);
    const current = readRules().filter(r => Number.isFinite(r.value));
    const ratings = current.filter(r => Object.hasOwn(predictions,r.field));
    if (p.scope === 'overlap') p.rules = [{field:'speakers',op:'gte',value:2}, ...ratings];
    else if (p.scope === 'laughter') {
      p.speaker = speaker.value;
      p.rules = [...current.filter(r => r.field === 'duration'), ...ratings];
    }
    else {
      p.speaker = speaker.value; p.topic = topic.value;
      p.rules = current.filter(r => r.field !== 'gap' || p.scope !== 'excerpt');
      // A tier of simultaneous voices has a different meaning from the count in a passage.
      if (speaker.disabled) p.rules = p.rules.filter(r => r.field !== 'speakers');
    }
    populate(p);
  };
  document.getElementById('add-rule')!.onclick = () => { onEdit(); addRule().focus(); };
  document.getElementById('clear-filters')!.onclick = onReset;
  form.onsubmit = event => {
    event.preventDefault();
    try { apply(validatePlan({scope:scope.value,speaker:speaker.value,topic:topic.value.trim(),rules:readRules()})); }
    catch (e) { error.textContent = (e as Error).message; error.hidden = false; }
  };
  return reflect;
}
