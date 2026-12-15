import assert from 'node:assert/strict';
import test from 'node:test';
import {ClipPlayer} from '../../src/lib/player';
import {LibraryPlayer} from '../../src/lib/library-player';

class TestAudio extends EventTarget {
  static instances: TestAudio[] = [];
  dataset: Record<string, string> = {};
  preload = '';
  src = '';
  currentTime = 0;
  paused = true;
  constructor() { super(); TestAudio.instances.push(this); }
  pause() { this.paused = true; }
  async play() { this.paused = false; }
  load() {}
  removeAttribute() { this.src = ''; }
}

test('each clip can seek before play, resume independently and stop at its endpoint', async t => {
  for (const [name, stub] of Object.entries({Audio:TestAudio, document:{baseURI:'http://localhost/'},
    requestAnimationFrame:() => 1, cancelAnimationFrame:() => {}})) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, {configurable:true, value:stub});
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : Reflect.deleteProperty(globalThis, name));
  }
  TestAudio.instances = [];
  const group = new LibraryPlayer(() => {});
  const make = (start: number) => {
    const node = () => ({classList:{toggle() {}}, attributes:new Map<string,string>(),
      setAttribute(name:string, value:string) { this.attributes.set(name, value); }, textContent:'', value:'0',
      get valueAsNumber() { return Number(this.value); }, onclick() {}, oninput() {}, onchange() {}});
    const properties = new Map<string, string>();
    const waveform = {style:{setProperty:(key: string, value: string) => properties.set(key, value)}};
    const controls = {row:node(), button:node(), seek:node(), elapsed:node(), error:node(), waveform, properties};
    new ClipPlayer({start, end:start+3000, datasetName:'AMI Meeting Corpus', recordingId:'ES2002a', source:new URL('http://localhost/test.wav'), metrics:{}},
      group, controls as unknown as ConstructorParameters<typeof ClipPlayer>[2]);
    return controls;
  };
  const first = make(4000), second = make(10000);
  assert.equal(first.button.attributes.get('aria-label'), 'Play AMI Meeting Corpus · ES2002a at 0:04.00');
  assert.equal(second.seek.attributes.get('aria-label'), 'Seek within AMI Meeting Corpus · ES2002a at 0:10.00');
  first.seek.value = '500';
  first.seek.oninput();
  assert.equal(first.elapsed.textContent, '0.50 / 3.00 s');
  assert.equal(second.elapsed.textContent, '0.00 / 3.00 s');
  assert.equal(first.properties.get('--clip-position'), 100 * 500 / 3000 + '%');
  assert.equal(second.properties.get('--clip-position'), '0%');
  assert.equal(TestAudio.instances.length, 0);
  const start = async (controls: typeof first) => {
    controls.button.onclick();
    const audio = TestAudio.instances.at(-1)!;
    assert.equal(audio.preload, 'metadata');
    audio.dispatchEvent(new Event('loadedmetadata'));
    await new Promise(resolve => setImmediate(resolve));
    return audio;
  };
  const playing = await start(first);
  assert.equal(playing.currentTime, 4.5);
  playing.currentTime = 5;
  playing.dispatchEvent(new Event('timeupdate'));
  const next = await start(second);
  assert.equal(playing.paused, true);
  assert.equal(first.elapsed.textContent, '1.00 / 3.00 s');
  assert.equal(first.properties.get('--clip-position'), 100 * 1000 / 3000 + '%');
  assert.equal(next.currentTime, 10);
  next.currentTime = 14;
  next.dispatchEvent(new Event('timeupdate'));
  assert.equal(next.paused, true);
  assert.equal(second.elapsed.textContent, '3.00 / 3.00 s');
  assert.equal(second.properties.get('--clip-position'), '100%');
  assert.equal((await start(first)).currentTime, 5);
  group.pause();
});
