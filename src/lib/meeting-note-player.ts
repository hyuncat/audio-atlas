import {clock, type Passage} from './search';
import {meetingTransport} from './transport';
import {meetingWaveform} from './waveform';
import {mediaUrl, staticLibrary} from './library-assets';

export class MeetingNotePlayer {
  private readonly playback: ReturnType<typeof meetingTransport>;
  private readonly wave: ReturnType<typeof meetingWaveform>;
  private readonly play = document.querySelector<HTMLButtonElement>('#play')!;
  private readonly seek = document.querySelector<HTMLInputElement>('#seek')!;
  private readonly elapsed = document.getElementById('elapsed')!;

  constructor(base: URL, media: string, duration: number, matches: Passage[], initial: number, beforePlay: () => void) {
    const audio = document.querySelector<HTMLAudioElement>('#audio')!;
    audio.dataset.source = mediaUrl(base, media, true).href;
    this.wave = meetingWaveform(duration, async tile => {
      const file = staticLibrary ? tile + '.json' : String(tile);
      const response = await fetch(new URL('library-assets/waveform/' + media + '/' + file, base));
      if (!response.ok) throw Error('Waveform unavailable');
      return response.json();
    });
    this.wave.matches(matches);
    this.playback = meetingTransport(audio, duration, jump => {
      const {position, playing, speed, clip} = this.playback;
      this.wave.position(position, jump, speed, clip?.end ?? duration);
      this.wave.selection(clip ?? matches.find(m => m.start <= position && m.end > position));
      this.seek.value = String(position);
      this.seek.setAttribute('aria-valuetext', clock(position));
      this.elapsed.textContent = clock(position);
      this.play.classList.toggle('playing', playing);
      this.play.setAttribute('aria-label', playing ? 'Pause playback' : 'Play full meeting');
    }, message => {
      const error = document.getElementById('audio-error')!;
      error.textContent = message;
      error.hidden = !message;
    });
    this.seek.max = String(duration);
    document.getElementById('duration')!.textContent = clock(duration);
    const ruler = document.getElementById('ruler')!;
    for (const fraction of [0, .25, .5, .75, 1]) {
      const tick = document.createElement('span');
      tick.style.left = 100 * fraction + '%';
      tick.className = fraction === 0 ? 'first' : fraction === 1 ? 'last' : '';
      tick.textContent = clock(fraction * duration);
      ruler.append(tick);
    }
    const bands = document.getElementById('bands')!;
    for (const match of matches) {
      const mark = document.createElement('i');
      mark.style.left = 100 * match.start / duration + '%';
      mark.style.width = 100 * (match.end - match.start) / duration + '%';
      bands.append(mark);
    }
    document.getElementById('legend')!.hidden = !matches.length;
    this.play.onclick = () => {
      beforePlay();
      void this.playback.set(null, this.playback.position, !this.playback.playing);
    };
    let resume = false;
    this.seek.oninput = () => {
      resume ||= this.playback.playing;
      void this.playback.set(null, this.seek.valueAsNumber, false);
    };
    this.seek.onchange = () => {
      if (resume) beforePlay();
      void this.playback.set(null, this.seek.valueAsNumber, resume);
      resume = false;
    };
    window.addEventListener('pagehide', () => void this.playback.set(null, this.playback.position, false));
    void this.playback.set(null, initial, false);
  }

  pause() {
    if (this.playback.playing) void this.playback.set(null, this.playback.position, false);
  }
}
