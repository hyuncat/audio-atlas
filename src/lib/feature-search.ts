import {topicLabel} from './embeddings';
import {CatalogText} from './catalog-text';
import features from '../data/features.json';
import { fits, metrics as definitions, type Plan, type Rule } from './filter-plan';
import { clock, laughterAnnotation, type PassageHit, type Tier } from './search';
import { recordingKey, type Recording } from '../data/catalog';

type Row = typeof features[number];
const byId = new Map(features.map(r => [r.id,r]));
const excerpts = features.filter(r => r.scope === 'excerpt');
const annotated = features.filter(r => r.topic);

function annotatedTopic(row: Row) {
  return row.topic ?? (row.scope === 'excerpt' ? byId.get(row.parent!)?.topic : undefined);
}

// Keep the same timed passages and measurements when the optional topic assets fail to load.
export function textTopicMatches(topic: string) {
  const terms = CatalogText.terms(topic);
  const matches = new Map<string, number>();
  for (const row of excerpts) {
    if (!row.topicEvidence) continue;
    const text = (row.text + ' ' + (topicLabel(row.id) ?? annotatedTopic(row) ?? '')).toLowerCase();
    if (terms.length && terms.every(term => text.includes(term))) matches.set(row.id, 1);
  }
  return matches;
}

function tested(value: number | null, rule: Rule) {
  return value !== null && fits(value, rule);
}

export function execute(plan: Plan, recording: Recording, topicScores?: ReadonlyMap<string, number>): PassageHit[] {
  const key = recordingKey(recording);
  const intervalTopic = (start: number, end: number) => annotated.find(row =>
    row.id.startsWith(key + '/') && row.start <= start && end <= row.end)?.topic ?? undefined;
  if (plan.scope === 'laughter') {
    return recording.laughter.filter(event => {
      const length = event.end - event.start;
      return (!plan.speaker || event.speaker === plan.speaker) &&
        plan.rules.every(rule => length > 0 && fits(length / 1000, rule));
    }).map(event => {
      const point = event.start === event.end;
      const description = point ? 'AMI timestamp at ' + clock(event.start, true) + ' · playing surrounding audio'
        : event.source === 'AMI' ? 'AMI annotation' : laughterAnnotation;
      const start = point ? Math.max(0, event.start - 1000) : event.start;
      const end = point ? Math.min(recording.index.duration, event.end + 1000) : event.end;
      return {
        id: key + '/laughter/' + event.id, recordingKey: key, fullSource: true, description,
        event:event.speaker ? undefined : laughterAnnotation,
        measurements:{event_ms:event.end - event.start, detectorScore:event.score},
        start, end, topic:intervalTopic(start, end),
        voices: event.speaker ? [{speaker:event.speaker, before:'', during:laughterAnnotation, after:''}] : [],
      };
    });
  }
  if (plan.scope === 'overlap') {
    const tier = plan.rules.find(r => r.field === 'speakers')!.value as Tier;
    return recording.index.tiers[tier].filter(p => plan.rules.every(r =>
      r.field === 'speakers' || fits((p.end - p.start) / 1000, r))).map(p => ({
        ...p, topic:intervalTopic(p.start, p.end), measurements:{tier}, recordingKey:key, id:key + '/' + p.start + '-' + p.end,
      }));
  }
  const metrics = plan.rules.filter(r => Object.hasOwn(excerpts[0].values, r.field));
  const gaps = plan.rules.filter(r => r.field === 'gap');
  const groups = new Map<string, {target: Row; sample: Row; score: number}>();
  for (const row of excerpts) {
    if (!row.id.startsWith(key + '/') || (plan.speaker && row.author !== plan.speaker)) continue;
    if (plan.topic.trim() ? !topicScores?.has(row.id) : row.sourceExcerpt) continue;
    const parent = byId.get(row.parent!);
    const target: Row | undefined = plan.scope === 'excerpt' ? row : plan.scope === 'conversation' ? parent : byId.get(key);
    if (!target || target.scope !== plan.scope) continue;
    if (plan.rules.some(r => (r.field === 'duration' && !fits((target.end - target.start)/1000, r)) ||
      (r.field === 'speakers' && !fits(target.speakers.length, r)))) continue;
    if (gaps.length && (!parent || !gaps.every(r => fits(parent.gap, r)))) continue;
    if (!metrics.every(r => tested(row.values[r.field as keyof Row['values']], r))) continue;
    const group = target.id;
    const score = topicScores?.get(row.id) ?? 0;
    if (!groups.has(group) || score > groups.get(group)!.score) groups.set(group, {target, sample: row, score});
  }
  return [...groups.values()].sort((a, b) => b.score - a.score || a.target.start - b.target.start ||
    a.target.end - b.target.end).map(({target, sample}) => {
    const parent = byId.get(sample.parent!);
    const measures = [...new Set(metrics.map(r => rowValue(sample, r)))];
    if (gaps.length) measures.push(parent!.gap + ' s between speakers');
    const topic = topicLabel(target.id) ?? annotatedTopic(target) ?? undefined;
    const title = topic ?? (target.scope === 'meeting' ? recording.title : undefined);
    return {
      id: target.id, recordingKey: key, start: target.start, end: target.end, fullSource: true,
      topic,
      aligned:target === sample ? undefined : [{start:sample.start,end:sample.end,metrics:{...sample.values,
        speakers:sample.speakers.length, wordCount:sample.wordCount, rateTimeMs:sample.rateTimeMs}}],
      measurements:{...target.values, speakers:target.speakers.length,
        gap:target.scope === 'excerpt' ? undefined : target.gap, rateTimeMs:target.rateTimeMs, wordCount:target.wordCount},
      description: [title, ...measures].filter(Boolean).join(' · '),
      voices: [{speaker: sample.author!, before: '', during: sample.text, after: ''}],
    };
  });
}

function rowValue(row: Row, rule: Rule) {
  const value = row.values[rule.field as keyof Row['values']];
  const measurement = definitions[rule.field].label + ' ' + value + ' ' + definitions[rule.field].unit;
  if (rule.field === 'rate' && row.rateTimeMs)
    return measurement + ' (' + row.wordCount + (row.wordCount === 1 ? ' word in ' : ' words in ') + (row.rateTimeMs / 1000).toFixed(2) + ' s)';
  return measurement;
}
