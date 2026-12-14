import {CatalogText} from './catalog-text';
import {isMos, metrics, type Metric, type MosMetric} from './filter-plan';
import {clock, type Voice} from './search';
import {ClipPlayer} from './player';
import {LibraryPlayer} from './library-player';

export type Measurements = Partial<Record<Metric | 'score' | 'voicedMs' |
  'wordCount' | 'rateTimeMs' | 'tier' | 'event_ms' | 'detectorScore', number | null>>;
export interface AlignedMetrics { start: number; end: number; metrics: Measurements }
export interface Clip {
  aligned?: AlignedMetrics[];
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
  transcriptScope?: string;
}

// Name the quality being rated so that a higher rating always reads as better.
const ratingLabels: Record<MosMetric, string> = {
  qualityMos: 'Overall quality',
  rawMos: 'Freedom from noise',
  discontinuityMos: 'Continuity',
  colorationMos: 'Natural tone',
  loudnessMos: 'Volume comfort',
};
const detailFields = {
  ...metrics,
  score: {label:'Noise score (0 = clean, 1 = noisy)', unit:''},
  snr: {label:'Est. signal-to-noise ratio', unit:'dB'},
  voicedMs: {label:'Voiced span', unit:'ms'},
  wordCount: {label:'Spoken words', unit:''},
  rateTimeMs: {label:'Speech time for rate', unit:'ms'},
  tier: {label:'Voices at once', unit:''},
  detectorScore: {label:'Detector score', unit:''},
  event_ms: {label:'Duration', unit:'ms'},
};

function formatMeasurement(key: keyof Measurements, value: number) {
  const {label, unit} = detailFields[key];
  if (isMos(key)) return {
    label:ratingLabels[key], text:value.toFixed(3), hint:label + ' · ' + metrics[key].description,
  };
  if (key === 'score') return {label, text:value.toFixed(3)};
  if (key === 'duration') return {label, text:value.toFixed(2) + ' s'};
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

  pause() {
    this.player.pause();
  }

  private controls(clip: Clip, row: HTMLElement) {
    const {element} = ClipCards;
    const controls = element('div', 'clip-controls');
    const button = element('button', 'clip-play');
    const seek = element('input', 'clip-seek');
    const elapsed = element('span', 'clip-time');
    const error = element('span', 'clip-error');
    error.setAttribute('role', 'status');
    new ClipPlayer(clip, this.player, {row, button, seek, elapsed, error});
    controls.append(button, seek, elapsed);
    row.append(controls, error);
  }

  private static details(clip: Clip) {
    const {element} = ClipCards;
    const info = element('details', 'clip-details');
    info.append(element('summary','','More information'));
    info.append(ClipCards.facts(clip.metrics, (clip.end - clip.start) / 1000));
    if (clip.transcriptScope) info.append(element('p','','Transcript timing · ' + clip.transcriptScope));
    for (const part of clip.aligned ?? []) {
      const facts = ClipCards.facts(part.metrics);
      if (facts.childElementCount) info.append(element('p','clip-aligned','Aligned speech · ' + clock(part.start,true) + '–' + clock(part.end,true)), facts);
    }
    return info;
  }

  private static facts(values: Measurements, duration?: number) {
    const {element} = ClipCards;
    const groups = element('div','clip-metrics');
    const group = (heading: string, fields: (keyof Measurements)[], note?: string) => {
      const list = element('dl');
      for (const key of fields) {
        const value = key === 'duration' ? duration : values[key];
        if (value == null) continue;
        const {label, text, hint} = formatMeasurement(key, value);
        const term = element('dt','',label);
        if (hint) term.title = hint;
        list.append(term, element('dd','',text));
      }
      if (!list.childElementCount) return;
      const section = element('section');
      section.append(element('h3','clip-metric-heading',heading), list);
      if (note) section.append(element('p','clip-metric-note',note));
      groups.append(section);
    };
    group('Acoustic quality', Object.keys(ratingLabels) as MosMetric[],
      'Mean opinion scores (MOS) predict listener ratings from 1 (poor) to 5 (excellent).');
    group('Prosody', ['rate', 'pitch', 'pitchRange', 'level', 'levelRange']);
    group('Background noise', ['score', 'snr']);
    group(values.speakers != null || values.tier != null ? 'Timing & speakers' : 'Timing',
      ['duration', 'speakers', 'tier', 'gap', 'wordCount', 'voicedMs', 'rateTimeMs']);
    group('Laughter', ['event_ms', 'detectorScore']);
    return groups;
  }

  row(clip: Clip) {
    const {element} = ClipCards;
    const row = element('li', 'passage');
    const body = element('div', 'transcript');
    const header = element('span','hit-description',clip.datasetName);
    header.append(' · ', element('span','recording-id',clip.recordingId));
    body.append(header);
    const line = (text: string, className = 'words') => {
      const span = element('span',className);
      CatalogText.appendHighlighted(span, text, clip.terms ?? []);
      body.append(span);
    };
    if (clip.topic) line(clip.topic, 'hit-description clip-topic');
    for (const v of clip.voices ?? []) {
      line([v.before, v.during, v.after].filter(Boolean).join(' '));
    }
    if (clip.text) line(clip.text);
    if (clip.meeting) {
      const link = element('a','open-meeting','Open full meeting');
      link.href = clip.meeting.href;
      body.append(link);
    }
    row.append(element('span','stamp',clock(clip.start,true)), body);
    this.controls(clip, row);
    row.append(ClipCards.details(clip));
    return row;
  }
}
