import {sources} from '../data/sources';
import {CatalogText} from './catalog-text';
import {isMos, metrics, qualityFields, type Metric} from './filter-plan';
import {clock, type Voice} from './search';
import {ClipPlayer} from './player';
import {LibraryPlayer} from './library-player';

export type Measurements = Partial<Record<Metric | 'score' | 'spokenMs' |
  'wordCount' | 'rateTimeMs' | 'tier' | 'event_ms' | 'detectorScore', number | null>> &
  {mixFields?: ('level' | 'levelRange' | 'pitch' | 'pitchRange')[]};
export interface AlignedMetrics { start: number; end: number; metrics: Measurements }
export interface Clip {
  aligned?: AlignedMetrics[];
  speechIntervals?: [number, number][];
  start: number;
  end: number;
  source: URL;
  cut?: boolean;
  datasetName: string;
  recordingId: string;
  topic?: string;
  voices?: Voice[];
  text?: string;
  terms?: string[];
  meeting?: URL;
  metrics: Measurements;
  showMissingMeasurements?: boolean;
  transcriptScope?: string;
}

const detailFields = {
  ...metrics,
  snr: {label:'Signal-to-noise ratio (SNR)', unit:'dB'},
  spokenMs: {label:'Spoken duration', unit:'s'},
  wordCount: {label:'Spoken words', unit:''},
  tier: {label:'Voices at once', unit:''},
  detectorScore: {label:'Peak laughter detection score', unit:''},
  event_ms: {label:'Duration', unit:'ms'},
};

function formatMeasurement(key: keyof typeof detailFields, value: number | null | undefined) {
  const {label, unit} = detailFields[key];
  if (value == null) return {label, text:'Unavailable', hint:key === 'snr'
    ? 'SNR needs a measurable speech level and background noise level for this interval.' : undefined};
  if (isMos(key)) return {label, text:value.toFixed(2) + ' / 5', hint:metrics[key].description};
  if (key === 'duration') return {label, text:value.toFixed(2) + ' s'};
  if (key === 'spokenMs') return {label, text:(value / 1000) + ' s',
    hint:'Total time with detected speech inside this clip. Pauses are excluded and simultaneous voices count once.'};
  if (key === 'tier') return {label, text:'≥ ' + value};
  if (key === 'event_ms' && value === 0) return {label:'Playback', text:'Around marked time'};
  return {label, text:unit ? value + ' ' + unit : String(value)};
}

export class ClipCards {
  private readonly player: LibraryPlayer;

  constructor(beforePlay = () => {}) {
    this.player = new LibraryPlayer(beforePlay);
  }

  private static element<K extends keyof HTMLElementTagNameMap>(tag: K, name = '', text = '') {
    const node = document.createElement(tag);
    node.className = name;
    node.textContent = text;
    return node;
  }

  private static voiceIcon(number: number) {
    // Filled adaptation of Lucide User (public/LUCIDE-LICENCE.txt).
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28">
      <style>@media (prefers-color-scheme: dark) { g { fill: #ffe2a0; } }</style>
      <mask id="cutout" maskUnits="userSpaceOnUse" x="0" y="0" width="28" height="28">
        <rect width="28" height="28" fill="white"/>
        <text x="14" y="9.25" dy=".35em" text-anchor="middle" fill="black"
              font-family="Verdana,Arial,sans-serif" font-size="14" font-weight="700"
              style="font-variant-numeric:tabular-nums">${number}</text>
      </mask>
      <g fill="#933658">
        <circle cx="14" cy="9.25" r="8.75" mask="url(#cutout)"/>
        <path d="M3 25.5a6 6 0 0 1 6-6h10a6 6 0 0 1 6 6q0 1.5-1.5 1.5h-19Q3 27 3 25.5Z"/>
      </g>
    </svg>`;
    const icon = ClipCards.element('img', 'voice-label');
    icon.alt = icon.title = 'Voice ' + number;
    icon.src = 'data:image/svg+xml,' + encodeURIComponent(svg);
    return icon;
  }

  pause() {
    this.player.pause();
  }

  private controls(clip: Clip, row: HTMLElement, waveform?: HTMLElement) {
    const {element} = ClipCards;
    const controls = element('div', 'clip-controls');
    const button = element('button', 'clip-play');
    const seek = element('input', 'clip-seek');
    const elapsed = element('span', 'clip-time');
    const error = element('span', 'clip-error');
    error.setAttribute('role', 'status');
    new ClipPlayer(clip, this.player, {row, button, seek, elapsed, error, waveform});
    controls.append(button, seek, elapsed);
    row.append(controls, error);
  }

  private static details(clip: Clip) {
    const {element} = ClipCards;
    const info = element('details', 'clip-details');
    info.append(element('summary','','More information'));
    const factsFor = (values: Measurements, start: number, end: number, showMissing = false) => {
      const spokenMs = clip.speechIntervals?.reduce((sum, [a, b]) =>
        sum + Math.max(0, Math.min(end, b) - Math.max(start, a)), 0);
      return ClipCards.facts({...values, spokenMs}, (end - start) / 1000, showMissing);
    };
    info.append(factsFor(clip.metrics, clip.start, clip.end, clip.showMissingMeasurements));
    if (clip.transcriptScope) info.append(element('p','','Transcript timing · ' + clip.transcriptScope));
    for (const part of clip.aligned ?? []) {
      const facts = factsFor(part.metrics, part.start, part.end);
      if (facts.childElementCount) info.append(element('p','clip-aligned','Aligned speech · ' + clock(part.start,true) + '–' + clock(part.end,true)), facts);
    }
    return info;
  }

  private static qualityHeading(title: HTMLElement) {
    const {element} = ClipCards;
    const header = element('div', 'clip-quality-heading');
    const button = element('button');
    button.type = 'button';
    button.setAttribute('aria-label', 'About subjective acoustic quality');
    button.append(element('span', '', '?'));
    const popup = element('div', 'clip-quality-popup');
    popup.popover = 'auto';
    const model = element('a', '', 'NISQA');
    model.href = sources.nisqa;
    popup.append(model, ' predicts how listeners would rate speech on a scale from 1 (poor) to 5 (excellent).');
    button.popoverTargetElement = popup;
    header.append(title, button, popup);
    return header;
  }

  private static facts(values: Measurements, duration: number, showMissing = false) {
    const {element} = ClipCards;
    const groups = element('div','clip-metrics');
    const group = (heading: string, fields: readonly (keyof typeof detailFields)[], withHelp?: (title: HTMLElement) => HTMLElement) => {
      const list = element('dl');
      for (const key of fields) {
        const value = key === 'rawMos' ? values.rawMos ?? values.score : key === 'duration' ? duration : values[key];
        if (value == null && !showMissing) continue;
        const {label, text, hint} = formatMeasurement(key, value);
        const term = element('dt','',label);
        if (key === 'rawMos') {
          const model = element('a', '', 'NISQA');
          model.href = sources.nisqa;
          term.append(' (', model, ')');
        }
        if (hint) term.title = hint;
        list.append(term, element('dd','',text));
      }
      if (!list.childElementCount) return;
      const section = element('section');
      const title = element('h3','clip-metric-heading',heading);
      section.append(withHelp ? withHelp(title) : title, list);
      groups.append(section);
    };
    group('Subjective acoustic quality', qualityFields, ClipCards.qualityHeading);
    group('Prosody', ['rate', 'pitch', 'pitchRange', 'level', 'levelRange']);
    group('Background noise', ['rawMos', 'snr']);
    const meetingTiming = (['tier', 'gap'] as const).filter(key => values[key] != null);
    group(showMissing || values.speakers != null || values.tier != null ? 'Timing & speakers' : 'Timing',
      ['duration', 'spokenMs', 'speakers', ...meetingTiming, 'wordCount']);
    if (values.event_ms != null || values.detectorScore != null) group('Laughter', ['event_ms', 'detectorScore']);
    return groups;
  }

  row(clip: Clip, waveform?: HTMLElement) {
    const {element} = ClipCards;
    const row = element('li', 'passage');
    const body = element('div', 'transcript');
    const header = element('div','clip-header hit-description');
    const recording = element('span','',clip.datasetName);
    recording.append(' · ', element('span','recording-id',clip.recordingId));
    header.append(recording);
    const topic = element('span','clip-topic','Topic: ');
    if (clip.topic) CatalogText.appendHighlighted(topic, clip.topic, clip.terms ?? []);
    else topic.append('--');
    header.append(topic);
    body.append(header);
    const line = (text: string, voiceNumber?: number) => {
      const span = element('span','words');
      if (voiceNumber !== undefined) span.append(ClipCards.voiceIcon(voiceNumber));
      CatalogText.appendHighlighted(span, text, clip.terms ?? []);
      body.append(span);
    };
    if (waveform) body.append(waveform);
    const active = clip.voices?.filter(v => v.during) ?? [];
    active.forEach((v, i) => line(v.during, active.length > 1 ? i + 1 : undefined));
    if (clip.text) line(clip.text);
    if (clip.meeting) {
      const link = element('a','open-meeting','Open full meeting');
      link.href = clip.meeting.href;
      body.append(link);
    }
    row.append(element('span','stamp',clock(clip.start,true)), body);
    this.controls(clip, row, waveform);
    row.append(ClipCards.details(clip));
    return row;
  }
}
