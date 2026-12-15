import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import initSqlJs from 'sql.js';
import {ClipCards, type Clip} from '../../src/lib/clip-card';
import {metrics, qualityFields} from '../../src/lib/filter-plan';
import {alignedTranscript} from '../../src/lib/aligned-transcript';
import {CatalogText} from '../../src/lib/catalog-text';
import {parseLocal} from '../../src/lib/query-parser';
import {LibrarySearch} from '../../src/lib/library-search';

// Inspect what the card actually emphasizes, including separate speaker lines.
class TestElement {
  children: (TestElement | string)[] = [];
  classList = {toggle() {}};
  className = '';
  textContent = '';
  alt = '';
  constructor(readonly tag: string) {}
  append(...items: (TestElement | string)[]) { this.children.push(...items); }
  attributes = new Map<string, string>();
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  get childElementCount() { return this.children.filter(node => node instanceof TestElement).length; }
  elements(): TestElement[] {
    return [this, ...this.children.flatMap(node => typeof node === 'string' ? [] : node.elements())];
  }
}

function cardRenderer(t: TestContext) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {configurable:true, value:{createElement:(tag: string) => new TestElement(tag)}});
  t.after(() => original ? Object.defineProperty(globalThis, 'document', original) : Reflect.deleteProperty(globalThis, 'document'));

  const cards = new ClipCards();
  return (content: Partial<Clip>) => cards.row({start:0, end:1000, source:new URL('https://example.org/clip.wav'),
    metrics:{}, datasetName:'AMI Meeting Corpus', recordingId:'demo', ...content}) as unknown as TestElement;
}

test('aligned AMI speech and plain transcripts emphasize only literal topic words', t => {
  const card = cardRenderer(t);
  const render = (phrase: string, content: Partial<Clip>) => {
    const terms = CatalogText.terms(parseLocal(phrase)!.topic);
    return card({...content, terms}).elements().filter(node => node.tag === 'strong').map(node => node.textContent);
  };
  const voices = [
    {speaker:'B', before:'Product?', during:'Quiet production.', after:'PRODUCT.'},
    {speaker:'D', before:'', during:'Yes, the product.', after:''},
  ];
  for (const content of [{voices}, {datasetName:'LibriSpeech', text:'Product? Quiet production. PRODUCT. Yes, the product.'}]) {
    assert.deepEqual(render('Quiet speaking talking about a product', content), 'voices' in content ? ['product'] : ['Product', 'PRODUCT', 'product']);
    for (const filter of ['Low quality recording conditions', 'Overlap over 1s', 'Clips with laughter']) {
      assert.deepEqual(render(filter, content), []);
    }
  }
  assert.deepEqual(render('Talking about a product', {text:'They discussed the prototype.'}), []);
  assert.deepEqual(render('Talking about a product', {topic:'New product design', text:'A new remote.'}), ['product']);
  for (const value of [undefined, 'self-introduction']) {
    const header = card({topic:value}).elements().find(node => node.className.includes('clip-header'))!;
    const topic = header.children.at(-1) as TestElement;
    assert.equal(topic.className, 'clip-topic');
    assert.equal(topic.textContent + topic.children.join(''), 'Topic: ' + (value ?? '--'));
  }
});

test('AMI and LibriSpeech share the dataset details layout even when measurements are missing', t => {
  const card = cardRenderer(t);
  const sections = (content: Partial<Clip>) => card({...content, showMissingMeasurements:true}).elements()
    .filter(node => node.tag === 'section').map(section => {
      const elements = section.elements();
      return {
        heading:elements.find(node => node.tag === 'h3')!.textContent,
        labels:elements.filter(node => node.tag === 'dt').map(node => node.textContent),
        values:elements.filter(node => node.tag === 'dd').map(node => node.textContent),
      };
    });
  const ami = sections({metrics:{qualityMos:2.75, score:3, rate:120, speakers:2, wordCount:4}});
  const libri = sections({datasetName:'LibriSpeech', metrics:{rawMos:4, pitch:200}, speechIntervals:[[-400,100],[300,800],[900,1200]]});
  assert.deepEqual(libri.map(s => [s.heading, s.labels]), ami.map(s => [s.heading, s.labels]));
  assert.deepEqual(libri.map(s => s.heading), ['Subjective acoustic quality', 'Prosody', 'Background noise', 'Timing & speakers']);
  assert.deepEqual(libri[0].labels, ['Overall quality', 'Continuity', 'Natural tone', 'Volume comfort']);
  assert.deepEqual(libri[0].labels, qualityFields.map(field => metrics[field].label));
  assert.deepEqual(libri[0].values, Array(4).fill('Unavailable'));
  assert.equal(ami[0].values[0], '2.75 / 5');
  assert.deepEqual(libri[3].labels, ['Duration', 'Spoken duration', 'Distinct speakers', 'Spoken words']);
  assert.equal(libri[3].values[1], '0.7 s');
  assert.equal(sections({speechIntervals:[]})[3].values[1], '0 s');
  assert.deepEqual(libri[2].labels, ['Subjective noise score', 'Signal-to-noise ratio (SNR)']);
  assert.deepEqual(libri[2].values, ['4.00 / 5', 'Unavailable']);
  assert.equal(ami[2].values[0], '3.00 / 5');
});

test('short overlapping speech shows the playable words and plain prosody values', t => {
  const {voices, wordCount} = alignedTranscript({
    B:[[100,400,'earlier'],[74800,75000,'Do'],[75000,75240,'you'],[75240,75500,'want']],
    D:[[74890,75240,'Great']],
  }, 74890, 75240);
  assert.equal(wordCount, 3);
  const render = cardRenderer(t);
  const elements = render({voices, metrics:{pitch:116.58, mixFields:['pitch']}}).elements();
  assert.ok(!elements.some(e => e.textContent === 'Overlapping speech'));
  const lines = elements.filter(e => e.className === 'words');
  const icons = lines.map(e => e.children[0] as TestElement);
  assert.deepEqual(icons.map(e => [e.tag, e.alt]), [['img', 'Voice 1'], ['img', 'Voice 2']]);
  assert.deepEqual(lines.map(e => e.children.slice(1).join('')), ['Do you', 'Great']);
  assert.ok(elements.some(e => e.tag === 'dd' && e.textContent === '116.58 Hz'));
  assert.deepEqual(render({voices:[voices[1]]}).elements().find(e => e.className === 'words')?.children, ['Great']);
});

test('legacy partial LibriSpeech windows are excluded and whole utterances remain searchable', async () => {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  try {
    db.run(`CREATE TABLE clips(id INTEGER, dataset, source_id, media, start_ms, end_ms, noise_score, transcript, whole_recording);
      INSERT INTO clips VALUES (1,'librispeech','one','one.flac',0,6000,.5,'THE PAINTING',0),
        (2,'librispeech','one','one.flac',6000,12000,.5,'THE PAINTING',0),
        (3,'librispeech','two','two.flac',0,3000,.5,'A PAINTING',1);
      CREATE TABLE topic_descriptions(dataset, passage_id, label, action);
      INSERT INTO topic_descriptions VALUES ('librispeech','one','artwork authenticity',NULL),
        ('ami','two','unrelated meeting',NULL), ('librispeech','two',NULL,'discussing art');`);
    const search = new LibrarySearch(db);
    const query = {dataset:'librispeech' as const, text:'painting', page:0, direction:'min' as const, threshold:null};
    assert.deepEqual(search.search(query).clips.map(clip => clip.topic), [null]);
    assert.deepEqual(search.search({...query, text:'authenticity'}).clips.map(clip => clip.id), []);
  } finally { db.close(); }
});

test('meeting note text preserves spelling, punctuation and every unmatched character', () => {
  const text = 'My favourite animal? A cat. My FAVORITE animal is a catfish.';
  const parts = CatalogText.highlight(text, CatalogText.terms('favorite animal cat'));
  assert.equal(parts.map(part => part.text).join(''), text);
  assert.deepEqual(parts.filter(part => part.matched).map(part => part.text), ['animal', 'cat', 'FAVORITE', 'animal']);
});
