import { meetingWaveform } from './waveform';
import { meetingTransport } from './transport';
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
const bands = element('bands');
const results = element<HTMLOListElement>('results');
const pages = element('pages');
const previous = element<HTMLButtonElement>('previous');
const next = element<HTMLButtonElement>('next');
const empty = element('empty');
const error = element('audio-error');
const duration = meeting.duration;
const waveform = meetingWaveform(duration, meeting.waveform);
const pageSize = 8;
let hits: Passage[] = [];
let page = 0;
let selected: Passage | undefined;
const playback = meetingTransport(audio, duration, paint, message => {
  error.textContent = message;
  error.hidden = !message;
});
interface Row {
  hit: Passage;
  row: HTMLLIElement;
  button: HTMLButtonElement;
  slider: HTMLInputElement;
  elapsed: HTMLElement;
}
const rows: Row[] = [];

function paint(jump: boolean) {
  const { position, playing, clip } = playback;
  element('elapsed').textContent = clock(position);
  element('player-label').textContent = playback.loading ? 'Loading audio…' : 'Full meeting';
  seek.value = String(position);
  seek.setAttribute('aria-valuetext', clock(position, true) + ' of ' + clock(duration));
  play.classList.toggle('playing', playing);
  play.setAttribute('aria-label', playing ? 'Pause playback' : 'Play full meeting');
  selected = clip ?? hits.find(hit => hit.start <= position && position < hit.end);
  waveform.position(position, jump);
  waveform.selection(selected);
  if (bands.dataset.active !== String(selected?.start)) {
    for (const mark of bands.children) {
      mark.classList.toggle('selected', (mark as HTMLElement).dataset.start === String(selected?.start));
    }
    bands.dataset.active = String(selected?.start);
  }
  for (const r of rows) {
    const active = clip === r.hit;
    const within = r.hit === selected;
    const offset = active || within ? Math.max(0, Math.min(position - r.hit.start, r.hit.end - r.hit.start)) : 0;
    const seconds = (offset / 1000).toFixed(2);
    r.row.classList.toggle('selected', within);
    r.button.classList.toggle('playing', active && playing);
    r.button.setAttribute('aria-label', (active && playing ? 'Pause passage at ' : 'Play passage at ') + clock(r.hit.start, true));
    r.elapsed.textContent = seconds;
    r.slider.value = String(Math.round(offset));
    r.slider.setAttribute('aria-valuetext', seconds + ' seconds of ' + ((r.hit.end - r.hit.start) / 1000).toFixed(2));
  }
}

play.addEventListener('click', () => {
  if (playback.playing) void playback.set(playback.clip, playback.position, false);
  else void playback.set(null, playback.position, true);
});

// Scrubbing previews the position immediately, then resumes only if audio was playing.
function connectSeek(slider: HTMLInputElement, clip: Passage | null) {
  const from = clip?.start ?? 0;
  let resume: boolean | undefined;
  slider.addEventListener('input', () => {
    resume ??= playback.playing;
    void playback.set(clip, from + Number(slider.value), false);
  });
  slider.addEventListener('change', () => {
    const offset = Number(slider.value);
    if (resume && offset < Number(slider.max)) void playback.set(clip, from + offset, true);
    resume = undefined;
  });
  slider.addEventListener('click', () => {
    if (clip && playback.clip !== clip) void playback.set(clip, from + Number(slider.value), false);
  });
  slider.addEventListener('pointercancel', () => { resume = undefined; });
  slider.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    const step = clip ? Math.max(1, Math.min(100, Math.round((clip.end - clip.start) / 20))) : 5000;
    const direction = ['ArrowRight', 'ArrowUp'].includes(event.key) ? 1 : -1;
    const offset = Math.max(0, Math.min(Number(slider.max), Number(slider.value) + direction * step));
    void playback.set(clip, from + offset, playback.playing && offset < Number(slider.max));
  });
}
connectSeek(seek, null);
function make(tag: string, className: string, value: string) {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = value;
  return node;
}
function renderPage() {
  results.replaceChildren();
  rows.length = 0;
  for (const hit of hits.slice(page * pageSize, (page + 1) * pageSize)) {
    const row = document.createElement('li');
    row.className = 'passage';
    const start = clock(hit.start, true);
    const length = hit.end - hit.start;
    const stamp = make('span', 'stamp', start);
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
    const controls = make('div', 'clip-controls', '');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'clip-play';
    const slider = document.createElement('input');
    slider.type = 'range';
    slider.className = 'clip-seek';
    slider.min = '0';
    slider.step = '1';
    slider.max = String(length);
    slider.value = '0';
    slider.setAttribute('aria-label', 'Seek in passage at ' + start);
    const elapsed = make('span', '', '0.00');
    const time = make('span', 'clip-time', '');
    time.append(elapsed, ' / ' + (length / 1000).toFixed(2) + ' s');
    controls.append(button, slider, time);
    function toggle() {
      const same = playback.clip === hit;
      void playback.set(hit, same ? playback.position : hit.start, !(same && playback.playing));
    }
    button.addEventListener('click', toggle);
    row.addEventListener('click', event => {
      if (!controls.contains(event.target as Node)) toggle();
    });
    connectSeek(slider, hit);
    row.append(stamp, transcript, controls);
    results.append(row);
    rows.push({ hit, row, button, slider, elapsed });
  }
  pages.hidden = hits.length <= pageSize;
  previous.disabled = page === 0;
  next.disabled = (page + 1) * pageSize >= hits.length;
  element('page-range').textContent = (page * pageSize + 1) + '–' + Math.min(hits.length, (page + 1) * pageSize) + ' of ' + hits.length;
  paint(false);
}
function goPage(offset: number) {
  if (playback.clip) void playback.set(null, playback.position, false);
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
  if (playback.clip) void playback.set(null, playback.position, false);
  selected = undefined;
  waveform.matches(hits);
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
  if (!playback.playing && hits.length && !hits.some(hit => hit.start <= playback.position && playback.position < hit.end)) {
    void playback.set(null, hits[0].start, false);
  }
  renderPage();
}
form.addEventListener('submit', event => { event.preventDefault(); run(query.value.trim(), true); });
for (const option of document.querySelectorAll<HTMLButtonElement>('button[data-query]')) {
  option.addEventListener('click', () => run(option.dataset.query!, true));
}
const queryFromAddress = () => new URL(location.href).searchParams.get('q') ?? defaultQuery;
window.addEventListener('popstate', () => run(queryFromAddress(), false));
run(queryFromAddress(), false);
