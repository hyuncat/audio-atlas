import type {Measurements, AlignedMetrics} from './clip-card';
import { fresh, type Plan, type Rule } from './filter-plan';

export interface Voice {
  speaker: string;
  before: string;
  during: string;
  after: string;
}
export interface Passage {
  fullSource?: boolean;
  description?: string;
  start: number;
  end: number;
  voices: Voice[];
}
export interface PassageHit extends Passage {
  topic?: string;
  event?: string;
  measurements?: Measurements;
  aligned?: AlignedMetrics[];
  recordingKey: string;
  id: string;
}
export type Tier = 2 | 3 | 4;
export const laughterAnnotation = '[laughter]';
export const defaultQuery = 'Low quality recording conditions';
export const defaultMeetingQuery = 'Talking about a product';

export const exampleQueries = [
  'Quickly talking about an animal',
  'Noisy recordings with high-pitched speech',
];

// A cleared search (q=), a saved filter, or a link into a meeting has its own state.
export function initialQuery(params: URLSearchParams, fallback: string) {
  return params.size ? params.get('q') ?? '' : fallback;
}

export function clock(ms: number, precise = false) {
  const cs = Math.floor(Math.max(0, ms) / 10);
  const time = Math.floor(cs / 6000) + ':' + String(Math.floor(cs / 100) % 60).padStart(2, '0');
  return precise ? time + '.' + String(cs % 100).padStart(2, '0') : time;
}

function durationRule(query: string) {
  const match = /\b(at least|over|longer than|more than|under|less than|shorter than|at most)\s+(\d*\.?\d+)\s*(milliseconds?|ms|seconds?|secs?|s)\b/.exec(query);
  if (!match) return null;
  const [, comparison, value, unit] = match;
  const ops: Record<string, Rule['op']> = {'at least':'gte','at most':'lte','over':'gt','longer than':'gt','more than':'gt'};
  const rule: Rule = {field:'duration', op:ops[comparison] ?? 'lt', value:Number(value) / (unit.startsWith('m') ? 1000 : 1)};
  return {text:match[0], rule};
}

export function parseLaughter(input: string): Plan | null {
  const plan = fresh('laughter');
  let query = input.trim().replace(/[?!.]+$/, '');
  const named = /\b(?:speaker|participant)\s+([a-d])(?:['’]s)?\b/i.exec(query)
    ?? /\b(?:from|by|did|does) ([A-D])\b/.exec(query)
    ?? /\b([A-D])(?:['’]s\b|(?=\s+(?:laughs|laughed|laughing|chuckles|giggled)\b))/.exec(query);
  if (named) {
    plan.speaker = named[1].toUpperCase();
    query = query.replace(named[0], ' ');
  }
  query = query.toLowerCase();
  const laugh = /\b(?:laughter|laugh(?:s|ing|ed)?|chuckl(?:e|es|ing|ed)|giggl(?:e|es|ing|ed))\b/;
  if (!laugh.test(query)) return null;
  const limit = durationRule(query);
  if (limit) {
    plan.rules.push(limit.rule);
    query = query.replace(limit.text, ' ');
  }
  // Only accept complete event requests here. A subject such as "talking about
  // laughter" and mixed or negated conditions need the ordinary intent parser.
  const rest = query.replace(laugh, ' ').replace(/\b(?:one|a) (?:person|speaker|participant)\b/g, ' ')
    .replace(/\b(?:find|show|play|search|me|for|all|the|a|an|instances?|occurrences?|sounds?|clips?|recordings?|passages?|excerpts?|moments?|where|when|of|with|by|from|there|is|are|was|were|does|did|someone|somebody|people|anyone|lasting|please)\b/g, ' ');
  return rest.trim() ? null : plan;
}

export function parseOverlap(input: string): Plan | null {
  const numbers: Record<string, string> = { one: '1', two: '2', three: '3', four: '4', half: '0.5' };
  let query = input.toLowerCase().trim().replace(/[?!,]/g, ' ').replace(/\.$/, '').replace(/one another/g, 'each other').replace(/\ba (second|millisecond)/g, '1 $1')
    .replace(/\b(one|two|three|four|half)\b/g, word => numbers[word]);
  if (!/overlap|simultaneous|same time|at once|over (?:each|one) (?:other|another)|crosstalk/.test(query)) return null;
  let tier: Tier = 2;
  query = query.replace(/\b(?:across|in) all meetings\b/g, ' ');
  const count = query.match(/\b(?:at least\s+)?(\d+)\s*(?:speakers?|people|participants?|voices?)\b/);
  if (count) {
    const n = Number(count[1]);
    if (n < 2 || n > 4) return null;
    tier = n as Tier;
    query = query.replace(count[0], ' ');
  }
  const limit = durationRule(query);
  const plan = fresh('overlap');
  plan.rules.push({field:'speakers',op:'gte',value:tier});
  if (limit) {
    plan.rules.push(limit.rule);
    query = query.replace(limit.text, ' ');
  }
  // Reject unrecognized constraints rather than returning broader matches.
  const rest = query.replace(/\b(?:overlaps?|overlapped|overlapping|simultaneously|simultaneous|crosstalk|talking|talk|talks|speaking|speak|spoke|speech|at|the|same|time|once|each|other|over|one|another|speaker[s]?|people|voices?|participants?|find|show|me|all|where|when|there|is|are|in|this|meeting|clips?|recordings?|passages?|regions?|moments?|with|of|for|that|lasting|please|who|was|were|happens?|happened|does|occur[s]?|did|they|search|audio|times?|talked|both)\b/g, ' ').trim();
  if (rest) return null;
  return plan;
}
