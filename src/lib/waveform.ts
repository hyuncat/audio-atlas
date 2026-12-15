import { clock, type Passage } from './search';

export const tileDurationMs = 30_000;
const anchor = 0.2;

// A continuous silhouette avoids flicker from narrow spaced bars drifting across pixels.
export function drawWaveform(ctx: CanvasRenderingContext2D, levels: number[], width: number, height: number,
  color: string, from = 0, to = levels.length) {
  if (!levels.length || width <= 0 || height <= 0 || to <= from) return;
  const center = height / 2;
  const peaks: number[] = [];
  const binsPerPixel = (to - from) / width;
  for (let x = 0; x < width; x++) {
    const first = Math.floor(from + x * binsPerPixel);
    const end = Math.ceil(Math.min(to, from + (x + 1) * binsPerPixel));
    let level = 0;
    for (let i = first; i < Math.min(levels.length, end); i++) level = Math.max(level, levels[i]);
    peaks.push(Math.max(.55, level / 100 * (center - 3)));
  }
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(0, center - peaks[0]);
  for (let x = 0; x < peaks.length; x++) ctx.lineTo(x, center - peaks[x]);
  ctx.lineTo(width, center - peaks[peaks.length - 1]);
  ctx.lineTo(width, center + peaks[peaks.length - 1]);
  for (let x = peaks.length - 1; x >= 0; x--) ctx.lineTo(x, center + peaks[x]);
  ctx.fill();
}

export function meetingWaveform(duration: number, loadLevels: (tile: number) => Promise<number[]>) {
  const scroll = document.getElementById('wave-scroll')!;
  const strip = document.getElementById('wave-strip')!;
  const panel = document.getElementById('wave-panel')!;
  const ink = document.getElementById('wave-ink')!;
  const palette = getComputedStyle(ink);
  const waveColor = palette.getPropertyValue('--wave-color').trim();
  const tickColor = palette.color;
  const head = document.getElementById('playhead')!;
  const label = document.getElementById('window-label')!;
  const viewport = document.getElementById('overview-window')!;
  const span = Math.min(duration, tileDurationMs);
  const tiles = new Map<number, ReturnType<typeof createTile>>();
  let matches: Passage[] = [];
  let selected: Passage | undefined;
  let width = 0;
  let height = 0;
  let maxScroll = 0;
  let tileAt = -Infinity;
  let time = 0;
  let focus = 0;
  let following = true;
  let lastBarUpdate = -Infinity;
  let motion: Animation | undefined;
  let motionFrom = 0;
  let motionRate = 0;
  let lastClockCheck = 0;

  // End padding lets the playhead stay at one fifth even at the start and end.
  strip.style.width = (100 * (duration + span) / span) + '%';

  function createTile(n: number) {
    const tile = document.createElement('div');
    tile.className = 'wave-tile';
    tile.style.left = n * width + 'px';
    const from = n * span;
    const to = Math.min(duration, from + span);
    const marks = new Map<Passage, HTMLElement>();
    for (const hit of matches) {
      if (hit.start >= to || hit.end <= from) continue;
      const mark = document.createElement('i');
      mark.style.left = 100 * (Math.max(from, hit.start) - from) / span + '%';
      mark.style.width = 100 * (Math.min(to, hit.end) - Math.max(from, hit.start)) / span + '%';
      mark.classList.toggle('selected', hit === selected);
      marks.set(hit, mark);
      tile.append(mark);
    }
    const canvas = document.createElement('canvas');
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.ceil(width * ratio);
    canvas.height = Math.ceil(height * ratio);
    const ctx = canvas.getContext('2d')!;
    ctx.scale(canvas.width / width, canvas.height / height);
    const plotHeight = height - 21;
    const plotWidth = (to - from) * width / span;
    void loadLevels(n).then(levels => {
      if (!canvas.isConnected || !levels.length) return;
      drawWaveform(ctx, levels, plotWidth, plotHeight, waveColor);
    }).catch(() => { document.getElementById('wave-error')!.hidden = false; });
    ctx.fillStyle = tickColor;
    ctx.font = '12px monospace';
    const tickMs = width < 300 ? 10_000 : 5_000;
    for (let t = from; t < to; t += tickMs) {
      const x = (t - from) * width / span;
      ctx.fillRect(x, plotHeight + 1, 1, 3);
      ctx.fillText(clock(t), x + 2, height - 2);
    }
    tile.append(canvas);
    ink.append(tile);
    return { tile, marks };
  }

  function clearTiles() {
    ink.replaceChildren();
    tiles.clear();
    tileAt = -Infinity;
  }

  function transform(ms: number) {
    return `translate3d(${(anchor - ms / span) * width}px,0,0)`;
  }

  function stopMotion() {
    ink.style.transform = transform(focus);
    motion?.cancel();
    motion = undefined;
  }

  function syncMotion(speed: number, until: number, now: number) {
    if (!following || !width || speed <= 0 || until <= time) {
      if (motion) stopMotion();
      return;
    }
    if (motion && motionRate === speed) {
      if (now - lastClockCheck < 300) return;
      lastClockCheck = now;
      const drift = time - (motionFrom + Number(motion.currentTime));
      // Ease small clock differences out over the next second. A hard reset
      // is only needed after a clock discontinuity, e.g. a suspended tab.
      if (Math.abs(drift) < 450) {
        const correction = Math.abs(drift) < 20 ? 0 : Math.max(-.15, Math.min(.15, drift / 1000));
        const rate = speed * (1 + correction);
        if (Math.abs(motion.playbackRate - rate) > .005) motion.updatePlaybackRate(rate);
        return;
      }
    }
    // Only the audio clock establishes or corrects the animation. Between checks
    // the compositor can advance it even when JavaScript misses a display frame.
    stopMotion();
    motionFrom = time;
    motionRate = speed;
    lastClockCheck = now;
    motion = ink.animate([{ transform: transform(time) }, { transform: transform(until) }],
      { duration: until - time, fill: 'forwards', easing: 'linear' });
    motion.playbackRate = speed;
  }

  function show() {
    if (!width) return;
    const from = focus - anchor * span;
    const first = Math.floor(from / span);
    if (tileAt !== first) {
      tileAt = first;
      for (const [n, entry] of tiles) {
        if (n < first - 1 || n > first + 2) { entry.tile.remove(); tiles.delete(n); }
      }
      for (let n = Math.max(0, first - 1); n <= first + 2 && n * span < duration; n++) {
        if (!tiles.has(n)) tiles.set(n, createTile(n));
      }
    }
    if (!motion) ink.style.transform = transform(focus);
    const fraction = following ? anchor : (time - from) / span;
    head.hidden = fraction < 0 || fraction > 1;
    head.style.left = (fraction * 100) + '%';
    const lo = Math.max(0, from);
    const hi = Math.min(duration, from + span);
    const range = clock(lo) + '–' + clock(hi);
    if (label.textContent !== range) label.textContent = range;
    viewport.style.left = (100 * lo / duration) + '%';
    viewport.style.width = (100 * (hi - lo) / duration) + '%';
  }

  function syncScrollbar() {
    scroll.scrollLeft = maxScroll * focus / duration;
  }
  function pan() {
    if (!following) return;
    following = false;
    stopMotion();
    syncScrollbar();
  }
  scroll.addEventListener('scroll', () => {
    if (following || !maxScroll) return;
    focus = Math.max(0, Math.min(duration, duration * scroll.scrollLeft / maxScroll));
    show();
  }, { passive: true });
  scroll.addEventListener('pointerdown', pan);
  scroll.addEventListener('wheel', event => {
    if (event.ctrlKey) return;
    pan();
    if (Math.abs(event.deltaX) >= Math.abs(event.deltaY) || event.shiftKey) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? width : 1;
    const before = scroll.scrollLeft;
    scroll.scrollLeft += event.deltaY * unit;
    if (scroll.scrollLeft !== before) event.preventDefault();
  }, { passive: false });
  scroll.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    pan();
    if (event.key === 'Home') scroll.scrollLeft = 0;
    else if (event.key === 'End') scroll.scrollLeft = maxScroll;
    else scroll.scrollLeft += (event.key === 'ArrowLeft' ? -1 : 1) * width / 6;
  });
  new ResizeObserver(([entry]) => {
    width = entry.contentRect.width;
    height = entry.contentRect.height;
    maxScroll = scroll.scrollWidth - scroll.clientWidth;
    stopMotion();
    clearTiles();
    show();
    syncScrollbar();
  }).observe(panel);

  return {
    matches(hits: Passage[]) {
      matches = hits;
      selected = undefined;
      clearTiles();
      show();
    },
    selection(hit: Passage | undefined) {
      if (hit === selected) return;
      for (const { marks } of tiles.values()) {
        if (selected) marks.get(selected)?.classList.remove('selected');
        if (hit) marks.get(hit)?.classList.add('selected');
      }
      selected = hit;
    },
    position(ms: number, jump: boolean, speed: number, until: number) {
      time = ms;
      if (jump) following = true;
      if (following) focus = ms;
      const now = performance.now();
      if (jump) stopMotion();
      syncMotion(speed, until, now);
      if (!jump && speed > 0 && now - lastBarUpdate < 100) return;
      lastBarUpdate = now;
      show();
      if (following) syncScrollbar();
    },
  };
}
