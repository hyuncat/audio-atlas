export interface Voice {
  speaker: string;
  before: string;
  during: string;
  after: string;
}
export interface Passage {
  start: number;
  end: number;
  voices: Voice[];
}
export type Tier = 2 | 3 | 4;
export const defaultQuery = 'Overlapping speech';

export function clock(ms: number, precise = false) {
  const cs = Math.floor(Math.max(0, ms) / 10);
  const time = Math.floor(cs / 6000) + ':' + String(Math.floor(cs / 100) % 60).padStart(2, '0');
  return precise ? time + '.' + String(cs % 100).padStart(2, '0') : time;
}

export function search(input: string, tiers: Record<Tier, Passage[]>): Passage[] | null {
  const numbers: Record<string, string> = { one: '1', two: '2', three: '3', four: '4', half: '0.5' };
  let query = input.toLowerCase().trim().replace(/[?!,]/g, ' ').replace(/\.$/, '').replace(/one another/g, 'each other').replace(/\ba (second|millisecond)/g, '1 $1')
    .replace(/\b(one|two|three|four|half)\b/g, word => numbers[word]);
  if (!/overlap|simultaneous|same time|at once|over (?:each|one) (?:other|another)|crosstalk/.test(query)) return null;
  let tier: Tier = 2;
  const count = query.match(/\b(?:at least\s+)?(\d+)\s*(?:speakers?|people|participants?|voices?)\b/);
  if (count) {
    const n = Number(count[1]);
    if (n < 2 || n > 4) return null;
    tier = n as Tier;
    query = query.replace(count[0], ' ');
  }
  const limit = query.match(/\b(at least|over|longer than|more than|under|less than|shorter than|at most)\s+(\d*\.?\d+)\s*(milliseconds?|ms|seconds?|secs?|s)\b/);
  let matches = tiers[tier];
  if (limit) {
    const [, op, value, unit] = limit;
    const bound = Number(value) * (unit.startsWith('m') ? 1 : 1000);
    matches = matches.filter(hit => {
      const length = hit.end - hit.start;
      if (op === 'at least') return length >= bound;
      if (op === 'at most') return length <= bound;
      if (['under', 'less than', 'shorter than'].includes(op)) return length < bound;
      return length > bound;
    });
    query = query.replace(limit[0], ' ');
  }
  // Reject unrecognized constraints rather than returning broader matches.
  const rest = query.replace(/\b(?:overlaps?|overlapped|overlapping|simultaneously|simultaneous|crosstalk|talking|talk|talks|speaking|speak|spoke|speech|at|the|same|time|once|each|other|over|one|another|speaker[s]?|people|voices?|participants?|find|show|me|all|where|when|there|is|are|in|this|meeting|passages?|regions?|moments?|with|of|for|that|lasting|please|who|was|were|happens?|happened|does|occur[s]?|did|they|search|audio|times?|talked|both)\b/g, ' ').trim();
  return rest ? null : matches;
}
