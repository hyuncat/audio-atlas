import assert from 'node:assert/strict';
import test from 'node:test';
import {recordings} from '../../src/data/catalog';
import {execute, textTopicMatches} from '../../src/lib/feature-search';
import {fresh, presets, reference} from '../../src/lib/filter-plan';
import {parseLocal} from '../../src/lib/query-parser';
import {NoiseQuery} from '../../src/lib/noise-query';
import {defaultMeetingQuery, defaultQuery, exampleQueries, initialQuery} from '../../src/lib/search';

test('landing searches respect explicit queries, cleared searches and links into results', () => {
  for (const fallback of [defaultQuery, defaultMeetingQuery]) {
    assert.equal(initialQuery(new URLSearchParams(), fallback), fallback);
    assert.equal(initialQuery(new URLSearchParams('q=Clips+with+laughter'), fallback), 'Clips with laughter');
    for (const saved of ['q=', 'filters={}', 'noise=0.5', 'dataset=ami', 'date=2005-01-01', 'id=ES2002a&at=500']) {
      assert.equal(initialQuery(new URLSearchParams(saved), fallback), '');
    }
  }
  assert.equal(defaultQuery, 'Low quality recording conditions');
  assert.deepEqual(parseLocal(defaultQuery), {...fresh(), rules:[{field:'qualityMos',op:'lte',value:reference.qualityMos.low}]});
  assert.deepEqual(parseLocal(defaultMeetingQuery), {...fresh(), topic:'product'});
});

test('the examples combine a topic with speaking rate and catalog noisiness with pitch', () => {
  assert.deepEqual(exampleQueries, ['Quickly talking about an animal', 'Noisy recordings with high-pitched speech']);
  const fast = parseLocal(exampleQueries[0])!;
  assert.deepEqual(fast, {...fresh(), topic:'animal', rules:[{field:'rate', op:'gte', value:reference.rate.high}]});
  const hits = execute(fast, recordings[0], textTopicMatches('animal'));
  assert.ok(hits.length > 0 && hits.every(hit => hit.measurements!.rate! >= reference.rate.high));
  const noisy = NoiseQuery.noiseRequest(exampleQueries[1], 3)!;
  assert.deepEqual(noisy, {text:'high-pitched speech', threshold:3, direction:'max'});
  assert.deepEqual(parseLocal(noisy.text), {...fresh(), rules:[presets.highPitch]});
});

test('a new topic or slow-speech request produces only its own criteria', () => {
  for (const topic of ['an animal', 'a product']) {
    assert.deepEqual(parseLocal('Clips talking about ' + topic), {...fresh(), topic:topic.split(' ')[1]});
  }
  for (const query of ['Slow speech', 'Slow speaking']) {
    assert.deepEqual(parseLocal(query), {...fresh(), rules:[{field:'rate', op:'lte', value:reference.rate.low}]});
  }
  assert.deepEqual(parseLocal('Clips about slow speech'), {...fresh(), topic:'slow speech'});
});

test('recording and clip searches use the same topic, noise cutoff and event filters', () => {
  for (const noun of ['recording', 'recordings', 'clip', 'clips']) {
    assert.deepEqual(parseLocal(noun), fresh());
    const noisy = NoiseQuery.noiseRequest('Noisy ' + noun + ' talking about a tree', 3)!;
    assert.equal(noisy.threshold, 3);
    assert.equal(noisy.direction, 'max');
    assert.deepEqual(parseLocal(noisy.text), {...fresh(), topic:'tree'});
    assert.deepEqual(parseLocal(noun + ' with laughter'), fresh('laughter'));
    assert.deepEqual(parseLocal(noun + ' with overlapping speech'),
      {...fresh('overlap'), rules:[{field:'speakers', op:'gte', value:2}]});
  }
  assert.deepEqual(parseLocal('clips about field recordings'), {...fresh(), topic:'field recordings'});
});

test('built-in filters select the requested measurements and result scopes', () => {
  assert.deepEqual(parseLocal('High pitched'), {...fresh(), rules:[presets.highPitch]});
  assert.deepEqual(parseLocal('Quiet speaking'), {...fresh(), rules:[presets.quiet]});
  assert.deepEqual(parseLocal('Clips with laughter'), fresh('laughter'));
  assert.deepEqual(parseLocal('Clips talking about an animal'), {...fresh(), topic:'animal'});
  assert.deepEqual(parseLocal('Clips over 5s')?.rules, [{field:'duration',op:'gt',value:5}]);
  assert.deepEqual(parseLocal('Overlap over 1s')?.rules,
    [{field:'speakers',op:'gte',value:2},{field:'duration',op:'gt',value:1}]);
});

test('loud speech and recording quality are independent filters, in either order', () => {
  const expected = {...fresh(), rules:[presets.loud, {field:'qualityMos', op:'gte', value:reference.qualityMos.high}]};
  assert.deepEqual(parseLocal('Loud speaking and high quality recording conditions'), expected);
  assert.deepEqual(parseLocal('High-quality recordings and loud speech'), expected);
  assert.deepEqual(parseLocal('Loud speaking about high quality recording conditions'),
    {...fresh(), topic:'high quality recording conditions', rules:[presets.loud]});
  assert.equal(parseLocal('Loud speaking or high quality recording conditions'), null);
});

test('low and high queries use the cutoff displayed for each measure', () => {
  const measures = {pitch:'pitch', level:'volume', pitchRange:'pitch range',
    levelRange:'volume range', rate:'speaking rate', snr:'estimated SNR', qualityMos:'overall quality'} as const;
  for (const field of Object.keys(measures) as (keyof typeof measures)[]) {
    for (const direction of ['low','high'] as const) {
      const op = direction === 'low' ? 'lte' : 'gte';
      assert.deepEqual(parseLocal(direction + ' ' + measures[field]),
        {...fresh(), rules:[{field, op, value:reference[field][direction]}]});
    }
  }
  assert.deepEqual(parseLocal('clips about low pitch range'), {...fresh(), topic:'low pitch range'});
});

test('a combined search finds timed animal passages that also meet the quiet cutoff', () => {
  const plan = parseLocal('Quiet speaking talking about an animal')!;
  assert.deepEqual(plan, {...fresh(), topic:'animal', rules:[presets.quiet]});
  const scores = textTopicMatches(plan.topic);
  const candidates = execute({...plan, rules:[]}, recordings[0], scores);
  const hits = execute(plan, recordings[0], scores);
  assert.ok(hits.length > 0 && candidates.length > hits.length);
  assert.ok(hits.every(h => h.start < h.end && h.measurements!.level! <= presets.quiet.value));
  assert.ok(hits.some(h => h.voices[0].during.includes('animal fur')));
});
