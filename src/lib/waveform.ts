import { clock, type Passage } from './search';

const windowMs = 30_000;

export function meetingWaveform(duration: number, levels: number[]) {
  const scroll = document.getElementById('wave-scroll')!;
  const strip = document.getElementById('wave-strip')!;
  const panel = document.getElementById('wave-panel')!;
  const canvas = document.getElementById('wave-canvas') as HTMLCanvasElement;
  const ctx = canvas.getContext('2d')!;
  const head = document.getElementById('playhead')!;
  const label = document.getElementById('window-label')!;
  const viewport = document.getElementById('overview-window')!;
  const span = Math.min(duration, windowMs);
  let hits: Passage[] = [];
  let selected: Passage | undefined;
  let time = 0;
  let following = true;

  strip.style.width = (100 * duration / span) + '%';
  viewport.style.width = (100 * span / duration) + '%';
  const maxScroll = () => scroll.scrollWidth - scroll.clientWidth;
  function start() {
    const max = maxScroll();
    if (!max || scroll.scrollLeft <= 0) return 0;
    if (scroll.scrollLeft >= max - 1) return duration - span;
    return (duration - span) * scroll.scrollLeft / max;
  }
  function showHead() {
    const fraction = (time - start()) / span;
    head.hidden = fraction < 0 || fraction > 1;
    head.style.left = (fraction * 100) + '%';
  }

  function draw() {
    const width = scroll.clientWidth;
    if (!width) return;
    const height = panel.clientHeight;
    const ratio = window.devicePixelRatio || 1;
    panel.style.width = width + 'px';
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const from = start();
    const to = Math.min(duration, from + span);
    const plotHeight = height - 21;
    const center = plotHeight / 2;
    const x = (ms: number) => (ms - from) * width / span;
    const index = (ms: number) => Math.floor(levels.length * ms / duration);
    for (const hit of hits) {
      if (hit.end <= from || hit.start >= to) continue;
      const left = x(hit.start);
      const size = Math.max(1, x(hit.end) - left);
      ctx.fillStyle = hit === selected ? '#b6acec' : '#cbc4ef';
      ctx.fillRect(left, 0, size, plotHeight);
      ctx.fillStyle = '#685cb9';
      ctx.fillRect(left, plotHeight - 3, size, 3);
      ctx.fillRect(left, 0, Math.max(4, size), 4);
    }
    ctx.fillStyle = '#605e77';
    for (let px = 0; px < width; px += 2) {
      const first = index(from + px * span / width);
      const last = Math.min(levels.length - 1, index(from + (px + 2) * span / width));
      let level = 0;
      for (let i = first; i <= last; i++) level = Math.max(level, levels[i]);
      const amp = Math.max(.55, level / 100 * (center - 3));
      ctx.fillRect(px, center - amp, 1.3, 2 * amp);
    }
    ctx.fillStyle = '#62636d';
    ctx.font = '12px monospace';
    const tickMs = width < 300 ? 10000 : 5000;
    for (let t = Math.ceil(from / tickMs) * tickMs; t <= to; t += tickMs) {
      const px = x(t);
      ctx.fillRect(px, plotHeight + 1, 1, 3);
      const str = clock(t);
      ctx.fillText(str, Math.min(width - ctx.measureText(str).width, Math.max(0, px - 12)), height - 2);
    }
    label.textContent = clock(from) + '–' + clock(to);
    viewport.style.left = (100 * from / duration) + '%';
    showHead();
  }

  function centerOn(ms: number) {
    if (duration > span) scroll.scrollLeft = (ms - span / 2) * maxScroll() / (duration - span);
  }
  scroll.addEventListener('scroll', draw, { passive: true });
  scroll.addEventListener('pointerdown', () => { following = false; });
  scroll.addEventListener('wheel', event => {
    if (event.ctrlKey) return;
    following = false;
    if (Math.abs(event.deltaX) >= Math.abs(event.deltaY) || event.shiftKey) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scroll.clientWidth : 1;
    const before = scroll.scrollLeft;
    scroll.scrollLeft += event.deltaY * unit;
    if (scroll.scrollLeft !== before) event.preventDefault();
  }, { passive: false });
  scroll.addEventListener('keydown', event => {
    if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
    event.preventDefault();
    following = false;
    if (event.key === 'Home') scroll.scrollLeft = 0;
    else if (event.key === 'End') scroll.scrollLeft = scroll.scrollWidth;
    else scroll.scrollLeft += (event.key === 'ArrowLeft' ? -1 : 1) * scroll.clientWidth / 6;
  });
  new ResizeObserver(() => { if (following) centerOn(time); draw(); }).observe(scroll);
  return {
    matches(next: Passage[]) { hits = next; draw(); },
    selection(hit: Passage | undefined) {
      if (hit !== selected) { selected = hit; draw(); }
    },
    position(ms: number, seek: boolean) {
      time = ms;
      if (seek) following = true;
      if (following) centerOn(ms);
      showHead();
    },
  };
}
