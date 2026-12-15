import assert from 'node:assert/strict';
import test from 'node:test';
import {recordings} from '../../src/data/catalog';
import {execute} from '../../src/lib/feature-search';
import {fresh, validatePlan} from '../../src/lib/filter-plan';
import {parseLocal, parseQuery} from '../../src/lib/query-parser';

const [meeting] = recordings;

test('typed laughter and the manual scope find the same playable events without a model', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('A laughter search should run locally'));
  const {plan} = await parseQuery('Find instances of laughter', new AbortController().signal);
  assert.deepEqual(plan, fresh('laughter'));
  const hits = execute(plan, meeting);
  assert.equal(hits.length, meeting.laughter.length);
  assert.ok(hits.every(h => h.fullSource && h.start >= 0 && h.start < h.end && h.end <= meeting.index.duration));
  const detected = hits.filter(h => !h.voices.length);
  assert.ok(detected.length);
  assert.ok(detected.every(h => h.event === '[laughter]' && h.description === '[laughter]'));
  assert.ok(hits.flatMap(h => h.voices).every(v => v.during === '[laughter]'));
  assert.deepEqual(parseLocal('talking about laughter'), {...fresh(), topic:'laughter'});
  assert.equal(parseLocal('laughter without overlapping voices'), null);
});

test('speaker and duration constrain laughter events, and timestamp context has no measured duration', () => {
  const plan = parseLocal('Speaker B laughing')!;
  assert.deepEqual(plan, {...fresh('laughter'), speaker:'B'});
  const hits = execute(plan, meeting);
  assert.ok(hits.length && hits.every(h => h.voices[0]?.speaker === 'B'));
  assert.ok(hits.some(h => h.start === 61190 && h.end === 63190 && h.description?.includes('1:02.19')));
  const long = execute(parseLocal('Laughter from speaker B over 1 second')!, meeting);
  assert.ok(long.length && long.every(h => h.end - h.start > 1000 && !h.description?.includes('timestamp')));
  assert.deepEqual(parseLocal('laughter from A'), {...fresh('laughter'), speaker:'A'});
  assert.throws(() => validatePlan({...plan, rules:[{field:'rate', op:'gt', value:100}]}), /duration/);
});

test('rate filters use the measured speaking interval while playback retains the full excerpt', () => {
  const hits = execute(parseLocal('over 120 WPM')!, meeting);
  const hit = hits.find(h => h.start === 312050 && h.end === 315130);
  assert.equal(hit?.voices[0].during, 'Is that a whale');
  assert.match(hit!.description!, /131\.15 WPM \(4 words in 1\.83 s\)/);
  assert.ok(!execute(parseLocal('under 100 WPM')!, meeting).some(h => h.id === hit!.id));
});
