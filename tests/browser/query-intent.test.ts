import assert from 'node:assert/strict';
import test from 'node:test';
import {recordings} from '../../src/data/catalog';
import {execute} from '../../src/lib/feature-search';
import {fresh, metrics, reference} from '../../src/lib/filter-plan';
import {interpretQuery} from '../../src/lib/model-query';
import {ModelUnavailable, parseLocal, parseQuery} from '../../src/lib/query-parser';
import worker from '../../worker/parse-query.js';

const query = 'speaking with high pitch variation';
const range = {field:'pitchRange', op:'gte', value:reference.pitchRange.high};
const onlyRange = {...fresh(), rules:[range]};
const modelRange = {...fresh(), rules:[{...range, value:'high'}], issue:''};

test('the model sees the whole query and filter catalog in one structured request', async t => {
  const fetchModel = t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.messages[1].content, query);
    for (const metric of Object.values(metrics)) assert.ok(body.messages[0].content.includes(metric.label));
    assert.deepEqual(body.format.properties.rules.items.required, ['field', 'op', 'value']);
    return Response.json({message:{content:JSON.stringify(modelRange)}});
  });
  const {plan, source} = await parseQuery(query, new AbortController().signal);
  assert.equal(fetchModel.mock.callCount(), 1);
  assert.equal(source, 'Model filters');
  assert.deepEqual(plan, onlyRange);
  const hits = execute(plan, recordings[0]);
  assert.equal(hits.length, 7);
  assert.ok(hits.every(hit => hit.description?.includes('Pitch range') && hit.description.includes('Hz')));
});

test('contextual rules use the catalog cutoffs across metrics and retain explicit numeric bounds', async () => {
  const text = 'Tell me about a product quickly in a high-pitched voice for under 5 seconds';
  const selected = {...fresh(), topic:'product', issue:'', rules:[
    {field:'rate', op:'gte', value:'high'}, {field:'pitch', op:'gte', value:'high'}, {field:'duration', op:'lt', value:5},
  ]};
  assert.deepEqual(await interpretQuery(text, async (_prompt, input) => {
    assert.equal(input, text);
    return selected;
  }), {...fresh(), topic:'product', rules:[
    {field:'rate', op:'gte', value:reference.rate.high}, {field:'pitch', op:'gte', value:reference.pitch.high},
    {field:'duration', op:'lt', value:5},
  ]});
  for (const field of Object.keys(reference) as (keyof typeof reference)[]) {
    const plan = await interpretQuery('a request for a low measurement', async () =>
      ({...fresh(), issue:'', rules:[{field, op:'lte', value:'low'}]}));
    assert.deepEqual(plan.rules, [{field, op:'lte', value:reference[field].low}]);
  }
});

test('a subject can discuss delivery without acquiring a measurement', async () => {
  const topic = 'how quickly a product sells';
  const plan = {...fresh(), topic};
  assert.deepEqual(await interpretQuery('talking about ' + topic, async () => ({...plan, issue:''})), plan);
});

test('unsupported conditions, unknown fields, and invented numeric cutoffs are rejected', async () => {
  await assert.rejects(interpretQuery(query, async () => ({...fresh(), issue:'Choose a measurable property.'})), /measurable property/);
  await assert.rejects(interpretQuery(query, async () => ({...fresh(), issue:'', rules:[{field:'tempo', op:'gte', value:'high'}]})), /measurement/);
  await assert.rejects(interpretQuery(query, async () => ({...fresh(), issue:'', rules:[{...range, value:25}]})), /numeric threshold/);
});

test('offline examples use the same plans when the parser is unavailable or its quota is exhausted', async t => {
  let status = 503;
  t.mock.method(globalThis, 'fetch', async () => Response.json({error:'Parser unavailable'}, {status}));
  const signal = new AbortController().signal;
  assert.deepEqual((await parseQuery('One speaker, low volume', signal)).plan, parseLocal('One speaker, low volume'));
  await assert.rejects(parseQuery(query, signal), ModelUnavailable);
  status = 429;
  assert.deepEqual((await parseQuery('Quickly talking about an animal', signal)).plan,
    {...fresh(), topic:'animal', rules:[{field:'rate', op:'gte', value:reference.rate.high}]});
  await assert.rejects(parseQuery(query, signal), ModelUnavailable);
});

test('the hosted endpoint returns the same normalized plan as the local parser', async () => {
  const request = new Request('https://example.test/api/parse-query', {method:'POST', body:JSON.stringify({query})});
  const response = await worker.fetch(request, {AI:{run:async () => ({response:JSON.stringify(modelRange)})}});
  assert.deepEqual(await response.json(), onlyRange);
});

test('model and built-in filters agree on qualitative recording quality', async () => {
  for (const quality of ['high', 'low']) {
    const text = 'Loud speaking and ' + quality + ' quality recording conditions';
    const plan = await interpretQuery(text, async () => ({...fresh(), issue:'', rules:[
      {field:'level', op:'gte', value:'high'}, {field:'qualityMos', op:quality === 'high' ? 'gte' : 'lte', value:quality},
    ]}));
    assert.deepEqual(plan, parseLocal(text));
  }
});

test('local model separates delivery, discussed properties, and mixed requests', {skip:!process.env.TEST_OLLAMA_URL}, async t => {
  const fetchLocal = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (_url, options) => fetchLocal(process.env.TEST_OLLAMA_URL!, options));
  const cases = [
    [query, onlyRange],
    ['speaking with a large variation in pitch', onlyRange],
    ['talking about high pitch variation', {...fresh(), topic:'high pitch variation'}],
    ['Discussing loudness in a quiet voice', {...fresh(), topic:'loudness', rules:[{field:'level', op:'lte', value:reference.level.low}]}],
    ['clips where the voice stays on almost the same note', {...fresh(), rules:[{field:'pitchRange', op:'lte', value:reference.pitchRange.low}]}],
    ['One speaker introducing themself', {...fresh(), topic:'introducing themself'}],
    ['Speaker B with pitch above 180 Hz', {...fresh(), speaker:'B', rules:[{field:'pitch', op:'gt', value:180}]}],
    ['Quickly talking about a product', {...fresh(), topic:'product', rules:[{field:'rate', op:'gte', value:reference.rate.high}]}],
    ['Someone speaking at a leisurely pace', {...fresh(), rules:[{field:'rate', op:'lte', value:reference.rate.low}]}],
    ['A high pitched voice', {...fresh(), rules:[{field:'pitch', op:'gte', value:reference.pitch.high}]}],
    ['Talking about how quickly a product sells', {...fresh(), topic:'how quickly a product sells'}],
  ] as const;
  for (const [text, expected] of cases) {
    await t.test(text, async () => {
      assert.deepEqual((await parseQuery(text, AbortSignal.timeout(120000))).plan, expected);
    });
  }
});
