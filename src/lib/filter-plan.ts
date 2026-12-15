import distribution from '../data/feature-reference.json';
const {qualityMos, level, pitch, pitchRange, levelRange, rate, snr} = distribution.metrics;
export const reference = {qualityMos, level, pitch, pitchRange, levelRange, rate, snr};
export const scopes = { excerpt: 'Speaker excerpts', conversation: 'Conversations', meeting: 'Whole meeting', overlap: 'Simultaneous speech', laughter: 'Laughter' };
export const predictions = {
  qualityMos: {label:'Overall quality', unit:'MOS', description:'Predicted overall listening quality. Higher is better.'},
  rawMos: {label:'Subjective noise score', unit:'MOS', description:'NISQA rates noisiness from 1 to 5. Higher means less audible noise.'},
  discontinuityMos: {label:'Continuity', unit:'MOS', description:'Higher means smoother audio with fewer perceived breaks or dropouts.'},
  colorationMos: {label:'Natural tone', unit:'MOS', description:'Higher means less alteration of the sound, such as muffling or tinny speech.'},
  loudnessMos: {label:'Volume comfort', unit:'MOS', description:'Higher means a more suitable listening level. Use median volume for loud or quiet speech.'},
};
export type MosMetric = keyof typeof predictions;
export const qualityFields = ['qualityMos', 'discontinuityMos', 'colorationMos', 'loudnessMos'] as const satisfies readonly MosMetric[];
export const isMos = (field: string): field is MosMetric => Object.hasOwn(predictions, field);
export const metrics = {
  speakers: { label: 'Distinct speakers', unit: '', description: 'Number of distinct voices in the interval. In overlap scope, number active simultaneously.' },
  duration: { label: 'Duration', unit: 's', description: 'Elapsed playback time of the returned interval.' },
  pitch: { label: 'Median pitch', unit: 'Hz', description: 'Typical vocal pitch, measured as median fundamental frequency.' },
  level: { label: 'Median volume', unit: 'dBFS', description: 'Typical vocal loudness, measured as median signal level.' },
  rate: { label: 'Speaking rate', unit: 'WPM', description: 'Pace of speech, measured in words per minute.' },
  pitchRange: { label: 'Pitch range', unit: 'Hz', description: 'Amount of melodic or intonation change within a voice, from its 10th to 90th percentile pitch.' },
  levelRange: { label: 'Volume range', unit: 'dB', description: 'Amount of change in loudness within a voice, from its 10th to 90th percentile level.' },
  snr: { label: 'Estimated SNR', unit: 'dB', description: 'Separation between speech and background noise. Higher means less noise relative to speech.' },
  gap: { label: 'Longest between-speaker pause', unit: 's', description: 'Length of the longest pause between speakers in a conversation or meeting.' },
  ...predictions,
};
export const operators = { eq: '=', lt: '<', lte: '≤', gt: '>', gte: '≥' };
export type Scope = keyof typeof scopes;
export type Metric = keyof typeof metrics;
export type Rule = {field: Metric; op: keyof typeof operators; value: number};
export type Plan = {scope: Scope; speaker: string; topic: string; rules: Rule[]};
export const fresh = (scope: Scope = 'excerpt'): Plan => ({scope, speaker: '', topic: '', rules: []});
// A singular actor performing an action does not imply an exclusive audio channel.
export const actingSpeaker = /\b(?:one|1|a|single) (?:person|speaker|participant)\b(?=[\s,]+(?:(?:speaker|participant) [a-d]\s+)?(?:[a-z]+ing|who)\b)/i;
export const soloSpeech = /\b(?:alone|solo|(?:no|without(?: any)?) overlaps?)\b/i;
export const singleVoice = /\b(?:only|exactly) (?:one|1|single) (?:person|speaker|participant|voice)\b|\b(?:one|1|single) (?:distinct (?:speaker|participant)|voice)\b/i;
export const fits = (n: number, r: Rule) => {
  switch (r.op) {
    case 'eq': return n === r.value;
    case 'lt': return n < r.value;
    case 'lte': return n <= r.value;
    case 'gt': return n > r.value;
    case 'gte': return n >= r.value;
  }
};
export function ruleLabel(r: Rule, scope: Scope) {
  const {label, unit} = metrics[r.field];
  const name = scope === 'overlap' && r.field === 'speakers' ? 'Voices at once' : label;
  const value = isMos(r.field) ? `${r.value}/5` : [r.value, unit].filter(part => part !== '').join(' ');
  return `${name} ${operators[r.op]} ${value}`;
}
export const planLabels = (p: Plan) => [scopes[p.scope], p.speaker && 'Speaker ' + p.speaker,
  p.topic && 'Topic · ' + p.topic, ...p.rules.map(r => ruleLabel(r, p.scope))].filter(Boolean);

export function validatePlan(input: unknown): Plan {
  const p = input as Plan;
  if (!p || !Object.hasOwn(scopes, p.scope) || typeof p.speaker !== 'string' || !/^([A-D])?$/.test(p.speaker)
    || typeof p.topic !== 'string' || p.topic.length > 160 || !Array.isArray(p.rules) || p.rules.length > 2 * Object.keys(metrics).length
    || Object.keys(p).some(k => !['scope','speaker','topic','rules'].includes(k))) throw Error('Unrecognized search filters.');
  for (const r of p.rules) {
    if (!r || !Object.hasOwn(metrics, r.field) || !Object.hasOwn(operators, r.op) || !Number.isFinite(r.value)
      || Object.keys(r).some(k => !['field','op','value'].includes(k))) throw Error('Check the feature, comparison and number in each filter.');
    if (r.field === 'speakers' && (!Number.isInteger(r.value) || r.value < 1 || r.value > 4))
      throw Error('Speaker count must be a whole number from 1 to 4.');
    if (isMos(r.field) && (r.value < 1 || r.value > 5))
      throw Error('Choose a score from 1 to 5.');
  }
  if (p.scope === 'overlap') {
    const counts = p.rules.filter(r => r.field === 'speakers');
    if (counts.length !== 1 || counts[0].op !== 'gte' || counts[0].value < 2 ||
      p.speaker || p.topic || p.rules.some(r => !['speakers','duration'].includes(r.field) && !Object.hasOwn(predictions,r.field)))
      throw Error('For simultaneous speech, choose at least 2, 3 or 4 voices and optional duration or quality filters.');
  }
  if (p.scope === 'excerpt' && p.rules.some(r => r.field === 'gap')) throw Error('Choose conversations or the meeting for between-speaker pauses.');
  if (p.scope === 'laughter' && (p.topic || p.rules.some(r => r.field !== 'duration' && !Object.hasOwn(predictions,r.field))))
    throw Error('For laughter, choose an optional speaker, duration or quality filter.');
  return p;
}

export function relativeRule(field: keyof typeof reference, direction: 'high' | 'low'): Rule {
  const value = reference[field][direction];
  if (value == null) throw Error('The library has no measured cutoff for ' + metrics[field].label.toLowerCase() + '.');
  return {field, op: direction === 'high' ? 'gte' : 'lte', value};
}
export const presets = {
  get lowQuality() { return relativeRule('qualityMos', 'low'); },
  get highQuality() { return relativeRule('qualityMos', 'high'); },
  get quiet() { return relativeRule('level', 'low'); }, get loud() { return relativeRule('level', 'high'); },
  get slow() { return relativeRule('rate', 'low'); }, get fast() { return relativeRule('rate', 'high'); },
  get highPitch() { return relativeRule('pitch', 'high'); }, get lowPitch() { return relativeRule('pitch', 'low'); },
} satisfies Record<string, Rule>;

export const descriptors: [RegExp, keyof typeof presets][] = [
  [/\bslow(?:ly)?\s+(?:speech|speaking|talking)\b/i, 'slow'],
  [/\b(?:fast|quickly)\s+(?:speech|speaking|talking)\b/i, 'fast'],
  [/\b(?:quiet|soft[- ]spoken|low[- ]volume)(?:\s+(?:speech|speaking))?\b/i, 'quiet'],
  [/\b(?:loud|high[- ]volume)(?:\s+(?:speech|speaking))?\b/i, 'loud'],
  [/\blow[- ](?:overall )?quality(?:\s+recordings?(?:\s+conditions)?)?\b/i, 'lowQuality'],
  [/\bhigh[- ](?:overall )?quality(?:\s+recordings?(?:\s+conditions)?)?\b/i, 'highQuality'],
  [/\bhigh[- ]pitch(?:ed)?\b/i, 'highPitch'],
  [/\blow[- ]pitch(?:ed)?\b/i, 'lowPitch'],
];

export function speakerMentioned(id: string, query: string) {
  if (new RegExp('\\b(?:speaker|participant)\\s+' + id + '\\b', 'i').test(query)) return true;
  // An article "a" needs identifying context to refer to the participant.
  return id === 'A'
    ? /\bA(?:['’]s\b|\s+(?:speaks?|speaking|talks?|talking|attended|introduces?|introducing|laughs?|laughing|laughed)\b)|\b(?:by|just|only|from) A\b/.test(query)
    : new RegExp('\\b' + id + '\\b', 'i').test(query);
}

export function readModelPlan(result: unknown, query: string): Plan {
  if (!result || typeof result !== 'object' || !('issue' in result) || typeof result.issue !== 'string')
    throw Error('The parser returned incomplete filters. Try rephrasing or use the panel.');
  const {issue, ...plan} = result as Record<string,unknown> & {issue:string};
  if (issue.trim()) throw Error(issue.slice(0, 240));
  if (typeof plan.speaker === 'string' && /^[A-D]$/.test(plan.speaker) && !speakerMentioned(plan.speaker, query))
    throw Error('The parser picked an unnamed speaker. Rephrase the search or include a speaker label in the query.');
  if (!Array.isArray(plan.rules)) throw Error('The model returned incomplete filters.');
  const topic = typeof plan.topic === 'string' ? plan.topic.trim().toLowerCase() : '';
  const source = query.toLowerCase();
  if (topic && !source.includes(topic))
    throw Error('The discussion topic could not be traced to your query. Rephrase it or use the panel.');
  const delivery = topic ? source.replace(topic, ' ') : source;
  const hasQuantity = /\d|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\w+teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|half|quarter)\b/i.test(delivery);
  const rules = plan.rules.map(rule => {
    if (!rule || typeof rule !== 'object') throw Error('The model returned incomplete filters.');
    if (rule.field === 'pitchRange' && /semitones?/i.test(delivery)) throw Error('Enter pitch range in Hz.');
    if (rule.value === 'high' || rule.value === 'low') {
      if (!Object.hasOwn(reference, rule.field))
        throw Error('Choose a numeric threshold for this measurement in Filters.');
      return relativeRule(rule.field as keyof typeof reference, rule.value);
    }
    if (rule.field !== 'speakers' && !hasQuantity)
      throw Error('The parser supplied a numeric threshold without a quantity in your query.');
    return rule;
  });
  const actorOnly = actingSpeaker.test(query)
    && !soloSpeech.test(query) && !singleVoice.test(query);
  const requested = actorOnly ? rules.filter(r => !(r.field === 'speakers' && r.op === 'eq' && r.value === 1)) : rules;
  if (actorOnly && !topic && !requested.length && plan.scope !== 'laughter')
    throw Error('The parser missed the requested subject or measurement. Rephrase the search or use the panel.');
  return validatePlan({...plan, rules: requested});
}
