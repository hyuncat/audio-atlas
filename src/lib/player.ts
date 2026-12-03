import meeting from '../data/meeting.json';
import { clock, defaultQuery, search, type Passage } from './search';

function element<T extends HTMLElement = HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}
const audio = element<HTMLAudioElement>('audio');
const play = element<HTMLButtonElement>('play');
const query = element<HTMLInputElement>('query');
const form = element<HTMLFormElement>('search-form');
const seek = element<HTMLInputElement>('seek');
const timeline = element('plot');
const bands = element('bands');
const results = element<HTMLOListElement>('results');
const pages = element('pages');
const previous = element<HTMLButtonElement>('previous');
const next = element<HTMLButtonElement>('next');
const empty = element('empty');
const error = element('audio-error');
const duration = meeting.duration;
const pageSize = 8;
let hits: Passage[] = [];
let page = 0;
let selected: Passage | undefined;
let pendingTime: number | null = null;
let frame = 0;

let preparation: Promise<void> | undefined;
let playRequest = 0;

async function prepareAudio() {
  // A complete local blob supports random access even on static hosts that ignore Range.
  const response = await fetch(audio.dataset.source!);
  if (!response.ok) throw new Error('Audio download failed');
  const blob = await response.blob();
  const url = URL.createObjectURL(blob.slice(0, blob.size, 'audio/mp4'));
  try {
    await new Promise<void>((resolve, reject) => {
      const events = new AbortController();
      audio.addEventListener('loadedmetadata', () => {
        events.abort();
        resolve();
      }, { signal: events.signal });
      audio.addEventListener('error', () => {
        events.abort();
        reject(new Error('Audio could not be decoded'));
      }, { signal: events.signal });
      audio.src = url;
    });
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

async function playAudio() {
  const request = ++playRequest;
  error.hidden = true;
  const label = element('player-label');
  if (!preparation) {
    label.textContent = 'Loading audio…';
    preparation = prepareAudio().catch(reason => {
      preparation = undefined;
      throw reason;
    });
  }
  try {
    await preparation;
    if (request !== playRequest) return;
    if (pendingTime !== null) {
      audio.currentTime = pendingTime / 1000;
      pendingTime = null;
    }
    await audio.play();
  } catch (reason) {
    if (request !== playRequest || (reason instanceof DOMException && reason.name === 'AbortError')) return;
    error.textContent = 'Playback could not start. Press play to try again.';
    error.hidden = false;
  } finally {
    if (request === playRequest) label.textContent = 'Full meeting';
  }
}
function seekTo(ms: number) {
  const safeTime = Math.max(0, Math.min(duration, ms));
  if (audio.readyState >= HTMLMediaElement.HAVE_METADATA) {
    pendingTime = null;
    audio.currentTime = safeTime / 1000;
  } else {
    pendingTime = safeTime;
  }
  paintTime(safeTime);
}
audio.addEventListener('error', () => {
  error.textContent = 'The meeting audio could not load. Reload the page to try again.';
  error.hidden = false;
});
function jump(hit: Passage, reveal = false) {
  selected = hit;
  if (reveal) {
    page = Math.floor(hits.indexOf(hit) / pageSize);
    renderPage();
  }
  seekTo(hit.start);
  playAudio();
}
function paintSelection() {
  for (const button of results.querySelectorAll<HTMLButtonElement>('.passage')) {
    const chosen = Number(button.dataset.start) === selected?.start;
    button.classList.toggle('selected', chosen);
    if (chosen) button.setAttribute('aria-current', 'true');
    else button.removeAttribute('aria-current');
  }
  for (const mark of bands.children) {
    (mark as HTMLElement).classList.toggle('selected', Number((mark as HTMLElement).dataset.start) === selected?.start);
  }
}
function paintTime(ms = pendingTime ?? (audio.currentTime * 1000)) {
  const time = clock(ms);
  const elapsed = element('elapsed');
  if (elapsed.textContent !== time) elapsed.textContent = time;
  seek.value = String(ms);
  seek.setAttribute('aria-valuetext', time + ' of ' + clock(duration));
  element('playhead').style.left = (100 * ms / duration) + '%';
  const current = hits.find(hit => hit.start <= ms && ms < hit.end);
  if (current) selected = current;
  // Selection stays visible after a short match ends so listeners can read it.
  if (bands.dataset.active !== String(selected?.start)) {
    paintSelection();
    bands.dataset.active = String(selected?.start);
  }
}
function tick() {
  paintTime();
  if (!audio.paused && !audio.ended) frame = requestAnimationFrame(tick);
}
play.addEventListener('click', () => audio.paused ? playAudio() : audio.pause());
audio.addEventListener('play', () => {
  play.setAttribute('aria-label', 'Pause meeting');
  play.classList.add('playing');
  cancelAnimationFrame(frame);
  tick();
});
audio.addEventListener('pause', () => {
  play.setAttribute('aria-label', 'Play meeting');
  play.classList.remove('playing');
  cancelAnimationFrame(frame);
  paintTime();
});
audio.addEventListener('timeupdate', () => paintTime());
audio.addEventListener('seeked', () => paintTime());

function make(tag: string, className: string, value: string) {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = value;
  return node;
}
function renderPage() {
  results.replaceChildren();
  for (const hit of hits.slice(page * pageSize, (page + 1) * pageSize)) {
    const row = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'passage';
    button.dataset.start = String(hit.start);
    const start = clock(hit.start, true);
    const length = ((hit.end - hit.start) / 1000).toFixed(2) + ' s';
    button.setAttribute('aria-label', 'Play passage at ' + start + ', ' + length + ' overlap, speakers ' + hit.voices.map(v => v.speaker).join(', '));
    const time = make('span', 'stamp', start);
    const transcript = make('span', 'transcript', '');
    for (const voice of hit.voices) {
      const line = make('span', 'voice', '');
      const speaker = make('span', 'speaker', voice.speaker);
      speaker.title = 'Speaker ' + voice.speaker;
      const words = make('span', 'words', '');
      if (voice.before) words.append(voice.before + ' ');
      words.append(make('strong', '', voice.during));
      if (voice.after) words.append(' ' + voice.after);
      line.append(speaker, words);
      transcript.append(line);
    }
    const lengthLabel = make('span', 'length', length);
    lengthLabel.title = 'Duration of overlap';
    button.append(time, transcript, lengthLabel);
    button.addEventListener('click', () => jump(hit));
    row.append(button);
    results.append(row);
  }
  pages.hidden = hits.length <= pageSize;
  previous.disabled = page === 0;
  next.disabled = (page + 1) * pageSize >= hits.length;
  element('page-range').textContent = (page * pageSize + 1) + '–' + Math.min(hits.length, (page + 1) * pageSize) + ' of ' + hits.length;
  paintSelection();
}
function goPage(offset: number) {
  page += offset;
  renderPage();
  const heading = element('matches-title');
  heading.scrollIntoView({block: 'start'});
  heading.focus({preventScroll: true});
}
element('matches-title').tabIndex = -1;
previous.addEventListener('click', () => goPage(-1));
next.addEventListener('click', () => goPage(1));

function run(text: string, updateAddress: boolean) {
  query.value = text;
  const found = search(text, meeting.tiers);
  hits = found ?? [];
  selected = undefined;
  page = 0;
  const total = hits.length;
  element('count').textContent = total + (total === 1 ? ' match' : ' matches');
  empty.hidden = total > 0;
  if (!total) {
    empty.textContent = !text.trim() ? 'Enter a query to search this meeting.'
      : found === null ? 'Try “overlapping speech”, “overlap over 1 second”, or “three speakers at once”.'
      : 'No passages match this query. Try a shorter duration or fewer speakers.';
  }
  bands.replaceChildren();
  for (const hit of hits) {
    const mark = document.createElement('i');
    mark.dataset.start = String(hit.start);
    mark.style.left = (100 * hit.start / duration) + '%';
    mark.style.width = (100 * (hit.end - hit.start) / duration) + '%';
    bands.append(mark);
  }
  if (updateAddress) {
    const url = new URL(location.href);
    url.searchParams.set('q', text);
    if (url.href !== location.href) history.pushState(null, '', url);
  }
  renderPage();
  paintTime();
}
form.addEventListener('submit', event => { event.preventDefault(); run(query.value.trim(), true); });
for (const option of document.querySelectorAll<HTMLButtonElement>('button[data-query]')) {
  option.addEventListener('click', () => run(option.dataset.query!, true));
}
const queryFromAddress = () => new URL(location.href).searchParams.get('q') ?? defaultQuery;
window.addEventListener('popstate', () => run(queryFromAddress(), false));
run(queryFromAddress(), false);

// The same surface supports scrubbing and selecting narrow, sub-pixel matches.
let pressX: number | null = null;
let dragged = false;
function position(x: number) {
  const rect = timeline.getBoundingClientRect();
  return Math.max(0, Math.min(1, (x - rect.left) / rect.width)) * duration;
}
function nearestHit(ms: number) {
  const radius = 3 * duration / timeline.getBoundingClientRect().width;
  let nearest: Passage | undefined;
  let distance = Infinity;
  for (const hit of hits) {
    const gap = Math.max(hit.start - ms, ms - hit.end, 0);
    if (gap < distance && gap <= radius) { nearest = hit; distance = gap; }
  }
  return nearest;
}
seek.addEventListener('pointerdown', event => {
  if (event.button !== 0 || !event.isPrimary) return;
  event.preventDefault();
  seek.focus({preventScroll: true});
  seek.setPointerCapture(event.pointerId);
  pressX = event.clientX;
  dragged = false;
});
seek.addEventListener('pointermove', event => {
  if (pressX === null) return;
  if (Math.abs(event.clientX - pressX) > 3) dragged = true;
  if (dragged) seekTo(position(event.clientX));
});
seek.addEventListener('pointerup', event => {
  if (pressX === null) return;
  pressX = null;
  const time = position(event.clientX);
  const hit = !dragged && nearestHit(time);
  if (hit) jump(hit, true);
  else seekTo(time);
});
seek.addEventListener('pointercancel', () => { pressX = null; });
seek.addEventListener('input', () => seekTo(Number(seek.value)));
seek.addEventListener('keydown', event => {
  if (['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp'].includes(event.key)) {
    event.preventDefault();
    const forward = event.key === 'ArrowRight' || event.key === 'ArrowUp';
    seekTo(Number(seek.value) + (forward ? 5000 : -5000));
  }
});
