import assert from 'node:assert/strict';
import test from 'node:test';
import {recordings} from '../../src/data/catalog';
import {execute, textTopicMatches} from '../../src/lib/feature-search';
import {fresh, presets} from '../../src/lib/filter-plan';
import {parseLocal} from '../../src/lib/query-parser';
import {defaultMeetingQuery, defaultQuery, initialQuery} from '../../src/lib/search';

test('landing searches respect explicit queries, cleared searches and links into results', () => {
  for (const fallback of [defaultQuery, defaultMeetingQuery]) {
    assert.equal(initialQuery(new URLSearchParams(), fallback), fallback);
    assert.equal(initialQuery(new URLSearchParams('q=Clips+with+laughter'), fallback), 'Clips with laughter');
    for (const saved of ['q=', 'filters={}', 'noise=0.5', 'dataset=ami', 'date=2005-01-01', 'id=ES2002a&at=500']) {
      assert.equal(initialQuery(new URLSearchParams(saved), fallback), '');
    }
  }
  assert.equal(defaultQuery, 'Low quality recording conditions');
  assert.deepEqual(parseLocal(defaultQuery), {...fresh(), rules:[{field:'qualityMos',op:'lt',value:3}]});
  assert.deepEqual(parseLocal(defaultMeetingQuery), {...fresh(), topic:'product'});
});

test('plain-language examples use built-in filters and quiet speech has no speaker count', () => {
  assert.deepEqual(parseLocal('Quiet speaking'), {...fresh(), rules:[presets.quiet]});
  assert.deepEqual(parseLocal('Clips with laughter'), fresh('laughter'));
  assert.deepEqual(parseLocal('Clips talking about an animal'), {...fresh(), topic:'animal'});
  assert.deepEqual(parseLocal('Clips over 5s')?.rules, [{field:'duration',op:'gt',value:5}]);
  assert.deepEqual(parseLocal('Overlap over 1s')?.rules,
    [{field:'speakers',op:'gte',value:2},{field:'duration',op:'gt',value:1}]);
});

test('loud speech and recording quality are independent filters, in either order', () => {
  const expected = {...fresh(), rules:[presets.loud, {field:'qualityMos', op:'gte', value:4}]};
  assert.deepEqual(parseLocal('Loud speaking and high quality recording conditions'), expected);
  assert.deepEqual(parseLocal('High-quality recordings and loud speech'), expected);
  assert.deepEqual(parseLocal('Loud speaking about high quality recording conditions'),
    {...fresh(), topic:'high quality recording conditions', rules:[presets.loud]});
  assert.equal(parseLocal('Loud speaking or high quality recording conditions'), null);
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
