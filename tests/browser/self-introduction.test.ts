import initSqlJs from 'sql.js';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {recordings} from '../../src/data/catalog';
import {execute} from '../../src/lib/feature-search';
import {fresh, planLabels, readModelPlan, reference, type Plan} from '../../src/lib/filter-plan';
import {parseLocal} from '../../src/lib/query-parser';
import {createRanker, topicEncoder} from '../../src/lib/topic-index';
import {readDescriptions, readEmbeddings} from '../../src/lib/embeddings';
const demo = new (await initSqlJs()).Database(readFileSync('src/data/embeddings.sqlite'));
const descriptions = new (await initSqlJs()).Database(readFileSync('src/data/audio_metadata.sqlite'));
readDescriptions(descriptions);
descriptions.close();
const index = readEmbeddings(demo);
demo.close();
const rankTopics = createRanker(index);


const [meeting] = recordings;
const query = 'One speaker introducing themself';
const intro = {...fresh(), topic:'introducing themself'};
const modelPath = 'src/data/topic-model/';
const encode = topicEncoder(JSON.parse(readFileSync(modelPath + 'tokenizer.json', 'utf8')),
  new Int8Array(readFileSync(modelPath + 'potion-2m.i8')));

function search(request: string | Plan) {
  const plan = typeof request === 'string' ? parseLocal(request) : request;
  assert.ok(plan);
  return execute(plan, meeting, plan.topic ? rankTopics(plan.topic, encode) : undefined);
}

test('bare and actor-specific queries highlight each entire introduction once, including overlapping words', () => {
  assert.deepEqual(planLabels(intro), ['Speaker excerpts', 'Topic · introducing themself']);
  const expected = [
    ['B', 72790, 74420, "I'm Laura and I'm the project manager"],
    ['A', 77440, 80870, "Hi I'm David and I'm supposed to be an industrial designer"],
    ['D', 82080, 86500, "And I'm Andrew and I'm uh our marketing expert"],
    ['C', 85990, 88710, "Um I'm Craig and I'm User Interface"],
  ];
  for (const topic of ['introduction', 'introducing themself']) {
    const hits = search({...fresh(), topic});
    assert.deepEqual(hits.map(h => [h.voices[0].speaker, h.start, h.end, h.voices[0].during]), expected, topic);
    assert.ok(hits.every(h => h.voices.length === 1 && !h.voices[0].before && !h.voices[0].after));
  }
  const panel = {...fresh(), topic:'introduction'};
  assert.deepEqual(execute(panel, meeting, rankTopics(panel.topic, encode)), search(intro));
});

test('volume applies to the attributed words only when requested', () => {
  for (const op of ['lt','lte'] as const) {
    const hits = search({...intro, rules:[{field:'level', op, value:reference.level.low}]});
    assert.deepEqual(hits.map(h => [h.start, h.end]), [[77440, 80870]]);
    assert.match(hits[0].description!, /Median volume -58\.54 dBFS/);
  }
});

test('explicit solo speech and manual speaker counts remain strict', () => {
  assert.deepEqual(search({...intro, rules:[{field:'speakers', op:'eq', value:1}]}).map(h => h.voices[0].speaker), ['B']);
  const plan = {...intro, rules:[...intro.rules]};
  plan.rules.push({field:'speakers', op:'eq', value:2});
  assert.deepEqual(execute(plan, meeting, rankTopics(plan.topic, encode)).map(h => h.voices[0].speaker), ['A','D','C']);
});

test('speaker, scope and duration use the returned interval', () => {
  assert.equal(search({...intro, speaker:'A'}).length, 1);
  assert.equal(search({...fresh('conversation'), topic:'self-introductions'}).length, 1);
  assert.equal(search({...fresh('meeting'), topic:'self-introductions'})[0].start, 0);
  const plan = {...intro, rules:[...intro.rules]};
  plan.rules.push({field:'duration',op:'gt',value:1.5});
  assert.ok(execute(plan, meeting, rankTopics(plan.topic, encode)).every(h => h.end - h.start > 1500));
  assert.equal(search('One speaker, low volume').length, 10);
});

test('a new topic uses the same encoder as the precomputed index', () => {
  assert.ok(search({...fresh(), topic:'animal sketches'}).length);
  assert.ok(search('Conversations about animal sketches').some(h => h.description?.includes('drawing animals')));
  assert.equal(search('One speaker talking about healthcare').length, 0);
  assert.ok(search('One speaker talking about a product idea').some(h => h.start === 108960));
  assert.ok(search({...fresh(), topic:'financial planning'}).some(h => h.description?.includes('project budget')));
  assert.ok(search('One speaker discussing introducing a product').some(h => h.start === 108960));
  assert.ok(search('One speaker discussing introducing a product').every(h => !h.voices[0].during.startsWith("I'm ")));
});

test('the model must preserve the requested subject and ground any speaker ID', () => {
  const model = {scope:'excerpt', speaker:'', topic:'', issue:'',
    rules:[{field:'speakers', op:'eq', value:1}]};
  assert.throws(() => readModelPlan({...model, speaker:'A'}, query), /unnamed speaker/);
  assert.throws(() => readModelPlan(model, query), /missed/);
  assert.deepEqual(readModelPlan({...model, topic:'introducing themself'}, query), intro);
  assert.deepEqual(readModelPlan({...model, topic:'introducing themself'}, query + ' despite overlaps'), intro);
});

test('novel topics highlight only the matching words on the speaker track, even across overlap', () => {
  const [coffee] = search('one person talking about a coffee maker');
  assert.deepEqual([coffee.start, coffee.end, coffee.voices], [1050090, 1056510, [{
    speaker:'D', before:'', during:'um do we We were given sort of an example of a coffee machine or something', after:'',
  }]]);
  assert.deepEqual(search('Speaker D discussing a coffee maker'), [coffee]);
  assert.equal(search('Only one voice talking about a coffee maker').length, 0);
  assert.equal(search('meetings about a coffee maker')[0].voices[0].during, coffee.voices[0].during);
  // The cost ceiling shares a long source turn with the sales target. Each has a distinct highlight.
  const [price] = search({...fresh(), topic:'price limit'});
  assert.deepEqual([price.start, price.end, price.voices[0].speaker], [487210, 495000, 'B']);
  assert.equal(price.voices[0].during, "And uh we don't want it to cost any more than uh twelve fifty Euros so fifty percent of the selling price");
  const [sales] = search({...fresh(), topic:'fifty million'});
  assert.equal(sales.voices[0].during, "um and we're aiming to make fifty million Euro");
  assert.equal(search({...fresh(), topic:'waterproof'}).length, 0);
});

test('a new question can replace a topic search without acquiring unrelated acoustic filters', () => {
  assert.deepEqual(parseLocal('Which excerpts have a median pitch higher than 180 Hz?'), {
    ...fresh(), rules:[{field:'pitch', op:'gt', value:180}],
  });
  const question = 'In which meeting did they mention coffee machines?';
  const plan = {...fresh('meeting'), topic:'coffee machines'};
  assert.equal(parseLocal(question), null);
  assert.deepEqual(readModelPlan({...plan, issue:''}, question), plan);
  assert.throws(() => readModelPlan({...plan, issue:'', rules:[
    {field:'level', op:'gte', value:reference.level.high},
  ]}, question), /numeric threshold/);
});
