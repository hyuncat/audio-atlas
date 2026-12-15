import {metrics, operators, readModelPlan, reference, scopes, type Plan} from './filter-plan';

type Generate = (prompt: string, input: string, schema: object) => Promise<unknown>;

const schema = {
  type:'object', additionalProperties:false, required:['scope','speaker','topic','rules','issue'],
  properties:{
    scope:{type:'string', enum:Object.keys(scopes)},
    speaker:{type:'string', enum:['', 'A', 'B', 'C', 'D']},
    topic:{type:'string', maxLength:160},
    rules:{type:'array', items:{type:'object', additionalProperties:false, required:['field','op','value'],
      properties:{field:{type:'string', enum:Object.keys(metrics)}, op:{type:'string', enum:Object.keys(operators)},
        value:{anyOf:[{type:'number'}, {type:'string', enum:['high','low']}]}}}},
    issue:{type:'string'},
  },
};

const catalog = Object.entries(metrics).map(([field, metric]) => {
  const values = Object.hasOwn(reference, field) ? 'number, "high" or "low"' : 'number';
  return `${field} — ${metric.label} (${metric.unit || 'count'}). ${metric.description} Values: ${values}.`;
}).join('\n');

const prompt = `Interpret the entire request as a search over recorded speech. Return a single JSON search plan.
Identify what the user wants to hear discussed and how they want the speech to sound. Use sentence context, including what each adjective or adverb modifies, to infer the appropriate measurement, comparison and value. The user need not name a metric or unit. Combine all independently requested conditions.
For example, a speaker rushing through an explanation requests a high speaking rate. A discussion of rushing through traffic is a topic. A high-pitched voice requests high median pitch; a voice moving between notes requests pitch variation. A quiet voice concerns median volume; an uncomfortable playback level concerns volume comfort.
Available measurements:
${catalog}

Use "high" with gte and "low" with lte for qualitative cutoffs. The application resolves them from the catalog. For explicit quantities use the requested number in the field's unit and preserve strict or inclusive bounds. MOS values are predicted scores from 1 to 5; a higher score is better on each dimension.
Set topic to the subject or communicative act in the user's own words, excluding the delivery instructions and introductory articles. Use an empty topic for unrestricted content. A property mentioned only as a subject contributes no measurement rule.
Default to excerpt. “Clip” and “recording” both request an excerpt, including a complete LibriSpeech utterance. Use conversation for a discussion interval, meeting for a whole meeting, laughter for audible laughter, and overlap for simultaneous voices (speakers gte the requested number, two by default). Set speaker only for an explicitly named participant A/B/C/D. A person performing an action does not imply exclusive speech.
Return an empty rules array for a topic-only search. If a requested condition is ambiguous or cannot be expressed by these filters, explain it briefly in issue. Otherwise issue is empty. Return only JSON matching this schema:
${JSON.stringify(schema)}`;

export async function interpretQuery(query: string, generate: Generate): Promise<Plan> {
  return readModelPlan(await generate(prompt, query, schema), query);
}
