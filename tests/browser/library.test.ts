import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import initSqlJs from 'sql.js';
import {recordings} from '../../src/data/catalog';
import {fresh, reference} from '../../src/lib/filter-plan';
import {execute} from '../../src/lib/feature-search';
import {parseLocal} from '../../src/lib/query-parser';
import {LibrarySearch, pageSize, type LibraryQuery} from '../../src/lib/library-search';
import {CatalogText} from '../../src/lib/catalog-text';
import {NoiseQuery} from '../../src/lib/noise-query';
import {createRanker} from '../../src/lib/topic-index';
import {readDescriptions, readEmbeddings, loadEmbeddings} from '../../src/lib/embeddings';
const demo = new (await initSqlJs()).Database(readFileSync('src/data/embeddings.sqlite'));
const descriptions = new (await initSqlJs()).Database(readFileSync('src/data/audio_metadata.sqlite'));
readDescriptions(descriptions);
descriptions.close();
const index = readEmbeddings(demo);
demo.close();
const rankTopics = createRanker(index);



test('the website reads the active SQLite selection and applies one cutoff across corpora', async t => {
  const SQL = await initSqlJs();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'audio-library-')));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const source = new SQL.Database();
  source.run(readFileSync('processing/storage/001_catalog.sql', 'utf8'));
  source.run("INSERT INTO feature_versions VALUES ('v1', 'noisiness')");
  source.run("UPDATE filter_presets SET min_noise_score=0.75");
  // Use the regular entry point with an isolated copy of the project's default layout.
  mkdirSync(join(dir, 'scripts'));
  mkdirSync(join(dir, 'results'));
  const reader = join(dir, 'scripts/read_web_catalog.py');
  copyFileSync('scripts/read_web_catalog.py', reader);
  copyFileSync('process_dataset.py', join(dir, 'process_dataset.py'));
  symlinkSync(realpathSync('processing'), join(dir, 'processing'), 'dir');
  const catalog = join(dir, 'results/audio_metadata.sqlite');
  const audio = join(dir, 'resources/datasets');
  const roots = {ami:join(audio,'ami'), librispeech:join(audio,'librispeech/dev-clean'), retired:join(audio,'retired')};
  source.run("INSERT INTO datasets VALUES ('retired','https://example.invalid/')");
  const sources = [['ami', 'pilot'], ['librispeech', 'pilot'], ['retired','old']] as const;
  for (const [index, [dataset, subset]] of sources.entries()) {
    const id = index + 1;
    const extension = dataset === 'librispeech' ? 'flac' : 'wav';
    const path = join(roots[dataset], 'private-source-name.' + extension);
    source.run('INSERT INTO recordings VALUES (?,?,?)', [id, dataset, 'recording-' + id]);
    source.run('INSERT INTO audio_revisions VALUES (?,?,?,?,?,?)', [id,id,String(id).repeat(64),1000,20000,1]);
    source.run('INSERT INTO recording_metadata VALUES (?,?,?,?,?,NULL)',
      [id,path,subset,dataset === 'librispeech' ? 'The quiet room' : 'meeting words',null]);
    // The legacy cutoff of 0.75 corresponds to NISQA MOS 2. Also include a clean, unavailable, and inactive window per corpus.
    for (const [offset, mos] of [2, 5, null, 1].entries()) {
      const segment = id * 10 + offset;
      source.run('INSERT INTO segments VALUES (?,?,?,?)', [segment,id,offset*1000,(offset+1)*1000]);
      source.run('INSERT INTO measurements(segment_id,version,raw_noisiness_mos,unavailable_reason) VALUES (?,?,?,?)',
        [segment,'v1',mos,mos === null ? 'silence' : null]);
      if (offset < 3) source.run("INSERT INTO active_windows VALUES (?, 'v1')", [segment]);
    }
  }
  writeFileSync(catalog, source.export());

  const output = execFileSync('python3', [reader], {encoding:'utf8'});
  const {snapshot, media} = JSON.parse(output);
  assert.equal(Object.hasOwn(media, '3'.repeat(64) + '.wav'), false);
  const bytes = Buffer.from(snapshot, 'base64');
  assert.equal(bytes.includes(Buffer.from('private-source-name')), false);
  const db = new SQL.Database(bytes);
  t.after(() => db.close());
  const fields = db.exec("PRAGMA table_info(clips)")[0].values.map(row => String(row[1]));
  assert.ok(fields.every(name => /^[a-z_]+$/.test(name)));
  for (const name of ['volume_dbfs','volume_range_db','pitch_hz','pitch_range_hz','speaking_rate_wpm','voiced_span_ms','noisiness_mos'])
    assert.ok(fields.includes(name));
  const search = new LibrarySearch(db);
  assert.equal(search.cutoff, 2);
  const query: LibraryQuery = {text:'', dataset:'all', direction:'max', threshold:search.cutoff, page:0};
  const noisy = search.search(query);
  assert.equal(search.search({...query, plan:parseLocal('Quality ≥ 4')!}).counts.all, 0);
  assert.deepEqual(noisy.counts, {all:1, ami:1, librispeech:0});
  assert.deepEqual(noisy.clips.map(c => c.id), [10]);
  for (const clip of noisy.clips) {
    assert.equal(clip.score, 2);
    assert.equal(clip.rawMos, 2);
    assert.match(clip.media, /^[a-f0-9]{64}\.(wav|flac)$/);
    assert.ok(media[clip.media].startsWith(roots[clip.dataset]));
  }
  const libri = search.search({...query, dataset:'librispeech'});
  assert.deepEqual(libri.clips, []);
  assert.equal(Object.hasOwn(media, '2'.repeat(64) + '.flac'), false);
  const clean = search.search({...query, direction:'min', threshold:4});
  assert.deepEqual(clean.clips.map(c => [c.id, c.start_ms, c.end_ms]), [[11,1000,2000]]);
  assert.deepEqual(search.search({...query, text:'ROOM'}).clips.map(c => c.dataset), []);
  assert.equal(search.search({...query, text:'unknown'}).counts.all, 0);
  assert.equal(search.search({...query, text:'recording-2'}).counts.all, 0);

  for (let i = 0; i < pageSize; i++) {
    db.run("INSERT INTO segments(id,recording_id,start_ms,end_ms,noisiness_mos) VALUES (?,1,?,?,1.4)",
      [100+i,3000+i*100,3100+i*100]);
  }
  const first = search.search(query);
  const last = search.search({...query, page:99});
  assert.equal(first.clips.length, pageSize);
  assert.equal(last.page, 1);
  assert.deepEqual(last.clips.map(c => c.id), [10]);
  // Upgrade a populated v1 catalog. Check missing, measured, and partial-transcript windows.
  source.run(readFileSync('processing/storage/002_acoustics.sql', 'utf8'));
  source.run('DELETE FROM active_windows WHERE segment_id BETWEEN 21 AND 23');
  source.run('DELETE FROM measurements WHERE segment_id BETWEEN 21 AND 23');
  source.run('DELETE FROM segments WHERE id BETWEEN 21 AND 23');
  source.run('UPDATE audio_revisions SET frames=1000 WHERE id=2');
  for (const id of [10,20]) {
    source.run("INSERT INTO clip_acoustics VALUES (?, 'pyin-8k-64ms-20ms-rms-v1', ?, 15, 210, 5, 10, 900)", [id, reference.level.high]);
  }
  source.run(readFileSync('processing/storage/003_nisqa.sql', 'utf8'));
  source.run(`UPDATE measurements SET raw_quality_mos=4, raw_discontinuity_mos=3.8,
    raw_coloration_mos=2.1, raw_loudness_mos=3.5 WHERE segment_id IN (10,20)`);
  writeFileSync(catalog, source.export());
  source.close();
  const updated = JSON.parse(execFileSync('python3', [reader], {encoding:'utf8'}));
  const web = new SQL.Database(Buffer.from(updated.snapshot,'base64'));
  t.after(() => web.close());
  const enriched = new LibrarySearch(web);
  const rated = (text:string) => enriched.search({...query, threshold:null, plan:parseLocal(text)!});
  assert.deepEqual(rated('Quality ≥ 4 and discontinuity above 3.5 and coloration < 3').counts, {all:2, ami:1, librispeech:1});
  assert.equal(rated('Quality > 4').counts.all, 0);
  assert.equal(rated('Loudness MOS at most 3.5').counts.all, 2);
  assert.equal(rated('Noisiness MOS at most 2').counts.all, 2);
  assert.ok(!web.exec("PRAGMA table_info(clips)")[0].values.some(row => String(row[1]).startsWith('human')));
  const [ratedClip] = rated('Predicted coloration < 3 and overall quality = 4').clips;
  assert.deepEqual([ratedClip.qualityMos, ratedClip.discontinuityMos, ratedClip.colorationMos, ratedClip.loudnessMos],
    [4,3.8,2.1,3.5]);
  const utterance = enriched.search({...query, dataset:'librispeech'}).clips[0];
  assert.equal(utterance.whole_recording, 1);
  assert.equal(utterance.wordCount, 3);
  assert.equal(utterance.rate, 200);
  const pitch = {...fresh(), rules:[{field:'pitch', op:'gte', value:200}] as const};
  const measured = enriched.search({...query, plan:{...pitch, rules:[...pitch.rules]}});
  assert.deepEqual(measured.counts, {all:2, ami:1, librispeech:1});
  assert.equal(enriched.search({...query, plan:{...fresh(), rules:[{field:'rate',op:'gte',value:100}]}}).counts.librispeech, 1);
  assert.equal(enriched.search({...query, threshold:null}).counts.all, 4);
  assert.equal(enriched.search({...query, plan:{...fresh(), topic:'room'}}).counts.librispeech, 1);

  for (const direction of ['low', 'high'] as const) {
    const cutoff = reference.qualityMos[direction];
    web.run('UPDATE segments SET quality_mos=? WHERE id=10', [cutoff]);
    web.run('UPDATE segments SET quality_mos=? WHERE id=20', [cutoff + (direction === 'low' ? .01 : -.01)]);
    assert.deepEqual(rated('Loud speaking and ' + direction + ' quality recording conditions').clips.map(c => c.id), [10]);
  }
});

test('shared noisiness phrases select the numeric presets', () => {
  assert.equal(LibrarySearch.noisePreset('Find recordings with background noise'), 'noisy');
  assert.equal(LibrarySearch.noisePreset('Low background noise'), 'clean');
  assert.equal(LibrarySearch.noisePreset('All clips'), 'all');
  assert.equal(LibrarySearch.noisePreset('white noise'), undefined);
  assert.deepEqual(NoiseQuery.noiseRequest('Noisy clips', 3), {text:'', threshold:3, direction:'max'});
  assert.deepEqual(NoiseQuery.noiseRequest('Clean clips', 3), {text:'', threshold:3, direction:'min'});
  assert.throws(() => NoiseQuery.noiseRequest('Subjective noise score at most 0.4', 3), /1 and 5/);
  assert.deepEqual(NoiseQuery.saved(new URLSearchParams('noise=1')), {threshold:1, direction:'max'});
  assert.deepEqual(NoiseQuery.saved(new URLSearchParams('noiseMos=1')), {threshold:1, direction:'min'});
});

test('annotated passages combine with window scores on matching audio and respect active bounds', async () => {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  try {
    db.run(`CREATE TABLE clips(id INTEGER PRIMARY KEY, dataset, recording, media, start_ms, end_ms, score, transcript, level, speakers)`);
    const recording = recordings[0];
    const hit = recording.index.tiers[2][0];
    const mid = Math.floor((hit.start + hit.end)/2);
    const add = (a:number, b:number, score:number|null, hash:string) => db.run(
      "INSERT INTO clips(dataset, recording, media, start_ms, end_ms, score) VALUES ('ami', ?, ?, ?, ?, ?)",
      [recording.id,hash+'.wav',a,b,score]);
    const query: LibraryQuery = {text:'', dataset:'all', direction:'min', threshold:null, page:0, plan:parseLocal('overlapping speech')!};
    add(hit.start, mid, 0, recording.sourceHash);
    add(mid, hit.end, 1, 'different-revision');
    assert.equal(new LibrarySearch(db).search(query).counts.all, 0);
    add(mid, hit.end, 1, recording.sourceHash);
    const search = new LibrarySearch(db);
    const expected = (5*(mid-hit.start) + (hit.end-mid))/(hit.end-hit.start);
    const result = search.search({...query, threshold:expected});
    assert.equal(result.clips.length, 1);
    assert.deepEqual([result.clips[0].start_ms,result.clips[0].end_ms,result.clips[0].score], [hit.start,hit.end,expected]);
    assert.equal(search.search({...query, threshold:expected+0.01}).counts.all, 0);
    assert.equal(search.search({...query, dataset:'librispeech'}).clips.length, 0);
    db.run('ALTER TABLE clips ADD COLUMN qualityMos REAL');
    db.run('UPDATE clips SET qualityMos = 2 + 2 * score');
    const plan = {...query.plan!, rules:[...query.plan!.rules,{field:'qualityMos',op:'gte',value:2} as const]};
    const weighted = new LibrarySearch(db).search({...query,plan});
    assert.equal(weighted.clips[0].qualityMos, (2*(mid-hit.start) + 4*(hit.end-mid))/(hit.end-hit.start));
    db.run('UPDATE clips SET qualityMos=NULL WHERE score=0');
    assert.equal(new LibrarySearch(db).search({...query,plan}).counts.all, 0);
    db.run("UPDATE clips SET score=NULL WHERE score=0");
    const missing = new LibrarySearch(db);
    assert.equal(missing.search(query).clips[0].score, null);
    assert.equal(missing.search({...query, threshold:0}).counts.all, 0);
  } finally {
    db.close();
  }
});

test('global duration and compound noise queries keep their units and conditions', () => {
  assert.deepEqual(parseLocal('continuity above 3 and natural tone below 4 and volume comfort = 2')?.rules,
    [{field:'discontinuityMos',op:'gt',value:3},{field:'colorationMos',op:'lt',value:4},{field:'loudnessMos',op:'eq',value:2}]);
  assert.deepEqual(parseLocal('Clips with quality at least 3.5 and predicted loudness below 2')?.rules,
    [{field:'qualityMos',op:'gte',value:3.5},{field:'loudnessMos',op:'lt',value:2}]);
  assert.deepEqual(parseLocal('MOS > 3 about quality')?.topic, 'quality');
  assert.equal(parseLocal('discussing loudness')?.topic, 'loudness');
  assert.throws(() => parseLocal('quality >= 6'), /from 1 to 5/);
  assert.throws(() => parseLocal('human noisiness MOS < 3'), /Only model predictions/);
  assert.deepEqual(parseLocal('clips over 5 seconds')?.rules, [{field:'duration',op:'gt',value:5}]);
  assert.deepEqual(LibrarySearch.noiseRequest('noisiness at most 3.6 and laughter', 3),
    {text:'laughter',threshold:3.6,direction:'max'});
  assert.deepEqual(LibrarySearch.noiseRequest('laughter with low background noise', 3),
    {text:'laughter',threshold:3,direction:'min'});
  assert.equal(LibrarySearch.noiseRequest('discussing background noise', 3), undefined);
});

test('LibriSpeech renders the parsed topic in readable utterance text', () => {
  const topic = parseLocal('Clips about god')!.topic;
  const text = CatalogText.utteranceCase("I'M READING THE WORD OF GOD AND I HEAR GOD AGAIN");
  const parts = CatalogText.highlight(text, CatalogText.terms(topic));
  assert.equal(parts.map(p => p.text).join(''), "I'm reading the word of god and I hear god again");
  assert.deepEqual(parts.filter(p => p.matched).map(p => p.text), ['god', 'god']);
  assert.equal(CatalogText.utteranceCase('Written by McKay.'), 'Written by McKay.');
  assert.equal(CatalogText.utteranceCase('"HELLO!" SHE SAID. THEN SHE LEFT'), '"Hello!" she said. Then she left');
  assert.deepEqual(CatalogText.highlight('R&B + A.B', CatalogText.terms('a.b +')).filter(p => p.matched),
    [{text:'+', matched:true}, {text:'A.B', matched:true}]);
  assert.deepEqual(CatalogText.highlight(text, []), [{text, matched:false}]);
});

test('a timed result carries its verified topic and available metrics without an acoustic filter', () => {
  const id = 'ami/ES2002a/ES2002a.sync.25.1/passage-ES2002a.A.words70';
  const [hit] = execute({...fresh(), topic:'favorite animal'}, recordings[0], new Map([[id, 1]]));
  assert.equal(hit.start, 318580);
  assert.equal(hit.topic, 'example animal');
  assert.ok(hit.measurements?.rate);
  assert.ok(hit.measurements?.wordCount);
});

test('a semantic score alone cannot promote a bare acknowledgment into a topic match', () => {
  const id = 'ami/ES2002a/ES2002a.sync.88.1';
  const praise = 'ami/ES2002a/ES2002a.sync.123.1/passage-ES2002a.B.words440';
  // Simulate a query encoder giving every query exactly the acknowledgment's vector.
  const encode = () => Float32Array.from(index.vectors[index.entries[id].vector]);
  const unrelated = rankTopics('favorite animal', encode);
  assert.ok(!unrelated.has(id));
  assert.ok(!unrelated.has(praise));
  assert.ok(rankTopics('very good', encode).has(id));
});

test('topic searches share one SQLite download and can retry an unavailable snapshot', async t => {
  const SQL = await initSqlJs();
  const open = async (data: Uint8Array) => new SQL.Database(data);
  const base = new URL('https://example.invalid/');
  let requests = 0;
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async url => {
    assert.equal(String(url), 'https://example.invalid/library-assets/embeddings.sqlite');
    if (++requests === 1) return new Response(null, {status:503});
    return new Response(readFileSync('src/data/embeddings.sqlite'));
  };
  await assert.rejects(loadEmbeddings(base, open), /unavailable/);
  const [a,b] = await Promise.all([loadEmbeddings(base, open), loadEmbeddings(base, open)]);
  assert.equal(a, b);
  assert.equal(a.vectors[0].length, 64);
  assert.equal(await loadEmbeddings(base, open), a);
  assert.equal(requests, 2);
});

test('pitch and volume ranges keep their own units', () => {
  assert.deepEqual(parseLocal('pitch range above 35 Hz and volume range at most 12 dB')?.rules,
    [{field:'pitchRange',op:'gt',value:35},{field:'levelRange',op:'lte',value:12}]);
  assert.throws(() => parseLocal('pitch range over 5 semitones'), /Hz/);
});
