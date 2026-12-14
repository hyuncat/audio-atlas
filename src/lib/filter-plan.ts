import reference from '../data/feature-reference.json';
export const scopes = { excerpt: 'Speaker excerpts', conversation: 'Conversations', meeting: 'Whole meeting', overlap: 'Simultaneous speech', laughter: 'Laughter' };
export const predictions = {
  qualityMos: {label:'Overall quality', unit:'MOS', description:'Predicted overall listening quality. Higher is better.'},
  rawMos: {label:'Noisiness', unit:'MOS', description:'Higher means less noise. The separate 0–1 noise score runs in the opposite direction.'},
  discontinuityMos: {label:'Discontinuity', unit:'MOS', description:'Higher means smoother audio with fewer perceived breaks or dropouts.'},
  colorationMos: {label:'Coloration', unit:'MOS', description:'Higher means less alteration of the sound, such as muffling or tinny speech.'},
  loudnessMos: {label:'Loudness', unit:'MOS', description:'Higher means a more suitable listening level. Use median volume for loud or quiet speech.'},
};
export type MosMetric = keyof typeof predictions;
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
export const ruleLabel = (r: Rule, scope: Scope) =>
  [(scope === 'overlap' && r.field === 'speakers') ? 'Voices at once' : metrics[r.field].label,
    operators[r.op], r.value, isMos(r.field) ? 'out of 5' : metrics[r.field].unit].filter(x => x !== '').join(' ');
export const planLabels = (p: Plan) => [scopes[p.scope], p.speaker && 'Speaker ' + p.speaker,
  p.topic && 'Topic · ' + p.topic, ...p.rules.map(r => ruleLabel(r, p.scope))].filter(Boolean);

export function validatePlan(input: unknown): Plan {
  const p = input as Plan;
  if (!p || !Object.hasOwn(scopes, p.scope) || typeof p.speaker !== 'string' || !/^([A-D])?$/.test(p.speaker)
    || typeof p.topic !== 'string' || p.topic.length > 160 || !Array.isArray(p.rules) || p.rules.length > 20
    || Object.keys(p).some(k => !['scope','speaker','topic','rules'].includes(k))) throw Error('Unrecognized search filters.');
  for (const r of p.rules) {
    if (!r || !Object.hasOwn(metrics, r.field) || !Object.hasOwn(operators, r.op) || !Number.isFinite(r.value)
      || Object.keys(r).some(k => !['field','op','value'].includes(k))) throw Error('Check the feature, comparison and number in each filter.');
    if (r.field === 'speakers' && (!Number.isInteger(r.value) || r.value < 1 || r.value > 4))
      throw Error('Speaker count must be a whole number from 1 to 4.');
    if (isMos(r.field) && (r.value < 1 || r.value > 5))
      throw Error('Choose a mean opinion score (MOS) from 1 to 5.');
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

export { reference };
export const presets = {
  lowQuality: {field: 'qualityMos', op: 'lt', value: 3},
  highQuality: {field: 'qualityMos', op: 'gte', value: 4},
  quiet: {field: 'level', op: 'lte', value: reference.level.low}, loud: {field: 'level', op: 'gte', value: reference.level.high},
  highPitch: {field: 'pitch', op: 'gte', value: reference.pitch.high}, lowPitch: {field: 'pitch', op: 'lte', value: reference.pitch.low},
} satisfies Record<string, Rule>;

export const descriptors: [RegExp, Rule][] = [
  [/\b(?:quiet|soft[- ]spoken|low[- ]volume)(?:\s+(?:speech|speaking))?\b/i, presets.quiet],
  [/\b(?:loud|high[- ]volume)(?:\s+(?:speech|speaking))?\b/i, presets.loud],
  [/\blow[- ]quality(?:\s+recordings?(?:\s+conditions)?)?\b/i, presets.lowQuality],
  [/\bhigh[- ]quality(?:\s+recordings?(?:\s+conditions)?)?\b/i, presets.highQuality],
  [/\bhigh[- ]pitch(?:ed)?\b/i, presets.highPitch],
  [/\blow[- ]pitch(?:ed)?\b/i, presets.lowPitch],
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
    throw Error('The parser picked an unnamed speaker. Rephrase the query or choose a speaker in Filters.');
  if (!Array.isArray(plan.rules)) throw Error('The model returned incomplete filters.');
  const topic = typeof plan.topic === 'string' ? plan.topic.trim().toLowerCase() : '';
  const source = query.toLowerCase();
  if (topic && !source.includes(topic))
    throw Error('The discussion topic could not be traced to your query. Rephrase it or use the panel.');
  const rules = plan.rules.filter(rule => {
    const phrase = typeof rule?.phrase === 'string' ? rule.phrase.trim().toLowerCase() : '';
    // Words used only inside the discussion subject provide no separate measurement evidence.
    return !topic || !phrase || !topic.includes(phrase) || source.replace(topic, '\u0000').includes(phrase);
  }).map(rule => {
    if (!rule || typeof rule.phrase !== 'string' || !rule.phrase.trim() || !source.includes(rule.phrase.trim().toLowerCase()))
      throw Error('A filter could not be traced to your query. Rephrase it or use the panel.');
    const {phrase, ...numeric} = rule;
    if (numeric.field === 'speakers' && !/\b(\d+|one|two|three|four|single|solo|both|multiple|overlap(?:ping)?|simultaneous(?:ly)?)\b/i.test(phrase))
      throw Error('The speaker count is unclear. Choose the count in the filter panel.');
    // Only use a number verbatim when its unit matches the measured feature.
    // A relative threshold or an alternative unit needs a conversion.
    const units: Partial<Record<Metric, RegExp>> = {
      pitch:/(-?\d+(?:\.\d+)?)\s*Hz\b/i, level:/(-?\d+(?:\.\d+)?)\s*dBFS\b/i,
      rate:/(\d+(?:\.\d+)?)\s*(?:WPM|words per minute)\b/i,
      snr:/(-?\d+(?:\.\d+)?)\s*dB\b/i, pitchRange:/(\d+(?:\.\d+)?)\s*Hz\b/i,
      levelRange:/(\d+(?:\.\d+)?)\s*dB\b/i,
    };
    if (numeric.field === 'pitchRange' && /semitones?/i.test(phrase))
      throw Error('Enter pitch range in Hz.');
    const literal = units[numeric.field as Metric]?.exec(phrase);
    if (literal) numeric.value = Number(literal[1]);
    if (numeric.value === 'high' || numeric.value === 'low') {
      if (numeric.field === 'qualityMos')
        return {...(numeric.value === 'high' ? presets.highQuality : presets.lowQuality)};
      if (!Object.hasOwn(reference, numeric.field))
        throw Error('Choose a numeric threshold for this measurement in Filters.');
      const cutoff = reference[numeric.field as keyof typeof reference];
      return {field: numeric.field, op: numeric.value === 'high' ? 'gte' : 'lte', value: cutoff[numeric.value as 'high' | 'low']};
    }
    if (numeric.field !== 'speakers' && !/\d|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\w+teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|half|quarter)\b/i.test(phrase))
      throw Error('The parser supplied a numeric threshold without a quantity in your query.');
    if (numeric.field !== 'speakers' || plan.scope !== 'overlap') {
      if (/\b(at least|no less than|or (?:more|higher))\b/i.test(phrase)) numeric.op = 'gte';
      else if (/\b(at most|no more than|or (?:less|lower))\b/i.test(phrase)) numeric.op = 'lte';
      else if (/\b(above|over|higher than|more than|greater than|longer than)\b/i.test(phrase)) numeric.op = 'gt';
      else if (/\b(below|under|lower than|less than|shorter than)\b/i.test(phrase)) numeric.op = 'lt';
    }
    return numeric;
  });
  const actorOnly = actingSpeaker.test(query)
    && !soloSpeech.test(query) && !singleVoice.test(query);
  const requested = actorOnly ? rules.filter(r => !(r.field === 'speakers' && r.op === 'eq' && r.value === 1)) : rules;
  if (actorOnly && !topic && !requested.length && plan.scope !== 'laughter')
    throw Error('The parser missed the requested subject or measurement. Rephrase the search or use the panel.');
  return validatePlan({...plan, rules: requested});
}
