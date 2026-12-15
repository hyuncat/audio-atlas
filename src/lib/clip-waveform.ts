import {mediaUrl, waveformTile} from './library-assets';
import type {LibraryClip} from './library-search';
import {drawWaveform, tileDurationMs} from './waveform';

const binMs = 25;
const panelMs = 10_000;
type WaveformSlice = Pick<LibraryClip, 'dataset' | 'media' | 'start_ms' | 'end_ms'>;

export async function meetingClipLevels(start: number, end: number, load: (tile: number) => Promise<number[]>) {
  const first = Math.floor(start / tileDurationMs);
  const levels: number[] = [];
  for (let tile = first; tile * tileDurationMs < end; tile++) {
    const part = await load(tile);
    if (!part.length) throw Error('Missing waveform tile');
    levels.push(...part);
  }
  // Preserve partial bins at the edges so the horizontal axis uses the exact clip times.
  const from = (start - first * tileDurationMs) / binMs;
  return {levels, from, to:from + (end - start) / binMs};
}

export function utteranceClipLevels(audio: AudioBuffer, start: number, end: number) {
  // LibriSpeech utterances are mono. Use the same 25 ms RMS scale as the AMI tiles.
  const samples = audio.getChannelData(0).subarray(Math.round(start * audio.sampleRate / 1000),
    Math.round(end * audio.sampleRate / 1000));
  const width = Math.max(1, Math.round(binMs * audio.sampleRate / 1000));
  const levels: number[] = [];
  for (let i = 0; i < samples.length; i += width) {
    const stop = Math.min(i + width, samples.length);
    let energy = 0;
    for (let j = i; j < stop; j++) energy += samples[j] ** 2;
    const rms = Math.sqrt(energy / (stop - i));
    levels.push(Math.round(100 * Math.min(1, (rms * 4) ** .65)));
  }
  return {levels, from:0, to:samples.length / width};
}

// Observers and in-flight requests belong to the current page of results.
export class ClipWaveforms {
  private readonly controller = new AbortController();
  private readonly tiles = new Map<string, Promise<number[]>>();
  private readonly utterances = new Map<string, Promise<AudioBuffer>>();
  private readonly slices = new WeakMap<HTMLCanvasElement, WaveformSlice>();
  private decoder?: OfflineAudioContext;
  private readonly observer = new IntersectionObserver(entries => {
    for (const {target, isIntersecting} of entries) {
      if (!isIntersecting) continue;
      this.observer.unobserve(target);
      const canvas = target as HTMLCanvasElement;
      void this.draw(canvas, this.slices.get(canvas)!);
    }
  }, {rootMargin:'160px'});

  constructor(private base: URL) {}

  track({dataset, media, start_ms, end_ms}: WaveformSlice) {
    const track = document.createElement('div');
    track.className = 'clip-waveform';
    track.setAttribute('aria-hidden', 'true');
    const strip = document.createElement('div');
    strip.className = 'clip-waveform-strip';
    const duration = end_ms - start_ms;
    strip.style.width = (100 * duration / panelMs) + '%';
    track.append(strip);
    for (let start = start_ms; start < end_ms; start += panelMs) {
      const end = Math.min(end_ms, start + panelMs);
      const canvas = document.createElement('canvas');
      canvas.style.width = (100 * (end - start) / duration) + '%';
      strip.append(canvas);
      this.slices.set(canvas, {dataset, media, start_ms:start, end_ms:end});
      this.observer.observe(canvas);
    }
    return track;
  }

  private tile(media: string, tile: number) {
    const key = media + '/' + tile;
    let request = this.tiles.get(key);
    if (!request) {
      request = waveformTile(this.base, media, tile, this.controller.signal);
      this.tiles.set(key, request);
      void request.catch(() => this.tiles.delete(key));
    }
    return request;
  }

  private async decode(media: string) {
    const response = await fetch(mediaUrl(this.base, media, false), {signal:this.controller.signal});
    if (!response.ok) throw Error('Audio unavailable');
    const bytes = await response.arrayBuffer();
    this.decoder ??= new OfflineAudioContext(1, 1, 16_000);
    return this.decoder.decodeAudioData(bytes);
  }

  private async levels({dataset, media, start_ms, end_ms}: WaveformSlice) {
    if (dataset === 'ami') return meetingClipLevels(start_ms, end_ms, tile => this.tile(media, tile));
    let audio = this.utterances.get(media);
    if (!audio) {
      audio = this.decode(media);
      this.utterances.set(media, audio);
      void audio.catch(() => this.utterances.delete(media));
    }
    return utteranceClipLevels(await audio, start_ms, end_ms);
  }

  private async draw(canvas: HTMLCanvasElement, clip: WaveformSlice) {
    const strip = canvas.parentElement!;
    try {
      const {levels, from, to} = await this.levels(clip);
      if (this.controller.signal.aborted) return;
      if (!levels.length) throw Error('Empty waveform');
      const {width, height} = canvas.getBoundingClientRect();
      canvas.width = Math.ceil(width * devicePixelRatio);
      canvas.height = Math.ceil(height * devicePixelRatio);
      const ctx = canvas.getContext('2d')!;
      ctx.scale(devicePixelRatio, devicePixelRatio);
      drawWaveform(ctx, levels, width, height, getComputedStyle(strip).getPropertyValue('--wave-color').trim(), from, to);
    } catch {
      if (this.controller.signal.aborted) return;
      const message = document.createElement('span');
      message.className = 'clip-waveform-error';
      message.style.width = canvas.style.width;
      message.textContent = 'Waveform unavailable';
      canvas.replaceWith(message);
    }
  }

  disconnect() {
    this.observer.disconnect();
    this.controller.abort();
  }
}
