import assert from 'node:assert/strict';
import test from 'node:test';
import {meetingClipLevels, utteranceClipLevels} from '../../src/lib/clip-waveform';
import {drawWaveform} from '../../src/lib/waveform';

test('a meeting clip crosses a tile boundary using only bins inside its display interval', async () => {
  const requested: number[] = [];
  const {levels, from, to} = await meetingClipLevels(59_990, 60_040, async tile => {
    requested.push(tile);
    const bins = Array(1200).fill(100);
    if (tile === 1) bins[1199] = 10;
    else bins.splice(0, 2, 20, 30);
    return bins;
  });
  assert.deepEqual(requested, [1, 2]);
  assert.equal(from, 1199.6);
  assert.equal(to, 1201.6);
  const top: number[] = [];
  const ctx = {beginPath() {}, moveTo() {}, fill() {},
    lineTo(x: number, y: number) { if (x < 5 && y < 53) top.push(y); }};
  drawWaveform(ctx as unknown as CanvasRenderingContext2D, levels, 5, 106, 'purple', from, to);
  assert.deepEqual(top, [48, 43, 43, 38, 38]);
  await meetingClipLevels(59_999, 60_000, async tile => {
    assert.equal(tile, 1);
    return Array(1200).fill(0);
  });
});

test('an utterance uses only samples inside the clip, including a partial final bin', () => {
  const samples = new Float32Array(100).fill(1);
  samples.fill(0, 37, 62);
  samples.fill(.25, 62, 72);
  const audio = {sampleRate:1000, getChannelData:() => samples} as AudioBuffer;
  assert.deepEqual(utteranceClipLevels(audio, 37, 72), {levels:[0, 100], from:0, to:1.4});
});
