import type {Passage} from './search';

interface Segment {file: string; start: number; end: number}
interface ScheduledAudio {
  node: AudioBufferSourceNode;
  at: number; // AudioContext seconds
  start: number; // absolute recording milliseconds
  end: number;
}

let sharedContext: AudioContext | undefined;

export class SegmentedPlayback {
  clip: Passage | null = null;
  playing = false;
  private offset = 0;
  private frame = 0;
  private request = new AbortController();
  private queue: ScheduledAudio[] = [];
  private segments?: Segment[];

  constructor(private source: URL, private duration: number, private paint: (jump: boolean) => void,
    private showError: (message: string) => void) {}

  get loading() { return this.playing && !this.queue.length; }
  get speed() { return this.playing && !this.loading ? 1 : 0; }

  get position() {
    // 'ended' callbacks can arrive after the next buffer has started.
    for (const item of this.queue.slice().reverse()) {
      const elapsed = item.node.context.currentTime - item.at;
      if (elapsed >= 0) return Math.min(item.end, item.start + elapsed * 1000);
    }
    return this.offset;
  }

  private tick = () => {
    this.paint(false);
    if (this.playing) this.frame = requestAnimationFrame(this.tick);
  };

  private stop() {
    this.request.abort();
    cancelAnimationFrame(this.frame);
    for (const {node} of this.queue) {
      node.onended = null;
      node.stop();
      node.disconnect();
    }
    this.queue = [];
    this.playing = false;
  }

  private async manifest(signal: AbortSignal): Promise<Segment[]> {
    if (this.segments) return this.segments;
    if (!this.source.pathname.endsWith('/segments.json')) {
      return [{file:this.source.href, start:0, end:this.duration}];
    }
    const response = await fetch(this.source, {signal});
    if (!response.ok) throw Error('Meeting manifest unavailable');
    const segments = await response.json();
    signal.throwIfAborted();
    this.segments = segments;
    return segments;
  }

  private async schedule(context: AudioContext, part: Segment, start: number, end: number,
    signal: AbortSignal, onEnd: () => void) {
    const response = await fetch(new URL(part.file, this.source), {signal});
    if (!response.ok) throw Error('Audio unavailable');
    const buffer = await context.decodeAudioData(await response.arrayBuffer());
    signal.throwIfAborted();
    const previous = this.queue.at(-1);
    const afterPrevious = previous ? previous.at + (previous.end - previous.start) / 1000 : 0;
    const at = Math.max(context.currentTime, afterPrevious);
    const node = context.createBufferSource();
    node.buffer = buffer;
    node.connect(context.destination);
    node.onended = () => {
      if (signal.aborted) return;
      node.disconnect();
      this.queue = this.queue.filter(item => item.node !== node);
      this.offset = Math.max(this.offset, end);
      onEnd();
      this.paint(false);
    };
    node.start(at, (start - part.start) / 1000, (end - start) / 1000);
    this.queue.push({node, at, start, end});
    this.paint(false);
  }

  async set(clip: Passage | null, ms: number, play: boolean) {
    this.stop();
    this.clip = clip;
    const from = clip?.start ?? 0;
    const to = clip?.end ?? this.duration;
    this.offset = Math.max(from, Math.min(ms, to));
    if (play && this.offset >= to) this.offset = from;
    this.playing = play;
    this.showError('');
    this.paint(true);
    if (!play) return;

    this.request = new AbortController();
    const {signal} = this.request;
    try {
      const context = sharedContext ??= new AudioContext();
      await context.resume();
      signal.throwIfAborted();
      const segments = await this.manifest(signal);
      signal.throwIfAborted();
      let cursor = this.offset;
      let index = segments.findIndex(s => s.start <= cursor && cursor < s.end);
      let fetching = false;

      // Keep one buffer ahead. A seek discards both scheduled nodes and pending downloads.
      const fill = async () => {
        if (fetching || signal.aborted) return;
        fetching = true;
        try {
          while (!signal.aborted && cursor < to && this.queue.length < 2) {
            const part = segments[index++];
            if (!part || part.start > cursor || part.end <= cursor) throw Error('Missing audio interval');
            const end = Math.min(part.end, to);
            await this.schedule(context, part, cursor, end, signal, () => {
              if (end >= to) this.stop();
              else void fill();
            });
            cursor = end;
          }
        } catch {
          this.failed(signal);
        } finally {
          fetching = false;
        }
      };
      this.tick();
      await fill();
    } catch {
      this.failed(signal);
    }
  }

  private failed(signal: AbortSignal) {
    if (signal.aborted) return;
    this.offset = this.position;
    this.stop();
    this.showError('Playback stopped. Press play to try again.');
    this.paint(false);
  }
}
