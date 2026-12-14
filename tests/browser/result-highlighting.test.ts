import assert from 'node:assert/strict';
import test from 'node:test';
import {ClipCards, type Clip} from '../../src/lib/clip-card';
import {CatalogText} from '../../src/lib/catalog-text';
import {parseLocal} from '../../src/lib/query-parser';

// Inspect what the card actually emphasizes, including separate speaker lines.
class TestElement {
  children: (TestElement | string)[] = [];
  classList = {toggle() {}};
  className = '';
  textContent = '';
  constructor(readonly tag: string) {}
  append(...items: (TestElement | string)[]) { this.children.push(...items); }
  setAttribute() {}
  get childElementCount() { return this.children.filter(node => node instanceof TestElement).length; }
  elements(): TestElement[] {
    return [this, ...this.children.flatMap(node => typeof node === 'string' ? [] : node.elements())];
  }
}

test('aligned AMI speech and plain transcripts emphasize only literal topic words', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {configurable:true, value:{createElement:(tag: string) => new TestElement(tag)}});
  t.after(() => original ? Object.defineProperty(globalThis, 'document', original) : Reflect.deleteProperty(globalThis, 'document'));

  const cards = new ClipCards();
  const render = (phrase: string, content: Partial<Clip>) => {
    const terms = CatalogText.terms(parseLocal(phrase)!.topic);
    const result = cards.row({start:0, end:1000, source:new URL('https://example.org/clip.wav'),
      metrics:{}, datasetName:'AMI Meeting Corpus', recordingId:'demo', terms, ...content});
    return (result as unknown as TestElement).elements().filter(node => node.tag === 'strong').map(node => node.textContent);
  };
  const voices = [
    {speaker:'B', before:'Product?', during:'Quiet production.', after:'PRODUCT.'},
    {speaker:'D', before:'', during:'Yes, the product.', after:''},
  ];
  for (const content of [{voices}, {datasetName:'LibriSpeech', text:'Product? Quiet production. PRODUCT. Yes, the product.'}]) {
    assert.deepEqual(render('Quiet speaking talking about a product', content), ['Product', 'PRODUCT', 'product']);
    for (const filter of ['Low quality recording conditions', 'Overlap over 1s', 'Clips with laughter']) {
      assert.deepEqual(render(filter, content), []);
    }
  }
  assert.deepEqual(render('Talking about a product', {text:'They discussed the prototype.'}), []);
  assert.deepEqual(render('Talking about a product', {topic:'New product design', text:'A new remote.'}), ['product']);
});

test('meeting note text preserves spelling, punctuation and every unmatched character', () => {
  const text = 'My favourite animal? A cat. My FAVORITE animal is a catfish.';
  const parts = CatalogText.highlight(text, CatalogText.terms('favorite animal cat'));
  assert.equal(parts.map(part => part.text).join(''), text);
  assert.deepEqual(parts.filter(part => part.matched).map(part => part.text), ['animal', 'cat', 'FAVORITE', 'animal']);
});
