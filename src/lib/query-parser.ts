import { fresh, descriptors, presets, actingSpeaker, soloSpeech, singleVoice, relativeRule, validatePlan, type MosMetric, type Plan, type Rule } from './filter-plan';
import { interpretQuery } from './model-query';
import { parseLaughter, parseOverlap } from './search';

const ratings: Record<string, MosMetric> = {
  quality:'qualityMos', noisiness:'rawMos', discontinuity:'discontinuityMos',
  coloration:'colorationMos', loudness:'loudnessMos', continuity:'discontinuityMos',
  'natural tone':'colorationMos', 'volume comfort':'loudnessMos',
};
const ratingExpression = /\b(?:(human|predicted|nisqa)\s+)?(?:(?:overall |speech )?(quality|noisiness|(?:dis)?continuity|colou?ration|natural tone|loudness|volume comfort)(?: (?:mos|score))?|mos)\s*(at least|at most|over|above|under|below|(?:higher|greater|more|lower|less) than|>=|<=|≥|≤|>|<|=|equal to)\s*(-?\d*\.?\d+)(?:\s*mos\b)?(?:\s+and\b)?/g;

// Offline fallback accepts complete filter expressions and explicitly introduced subjects.
export function parseLocal(text: string): Plan | null {
  const laughter = parseLaughter(text);
  if (laughter) return laughter;
  if (/^(?:(?:find|show|play)\s+(?:me\s+)?)?(?:speaker\s+|participant\s+)?[a-d][?.!]?$/i.test(text.trim()))
    throw Error('Include a result type in your search, such as “clips with speaker A”.');
  const overlap = parseOverlap(text);
  if (overlap) return overlap;
  const p = fresh();
  let rest = text.toLowerCase().trim().replace(/[?,.!]+$/g,'').replace(/[,]/g,' ');
  rest = rest.replace(/\b(?:despite (?:any )?overlaps?|overlaps? allowed|even (?:if|when) (?:others?|another (?:person|speaker)|someone else) (?:speaks?|overlaps?|talks? over them))\b/g, ' ');
  if (singleVoice.test(rest) || soloSpeech.test(rest)) {
    p.rules.push({field:'speakers', op:'eq', value:1});
    rest = rest.replace(singleVoice, ' ').replace(soloSpeech, ' ');
  }
  rest = rest.replace(actingSpeaker, ' ');
  // Parse a trailing subject before looking for feature words inside it.
  const subject = /\b(?:about|discuss(?:ing|es)?)\s+(?:(?:a|an|the)\s+)?(.+)$/.exec(rest);
  if (subject) {
    const words = subject[1].trim();
    if (!/^[\p{L}\p{N}][\p{L}\p{N}\s'-]*$/u.test(words) || words.length > 160 ||
      /\b(and|or|with|without|but|where|whose|who|that|under|over|below|above|only|at least|at most)\b/.test(words)) return null;
    p.topic = words;
    rest = rest.slice(0, subject.index);
  }
  rest = rest.replace(/\b(one|single|two|three|four|\d+)\s+(?:distinct\s+)?(?:speakers?|voices?)\b/g, (_, n) => {
    const names = ['','one','two','three','four'];
    p.rules.push({field:'speakers',op:'eq',value:n === 'single' ? 1 : names.includes(n) ? names.indexOf(n) : Number(n)});
    return ' ';
  });
  // Match compound measures before "low pitch" or "high volume" can consume their prefix.
  const relativeFields = {
    'pitch range':'pitchRange', 'volume range':'levelRange', 'speaking rate':'rate',
    'median pitch':'pitch', 'median volume':'level', 'snr':'snr', 'estimated snr':'snr',
  } as const;
  rest = rest.replace(/\b(low|high)[- ](pitch range|volume range|speaking rate|median pitch|median volume|(?:estimated )?snr)\b/g,
    (_, direction: 'low' | 'high', measure: keyof typeof relativeFields) => {
      p.rules.push(relativeRule(relativeFields[measure], direction));
      return ' ';
    });
  for (const [pattern,preset] of descriptors) {
    rest = rest.replace(pattern, () => { p.rules.push({...presets[preset]}); return ' '; });
  }
  if (subject) rest = rest.replace(/\b(?:talk(?:s|ing)?|speak(?:s|ing)?)\s*$/, ' ');
  rest = rest.replace(/\b(?:speaker|participant) ([a-d])\b/g, (_, id) => {
    if (p.speaker && p.speaker !== id.toUpperCase()) return _;
    p.speaker = id.toUpperCase(); return ' ';
  });
  const comparisons: Record<string,Rule['op']> = {'at least':'gte','at most':'lte',
    '>=':'gte','≤':'lte','<=':'lte','≥':'gte','>':'gt','<':'lt','=':'eq','equal to':'eq',
    'over':'gt','above':'gt','higher than':'gt','greater than':'gt','more than':'gt',
    'under':'lt','below':'lt','lower than':'lt','less than':'lt'};
  rest = rest.replace(ratingExpression, (phrase, source, name, op, value) => {
    if (source === 'human') throw Error('Only model predictions are available for speech quality.');
    const field = ratings[(name || 'quality').replace('colour','color')];
    p.rules.push({field, op:comparisons[op], value:Number(value)});
    return ' ';
  });
  rest = rest.replace(/\b(pitch|volume|level) (?:range|variation)\s*(at least|at most|over|above|under|below|(?:higher|greater|more|lower|less) than|>=|<=|≥|≤|>|<|=|equal to)\s*(\d+(?:\.\d+)?)\s*(hz|db|semitones?)\b/g,
    (_, name, op, value, unit) => {
      if (unit !== (name === 'pitch' ? 'hz' : 'db')) throw Error('Use Hz for pitch range and dB for volume range.');
      p.rules.push({field:name === 'pitch' ? 'pitchRange' : 'levelRange',op:comparisons[op],value:Number(value)});
      return ' ';
    });
  const fields: Record<string,Rule['field']> = {hz:'pitch',dbfs:'level',wpm:'rate'};
  rest = rest.replace(/\b(?:(?:median )?(?:pitch|volume|level|rate) )?(at least|at most|over|above|under|below|(?:higher|greater|more|lower|less) than) (-?\d+(?:\.\d+)?)\s*(hz|dbfs|wpm)\b/g,
    (_, op, value, unit) => { p.rules.push({field:fields[unit],op:comparisons[op],value:Number(value)}); return ' '; });
  rest = rest.replace(/\b(?:duration )?(at least|at most|over|under|longer than|shorter than|more than|less than) (\d*\.?\d+)\s*(milliseconds?|ms|seconds?|secs?|s)\b/g,
    (_, op, value, unit) => {
      p.rules.push({field:'duration', op:comparisons[op] ?? (op === 'longer than' ? 'gt' : 'lt'),
        value:Number(value) / (unit.startsWith('m') ? 1000 : 1)});
      return ' ';
    });
  const scope = rest.match(/\b(?:all\s+)?(?:(?:full|whole)\s+)?(clips?|recordings?|excerpts?|passages?|conversations?|discussions?|meetings?)\b/);
  if (scope) {
    p.scope = scope[1].startsWith('meeting') ? 'meeting' : /^(conversation|discussion)/.test(scope[1]) ? 'conversation' : 'excerpt';
    rest = rest.replace(scope[0],' ');
  }
  if (scope) rest = rest.replace(/^\s*(?:which|what)\b\s*(?:have|has|had|contain|include|feature|are|is)?\b/i, ' ');
  // Only search instructions and connectors may remain after a complete built-in match.
  rest = rest.trim().replace(/\s+/g, ' ')
    .replace(/^(?:(?:find|show|play|return)(?: me)?(?: |$)|(?:all |the )?(?:passages?|excerpts?) (?:of |where |with )?|(?:someone|somebody|a person) (?:who )?)/, '')
    .replace(/^(?:(?:with|where|who|of|at|a|an|the|speaking|speech|audio)\b\s*)+/, '')
    .replace(/(?:^|\s)(?:at|with|and|please)$/, '').trim();
  if (p.speaker && !p.rules.length && !scope && !p.topic && !rest)
    throw Error('Include a result type in your search, such as “clips with speaker A”.');
  if (rest || !(p.rules.length || scope || p.speaker || p.topic)) return null;
  return validatePlan(p);
}

export class ModelUnavailable extends Error {
  constructor() { super('The model parser is unavailable. Use the filter panel or try a suggested query.'); }
}

async function post(endpoint: string, body: object, signal: AbortSignal) {
  let res: Response;
  try {
    res = await fetch(endpoint, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal});
  } catch (error) {
    if (signal.aborted) throw error;
    throw new ModelUnavailable();
  }
  if (res.status === 404 || res.status === 429 || res.status >= 500 || !res.headers.get('content-type')?.includes('application/json'))
    throw new ModelUnavailable();
  const result = await res.json();
  if (!res.ok || result.error) throw Error(String(result.error || 'The parser could not read the query.').slice(0,240));
  return result;
}

async function parseRemote(text: string, signal: AbortSignal): Promise<Plan> {
  if (!import.meta.env.DEV) {
    const plan = await post(import.meta.env.PUBLIC_QUERY_ENDPOINT || '/api/parse-query', {query:text}, signal);
    return validatePlan(plan);
  }
  return interpretQuery(text, async (prompt, input, schema) => {
    const result = await post('/__ollama/chat', {
      model:import.meta.env.PUBLIC_OLLAMA_MODEL || 'llama3.1:8b', format:schema, stream:false,
      options:{temperature:0,num_predict:320},
      messages:[{role:'system',content:prompt},{role:'user',content:input}],
    }, signal);
    try { return JSON.parse(result.message.content); }
    catch { throw Error('The parser returned incomplete filters. Try again or use the panel.'); }
  });
}

export async function parseQuery(text: string, signal: AbortSignal) {
  const laughter = parseLaughter(text);
  if (laughter) return {plan:laughter, source:'Built-in filters'};
  try {
    return {plan: await parseRemote(text, signal), source: 'Model filters'};
  } catch (error) {
    if (!(error instanceof ModelUnavailable)) throw error;
    const plan = parseLocal(text);
    if (!plan) throw error;
    return {plan, source: 'Built-in filters'};
  }
}
