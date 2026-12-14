import {metrics, operators, readModelPlan, reference, scopes, speakerMentioned, type Plan} from './filter-plan';

type Generate = (prompt: string, input: string, schema?: object) => Promise<unknown>;

const catalog = Object.entries(metrics).map(([field, m]) =>
  field + ' = ' + m.label + (m.unit ? ' (' + m.unit + ')' : '') + '. ' + m.description).join('\n');

const roleInstructions = `Extract search intent from the user's request to find an audio clip. Separate (a) the words or subject matter they want the speaker to express from (b) requirements placed on the audio or delivery. Speaking about a phenomenon requests that phenomenon as subject matter. Speaking in a particular way requests a measured property. The wording and grammatical role determine which. A request may specify either, both, or neither.
Return JSON with exactly these fields:
- topic: an exact substring of the user's request containing the desired subject or communicative act, with its objects. Empty string if the speaker could say anything.
- filters: an array of exact substrings that expressly constrain the sound, timing or number of voices. Empty array if the words may be spoken in any manner. A named speaker, or an unnamed person performing an action, is not a count. Keep each complete acoustic description together.
- speaker: a single explicitly named participant A/B/C/D, otherwise empty string.
- scope: excerpt by default, conversation for a requested discussion interval, meeting for a whole recording, overlap for simultaneous voices.
Do not invent query text. Each substring has only one role. Use nothing but a JSON object.`;
const intentPrompt = `Available audio filters: ${Object.values(metrics).map(m => m.label.toLowerCase()).join(', ')}.
Identify required measurements by meaning before extracting any independent transcript subject.
${roleInstructions}`;

const responseSchema = {
  type:'object', additionalProperties:false, required:['rules','issue'],
  properties:{
    rules:{type:'array', items:{type:'object', additionalProperties:false, required:['field','op','value'],
      properties:{field:{type:'string', enum:Object.keys(metrics)}, op:{type:'string', enum:Object.keys(operators)},
        value:{anyOf:[{type:'number'}, {type:'string', enum:['high','low']}]}}}},
    issue:{type:'string'},
  },
};
const measurementPrompt = `Convert each supplied measurement phrase to one audio filter, in order. Read each whole phrase. Select the single measurement the modifier applies to.
${catalog}
MOS is a mean opinion score from 1 to 5. Only predicted scores are available. Flag requests for listener ratings as unsupported. For high or low recording quality, use qualityMos with the string "high" or "low". Other MOS dimensions require a numeric threshold. A higher MOS always indicates better quality for that dimension. Use level for quiet or loud speech.
The median describes a typical value. Variation describes the spread within the excerpt. For qualitative magnitude, return the string "high" with gte or "low" with lte. The application supplies the reference threshold for ${Object.keys(reference).join(', ')}. For an explicit bound return its number in the field unit and preserve strict or inclusive comparisons. Counts must be numeric. In overlap scope use speakers gte for the minimum simultaneous count (two by default). Use issue for an ambiguous or unsupported condition; otherwise issue is empty. Return JSON matching this schema: ${JSON.stringify(responseSchema)}`;

type Intent = Pick<Plan, 'topic' | 'speaker' | 'scope'> & {filters: string[]};

function readIntent(raw: unknown, query: string): Intent {
  const p = raw as Intent;
  if (!p || !Object.hasOwn(scopes, p.scope) || typeof p.speaker !== 'string' || !/^([A-D])?$/.test(p.speaker)
    || typeof p.topic !== 'string' || p.topic.length > 160 || !Array.isArray(p.filters) || p.filters.length > 20)
    throw Error('Return scope, speaker, topic, and an array of filter phrases.');
  const source = query.toLowerCase();
  const topic = p.topic.trim();
  if (!source.includes(topic.toLowerCase()))
    throw Error('Copy the transcript subject exactly from the request.');
  const filters = p.filters.map(phrase => {
    if (typeof phrase !== 'string' || !phrase.trim() || !source.includes(phrase.trim().toLowerCase()))
      throw Error('Copy each measurement phrase exactly from the request.');
    return phrase.trim();
  });
  // Reserve longer quotes first so a subject mentioned twice can also describe the delivery.
  const phrases = [...filters, topic].filter(Boolean).sort((a, b) => b.length - a.length);
  let remaining = source;
  for (const phrase of phrases) {
    const quote = phrase.toLowerCase();
    if (!remaining.includes(quote))
      throw Error('The same words were assigned to multiple criteria. Rephrase the subject or the measurement.');
    remaining = remaining.replace(quote, '\u0000');
  }
  // A query without a participant ID always searches all speakers.
  const speaker = ['A','B','C','D'].some(id => speakerMentioned(id, query)) ? p.speaker : '';
  return {scope:p.scope, speaker, topic, filters};
}

export async function interpretQuery(query: string, generate: Generate): Promise<Plan> {
  const laughterHint = /\b(?:laugh\w*|chuckl\w*|giggl\w*|crack(?:ing|s|ed)? up|in stitches)\b/i.test(query)
    ? '\nUse scope "laughter" for audible laughter or chuckles, with an empty topic and optional speaker or duration. Discussing laughter is a transcript subject.' : '';
  const raw = await generate(intentPrompt + laughterHint, query);
  let intent: Intent;
  try {
    intent = readIntent(raw, query);
  } catch {
    // If catalog terminology leaks into the evidence, ask for the original spans without field names.
    intent = readIntent(await generate(roleInstructions + laughterHint, query), query);
  }
  const {filters, ...selection} = intent;
  let rules: unknown[] = [];
  if (filters.length) {
    const schema = {...responseSchema, properties:{...responseSchema.properties, rules:{
      ...responseSchema.properties.rules, minItems:filters.length, maxItems:filters.length,
    }}};
    const result = await generate(measurementPrompt, JSON.stringify({scope:intent.scope, phrases:filters}), schema);
    const parsed = result as {rules: Record<string,unknown>[]; issue: string};
    if (!parsed || typeof parsed.issue !== 'string') throw Error('The parser returned incomplete measurements.');
    if (parsed.issue.trim()) throw Error(parsed.issue.slice(0,240));
    if (!Array.isArray(parsed.rules) || parsed.rules.length !== filters.length)
      throw Error('The parser could not match every measurement to a filter. Rephrase the search or use Filters.');
    rules = parsed.rules.map((rule, i) => ({...rule, phrase:filters[i]}));
  }
  return readModelPlan({...selection, rules, issue:''}, query);
}
