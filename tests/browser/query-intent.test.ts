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
const selection = {scope:'excerpt', speaker:'', topic:'', filters:['high pitch variation']};
const measurements = {rules:[{field:'pitchRange', op:'gte', value:'high'}], issue:''};

test('typed text uses the model and high variation executes against measured Hz', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body.messages[1].content);
    if (calls.length === 1) {
      for (const m of Object.values(metrics)) assert.ok(body.messages[0].content.toLowerCase().includes(m.label.toLowerCase()));
    }
    return Response.json({message:{content:JSON.stringify(calls.length === 1 ? selection : measurements)}});
  });
  const {plan, source} = await parseQuery(query, new AbortController().signal);
  assert.equal(source, 'Model filters');
  assert.deepEqual(plan, onlyRange);
  assert.equal(calls[0], query);
  assert.deepEqual(JSON.parse(calls[1]).phrases, ['high pitch variation']);
  const hits = execute(plan, recordings[0]);
  assert.equal(hits.length, 13);
  assert.ok(hits.every(hit => hit.description?.includes('Pitch range') && hit.description.includes('Hz')));
  assert.equal(parseLocal(query), null);
});

test('a discussed measurement stays in the topic, and mixed searches compile only their delivery clause', async () => {
  const topic = 'high pitch variation';
  const subject = {...selection, topic, filters:[]};
  let calls = 0;
  const plan = await interpretQuery('talking about ' + topic, async () => { calls++; return subject; });
  assert.deepEqual(plan, {...fresh(), topic});
  assert.equal(calls, 1);

  const mixed = 'Discussing high pitch variation in a hushed voice';
  const result = await interpretQuery(mixed, async (_prompt, input) => {
    if (input === mixed) return {...subject, filters:['in a hushed voice']};
    assert.deepEqual(JSON.parse(input).phrases, ['in a hushed voice']);
    return {issue:'', rules:[{field:'level', op:'lte', value:'low'}]};
  });
  assert.deepEqual(result, {...fresh(), topic, rules:[{field:'level', op:'lte', value:reference.level.low}]});
});

test('unsupported measurements and conflicting source assignments do not silently become a topic', async () => {
  await assert.rejects(interpretQuery(query, async () => ({...selection, topic:'high pitch variation'})), /same words/);
  await assert.rejects(interpretQuery(query, async (_p, input) => input === query ? selection :
    {issue:'Choose a measurable property.', rules:[]}), /measurable property/);
  await assert.rejects(interpretQuery(query, async (_p, input) => input === query ? selection :
    {issue:'', rules:[{field:'pitchRange', op:'gte', value:25}]}), /numeric threshold/);
});

test('static fallback handles an unavailable parser and an exhausted Worker quota', async t => {
  let status = 503;
  t.mock.method(globalThis, 'fetch', async () => Response.json({error:'Parser unavailable'}, {status}));
  const signal = new AbortController().signal;
  assert.deepEqual((await parseQuery('One speaker, low volume', signal)).plan, parseLocal('One speaker, low volume'));
  await assert.rejects(parseQuery(query, signal), ModelUnavailable);
  status = 429;
  await assert.rejects(parseQuery(query, signal), ModelUnavailable);
});

test('the hosted endpoint returns the same normalized plan as the local parser', async () => {
  const outputs = [selection, measurements];
  const request = new Request('https://example.test/api/parse-query', {method:'POST', body:JSON.stringify({query})});
  const response = await worker.fetch(request, {AI:{run:async () => ({response:JSON.stringify(outputs.shift())})}});
  assert.deepEqual(await response.json(), onlyRange);
  assert.equal(outputs.length, 0);
});

test('model and built-in filters agree on qualitative recording quality', async () => {
  for (const quality of ['high', 'low']) {
    const text = 'Loud speaking and ' + quality + ' quality recording conditions';
    const plan = await interpretQuery(text, async (_prompt, input) => input === text
      ? {...selection, filters:['Loud speaking', quality + ' quality recording conditions']}
      : {issue:'', rules:[{field:'level', op:'gte', value:'high'},
          {field:'qualityMos', op:quality === 'high' ? 'gte' : 'lte', value:quality}]});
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
  ] as const;
  for (const [text, expected] of cases) {
    await t.test(text, async () => {
      assert.deepEqual((await parseQuery(text, AbortSignal.timeout(120000))).plan, expected);
    });
  }
});
