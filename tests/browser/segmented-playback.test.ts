import assert from 'node:assert/strict';
import test from 'node:test';
import {SegmentedPlayback} from '../../src/lib/segmented-playback';

class BufferSource {
  onended?: () => void;
  stopped = false;
  timing: number[] = [];
  constructor(readonly context: TestClock) {}
  connect() {}
  disconnect() {}
  start(...timing: number[]) { this.timing = timing; }
  stop() { this.stopped = true; }
}

class TestClock {
  static nodes: BufferSource[] = [];
  currentTime = 0;
  async resume() {}
  async decodeAudioData() { return {}; }
  createBufferSource() {
    const node = new BufferSource(this);
    TestClock.nodes.push(node);
    return node;
  }
}

test('seek, prefetch, cancel and stop on the original meeting clock', async t => {
  const parts = Array.from({length:5}, (_,i) => ({file:i + '.wav', start:i * 10000, end:(i + 1) * 10000}));
  const requests: string[] = [];
  const errors: string[] = [];
  const source = new URL('https://localhost/media/meeting.wav/segments.json');
  let delayed: ((response: Response) => void) | undefined;
  const fetchPart = async (url: URL) => {
    const name = url.pathname.split('/').at(-1)!;
    requests.push(name);
    if (name === 'segments.json') return Response.json(parts);
    if (name === '0.wav') return new Promise<Response>(resolve => { delayed = resolve; });
    return new Response(new Uint8Array([1]));
  };
  for (const [name, value] of Object.entries({AudioContext:TestClock, fetch:fetchPart,
    requestAnimationFrame:() => 1, cancelAnimationFrame:() => {}})) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, {configurable:true, value});
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : Reflect.deleteProperty(globalThis, name));
  }

  const player = new SegmentedPlayback(source, 50000, () => {}, message => { if (message) errors.push(message); });
  await player.set(null, 19500, false);
  assert.deepEqual(requests, []);
  await player.set(null, 19500, true);
  const nodes = TestClock.nodes;
  assert.deepEqual(requests, ['segments.json', '1.wav', '2.wav']);
  assert.deepEqual(nodes.map(n => n.timing), [[0,9.5,.5],[.5,0,10]]);
  const clock = nodes[0].context;
  clock.currentTime = .75;
  assert.equal(player.position, 20250);
  nodes[0].onended!();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.at(-1), '3.wav');
  assert.deepEqual(nodes[2].timing, [10.5,0,10]);

  const pending = player.set(null, 20, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(nodes[1].stopped && nodes[2].stopped && player.loading);
  const clip = {start:39800, end:41200, voices:[], fullSource:true};
  await player.set(clip, 39900, true);
  delayed!(new Response(new Uint8Array([1])));
  await pending;
  assert.deepEqual(nodes.slice(3).map(n => n.timing), [[.75,9.9,.1],[.85,0,1.2]]);
  clock.currentTime = 2.05;
  nodes[4].onended!();
  assert.equal(player.position, 41200);
  assert.equal(player.playing, false);
  assert.deepEqual(errors, []);

  await player.set(null, 40000, true);
  assert.deepEqual(nodes[5].timing, [2.05,0,10]);
  clock.currentTime = 3.05;
  await player.set(null, player.position, false);
  assert.equal(player.position, 41000);
  assert.equal(nodes[5].stopped, true);

  const book = new SegmentedPlayback(new URL('book.flac', source), 3500, () => {}, () => {});
  await book.set(null, 500, true);
  assert.equal(requests.at(-1), 'book.flac');
  assert.deepEqual(nodes[6].timing, [3.05,.5,3]);
  await book.set(null, book.position, false);
});
