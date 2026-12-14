import type { Passage } from './search';
import {staticLibrary} from './library-assets';
import {SegmentedPlayback} from './segmented-playback';

// Both transports use absolute recording times for the full meeting and every clip.
export function meetingTransport(audio: HTMLAudioElement, duration: number,
  paint: (jump: boolean) => void, showError: (message: string) => void) {
  const full = new URL(audio.dataset.source!, document.baseURI);
  if (staticLibrary) return new SegmentedPlayback(full, duration, paint, showError);
  const clips = audio.dataset.clips && new URL(audio.dataset.clips, document.baseURI);
  const files = new Map<string, Promise<string>>();
  let request = new AbortController();
  let frame = 0;
  let clip: Passage | null = null;
  let position = 0;
  let playing = false;
  let loading = false;
  let waiting = false;
  let motionStartsAt = 0;

  const mediaOrigin = () => clip && !clip.fullSource ? clip.start : 0;
  audio.addEventListener('waiting', () => { waiting = true; });
  audio.addEventListener('playing', () => {
    waiting = false;
    // Some devices report "playing" before the output clock begins advancing.
    motionStartsAt = mediaOrigin() + audio.currentTime * 1000 + 40;
  });

  function file(url: URL) {
    let ready = files.get(url.href);
    if (!ready) {
      ready = fetch(url).then(async response => {
        if (!response.ok) throw new Error('Audio request failed');
        const data = await response.blob();
        const mime = url.href === full.href ? 'audio/mp4' : 'audio/wav';
        return URL.createObjectURL(data.slice(0, data.size, mime));
      }).catch(reason => { files.delete(url.href); throw reason; });
      files.set(url.href, ready);
    }
    return ready;
  }

  function load(url: string, signal: AbortSignal) {
    if (audio.src === url && !audio.error && audio.readyState >= HTMLMediaElement.HAVE_METADATA) return;
    return new Promise<void>((resolve, reject) => {
      const done = (event: Event) => {
        audio.removeEventListener('loadedmetadata', done);
        audio.removeEventListener('error', done);
        signal.removeEventListener('abort', done);
        if (event.type === 'loadedmetadata') resolve();
        else reject(new Error(event.type));
      };
      audio.addEventListener('loadedmetadata', done);
      audio.addEventListener('error', done);
      signal.addEventListener('abort', done);
      audio.src = url;
    });
  }

  function tick() {
    if (!playing || loading) return;
    position = Math.min(clip?.end ?? duration, mediaOrigin() + audio.currentTime * 1000);
    if (clip?.fullSource && position >= clip.end) {
      audio.pause();
      playing = false;
    }
    paint(false);
    if (playing) frame = requestAnimationFrame(tick);
  }
  audio.addEventListener('timeupdate', () => {
    if (!playing || loading) return;
    const end = clip?.end ?? duration;
    position = Math.min(end, mediaOrigin() + audio.currentTime * 1000);
    if (clip?.fullSource && position >= end) {
      audio.pause();
      playing = false;
      cancelAnimationFrame(frame);
    }
    paint(false);
  });
  audio.addEventListener('ended', () => {
    if (!playing || loading || !audio.ended) return;
    position = clip?.end ?? duration;
    playing = false;
    cancelAnimationFrame(frame);
    paint(false);
  });
  audio.addEventListener('error', () => {
    if (!playing || loading) return;
    playing = false;
    cancelAnimationFrame(frame);
    showError('Playback stopped. Press play to try again.');
    paint(false);
  });

  async function set(next: Passage | null, ms: number, start: boolean) {
    if (playing && !loading && !audio.paused && next === clip && !start && ms === position) {
      ms = mediaOrigin() + audio.currentTime * 1000;
    }
    request.abort();
    request = new AbortController();
    const { signal } = request;
    cancelAnimationFrame(frame);
    audio.pause();
    clip = next;
    const from = clip?.start ?? 0;
    const to = clip?.end ?? duration;
    position = Math.max(from, Math.min(to, ms));
    if (start && position >= to) position = from;
    playing = start;
    loading = start;
    waiting = false;
    showError('');
    paint(true);
    if (!start) return;
    try {
      const source = clips && clip && !clip.fullSource ? new URL(clip.start + '-' + clip.end + '.wav', clips) : full;
      const url = audio.dataset.stream === 'true' ? source.href : await file(source);
      if (signal.aborted) return;
      await load(url, signal);
      if (signal.aborted) return;
      audio.currentTime = (position - mediaOrigin()) / 1000;
      await audio.play();
      if (signal.aborted) return;
      loading = false;
      if (audio.ended) {
        position = to;
        playing = false;
        paint(false);
      } else tick();
    } catch {
      if (signal.aborted) return;
      loading = false;
      playing = false;
      showError('Playback could not start. Press play to try again.');
      paint(false);
    }
  }

  return {
    set,
    get clip() { return clip; },
    get position() { return position; },
    get playing() { return playing; },
    get loading() { return loading; },
    get speed() {
      return playing && !loading && !waiting && !audio.paused && !audio.seeking && position >= motionStartsAt
        ? audio.playbackRate : 0;
    },
  };
}
