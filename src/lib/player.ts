import type {Clip} from './clip-card';
import type {LibraryPlayer} from './library-player';
import {clock, type Passage} from './search';
import {meetingTransport} from './transport';

interface Controls {
  row: HTMLElement;
  button: HTMLButtonElement;
  seek: HTMLInputElement;
  elapsed: HTMLElement;
  error: HTMLElement;
  waveform?: HTMLElement;
}

export class ClipPlayer {
  private audio?: HTMLAudioElement;
  private playback?: ReturnType<typeof meetingTransport>;
  private offset = 0;
  private resume = false;
  private readonly span: Passage;
  private readonly length: number;
  private readonly name: string;

  constructor(private clip: Clip, private group: LibraryPlayer, private controls: Controls) {
    this.length = clip.end - clip.start;
    // The source clock for a lossless overlap WAV begins at zero.
    const start = clip.cut ? 0 : clip.start;
    this.span = {start, end:start + this.length, fullSource:true, voices:[]};
    this.name = clip.datasetName + ' · ' + clip.recordingId + ' at ' + clock(clip.start, true);
    const {button, seek} = controls;
    button.type = 'button';
    button.onclick = () => this.playback?.playing ? this.group.pause() : this.play();
    seek.type = 'range';
    seek.min = '0';
    seek.max = String(this.length);
    seek.step = '1';
    seek.setAttribute('aria-label', 'Seek within ' + this.name);
    seek.oninput = () => this.scrub(seek.valueAsNumber);
    seek.onchange = () => this.finishScrub();
    seek.onpointercancel = () => { this.resume = false; };
    seek.onkeydown = event => {
      if (!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      const step = Math.max(1, Math.min(100, Math.round(this.length / 20)));
      seek.value = String(this.offset + (['ArrowRight','ArrowUp'].includes(event.key) ? step : -step));
      this.scrub(seek.valueAsNumber);
      this.finishScrub();
    };
    this.paint();
  }

  private scrub(value: number) {
    this.resume ||= !!this.playback?.playing;
    this.offset = value;
    if (this.playback) void this.playback.set(this.span, this.span.start + value, false);
    else this.paint();
  }

  private finishScrub() {
    if (this.resume && this.offset < this.length) this.play();
    this.resume = false;
  }

  private play() {
    this.group.select(this);
    if (!this.audio) {
      this.audio = new Audio();
      this.audio.preload = 'metadata';
      this.audio.dataset.stream = 'true';
      this.audio.dataset.source = this.clip.source.href;
      this.playback = meetingTransport(this.audio, this.span.end, () => {
        this.offset = this.playback!.position - this.span.start;
        this.paint();
      }, message => { this.controls.error.textContent = message; });
    }
    void this.playback!.set(this.span, this.span.start + this.offset, true);
  }

  stop() {
    this.resume = false;
    if (!this.playback || !this.audio) return;
    void this.playback.set(this.span, this.playback.position, false);
    this.playback = undefined;
    this.audio.removeAttribute('src');
    this.audio.load();
    this.audio = undefined;
  }

  private paint() {
    const {row, button, seek, elapsed} = this.controls;
    const playing = this.playback?.playing ?? false;
    const seconds = (this.offset / 1000).toFixed(2);
    seek.value = String(Math.round(this.offset));
    this.controls.waveform?.style.setProperty('--clip-position', 100 * seek.valueAsNumber / (this.length || 1) + '%');
    seek.setAttribute('aria-valuetext', seconds + ' seconds');
    elapsed.textContent = seconds + ' / ' + (this.length / 1000).toFixed(2) + ' s';
    button.setAttribute('aria-label', (playing ? 'Pause ' : 'Play ') + this.name);
    button.classList.toggle('playing', playing);
    row.classList.toggle('selected', playing);
  }
}
