import assert from 'node:assert/strict';
import test from 'node:test';
import {fresh, type Plan} from '../../src/lib/filter-plan';
import {parseLocal} from '../../src/lib/query-parser';
import {StaticMeetingIndex, type MeetingRecord, type Unit} from '../../src/lib/static-meetings';

const unit = (id: string, section: string, body: string, extra: Partial<Unit> = {}): Unit =>
  ({id, section, body, start_ms:1000, end_ms:3000, speaker:null, ...extra});
const record: MeetingRecord = {
  meeting:{id:'M1', recorded_date:'2005-01-01', start_time:null, speakers:2, duration_ms:31000, media:'recording.wav'},
  entries:[{id:'summary', section:'abstract', body:'Favourite animals', speaker:null, start_ms:null, end_ms:null}],
  links:[['summary','reply']],
  units:[
    unit('whole','meeting','Full meeting',{start_ms:0,end_ms:31000}),
    unit('chapter','conversation','Drawing animals',{start_ms:0,end_ms:25000,metrics:{rawMos:2.6,speakers:2,qualityMos:3.6}}),
    unit('question','excerpt','Your favourite animal?',{speaker:'A',parent:'chapter',metrics:{pitch:105}}),
    unit('answer','excerpt','Beagles',{speaker:'B',parent:'chapter',origin:'reply',metrics:{pitch:200}}),
    unit('ack','excerpt','Okay',{speaker:'A',parent:'chapter'}),
    unit('tier2','overlap','A and B',{tier:2}),
    unit('tier3','overlap','A, B, C',{tier:3}),
    unit('point','laughter','Laugh',{metrics:{event_ms:0}}),
    unit('timed','laughter','Laugh',{metrics:{event_ms:2000}}),
    unit('window','window','Mixed audio',{metrics:{snr:5},start_ms:0,end_ms:10000}),
  ],
};
function search(plan: Plan, noise: number | 'preset' | null = null) {
  return new StaticMeetingIndex({noisyMaxMos:2.6, generic:['okay'], meetings:[record]},
    {active:true, plan, noise, direction:'max', text:''});
}

test('a speaker search returns an excerpt, conversation or whole meeting at the requested scope', () => {
  for (const [noun, id] of [['clip','answer'], ['recording','answer'], ['conversation','chapter'],
    ['meeting','whole'], ['whole meeting','whole'], ['all meetings','whole']]) {
    const plan = parseLocal(noun + ' with speaker B')!;
    assert.deepEqual(search(plan).detail('M1')!.hits.map(hit => hit.id), [id]);
  }
});

test('AMI topics prefer verified labels and use the linked annotation for unlabeled speech', () => {
  const meeting = {...record, entries:[], links:[], units:[
    unit('chapter','conversation','Project budget',{start_ms:0, end_ms:10000}),
    unit('labeled','excerpt','I am the designer',{parent:'chapter', topic:'self-introduction'}),
    unit('unlabeled','excerpt','We agree on the amount',{parent:'chapter'}),
    unit('outside','excerpt','Later in the meeting',{start_ms:20000, end_ms:22000}),
  ]};
  const query = (topic: string) => new StaticMeetingIndex({noisyMaxMos:3, generic:[], meetings:[meeting]},
    {active:true, plan:{...fresh(), topic}, noise:null, direction:'min', text:''}).detail('M1')!.hits;
  assert.deepEqual(query('self-introduction').map(e => e.topic), ['self-introduction']);
  assert.deepEqual(query('project budget').map(e => [e.id,e.annotatedTopic]), [['unlabeled','Project budget']]);
  assert.equal(query('later')[0].annotatedTopic, undefined);
});

test('static meeting results preserve linked replies and dates, and omit unrelated acknowledgments', () => {
  const index = search({...fresh(), topic:'favorite animal'});
  assert.deepEqual(index.groups('2005-01-02'), []);
  assert.equal(index.groups('2005-01-01')[0].count, 3);
  assert.deepEqual(index.detail('M1')?.hits.map(h => h.id), ['summary','answer','question']);
  assert.equal(index.detail('other'), undefined);
});

test('duration and noisiness use the chapter, pitch and speaker use the same excerpt', () => {
  const plan: Plan = {...fresh('conversation'), speaker:'B', topic:'favorite animal',
    rules:[{field:'duration',op:'gt',value:20},{field:'pitch',op:'gte',value:200}]};
  const [hit] = search(plan, 'preset').detail('M1')!.hits;
  assert.equal(hit.end_ms, 25000);
  assert.equal(hit.aligned![0].metrics.pitch, 200);
  assert.equal(hit.body, 'Beagles');
  assert.deepEqual(search(plan, 2.59).groups(''), []);
  assert.deepEqual(search({...plan,speaker:'A'}).groups(''), []);
  const quality: Plan = {...plan,rules:[...plan.rules,{field:'qualityMos',op:'gte',value:3.6}]};
  assert.equal(search(quality).groups('')[0].count, 1);
  assert.deepEqual(search({...quality,scope:'excerpt',rules:[{field:'qualityMos',op:'gte',value:1}]}).groups(''), []);
  assert.deepEqual(search({...quality,rules:[{field:'qualityMos',op:'gt',value:3.6}]}).groups(''), []);
});

test('overlap tiers, laughter duration and unattributed window fallback match the local filters', () => {
  const ids = (plan: Plan) => search(plan).detail('M1')?.hits.map(h => h.id);
  assert.deepEqual(ids({...fresh('overlap'), rules:[{field:'speakers',op:'gte',value:3}]}), ['tier3']);
  assert.deepEqual(ids({...fresh('laughter'), rules:[{field:'duration',op:'gt',value:1}]}), ['timed']);
  const plan: Plan = {...fresh(), rules:[{field:'snr',op:'lt',value:6}]};
  assert.deepEqual(ids(plan), ['window']);
  assert.deepEqual(ids({...plan,speaker:'B'}), []);
});
