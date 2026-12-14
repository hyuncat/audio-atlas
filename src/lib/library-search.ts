import {NoiseQuery} from './noise-query';
import type {Database} from 'sql.js';
import {CatalogText} from './catalog-text';
import {recordings, type Recording} from '../data/catalog';
import {execute} from './feature-search';
import {fits, fresh, isMos, predictions, validatePlan, type Metric, type MosMetric, type Plan} from './filter-plan';
import type {PassageHit} from './search';

export const datasets = {ami:'AMI', librispeech:'LibriSpeech'} as const;
export type Dataset = keyof typeof datasets;
export interface LibraryQuery {
  text: string;
  dataset: Dataset | 'all';
  direction: 'min' | 'max';
  threshold: number | null;
  page: number;
  plan?: Plan;
}
export interface LibraryClip extends Partial<Record<Metric, number | null>> {
  id: number;
  dataset: Dataset;
  recording: string;
  start_ms: number;
  end_ms: number;
  score: number | null;
  transcript: string | null;
  whole_recording?: number;
  voicedMs?: number | null;
  media: string;
  hit?: PassageHit;
}
export const pageSize = 12;
export type Counts = Record<Dataset | 'all', number>;
export interface SearchResult {
  clips: LibraryClip[];
  counts: Counts;
  page: number;
}
export interface Coverage {
  annotated: boolean;
  acousticDatasets: string[];
  qualityDatasets: string[];
}

// Map the database's unit-bearing column names to the existing search and card fields.
const clipFields: Record<string, string> = {
  source_id:'recording', noise_score:'score', volume_dbfs:'level', volume_range_db:'levelRange',
  pitch_hz:'pitch', pitch_range_hz:'pitchRange', snr_db:'snr', speaking_rate_wpm:'rate',
  noisiness_mos:'rawMos', voiced_span_ms:'voicedMs', quality_mos:'qualityMos',
  discontinuity_mos:'discontinuityMos', coloration_mos:'colorationMos', loudness_mos:'loudnessMos',
};
const columns: Record<Exclude<Metric,MosMetric>,string> = {
  duration:'((end_ms-start_ms)/1000.0)', speakers:'speakers',
  pitch:'pitch', level:'level', pitchRange:'pitchRange', levelRange:'levelRange', snr:'snr',
  rate:'rate', gap:'NULL',
};
const comparisons = {eq:'=', lt:'<', lte:'<=', gt:'>', gte:'>='};
const windowFields = ['score', ...Object.keys(predictions)] as ('score' | keyof typeof predictions)[];

class AnnotatedRecording {
  readonly media: string;

  constructor(readonly recording: Recording, private windows: LibraryClip[]) {
    this.media = windows[0].media;
  }

  passages(plan: Plan, topicScores?: ReadonlyMap<string, number>): LibraryClip[] {
    const matches: LibraryClip[] = [];
    const ratings = plan.rules.filter(r => isMos(r.field));
    const speech = {...plan, rules:plan.rules.filter(r => !isMos(r.field))};
    for (const hit of execute(speech, this.recording, topicScores)) {
      let covered = 0;
      const sums = new Map(windowFields.map(field => [field, 0]));
      for (const window of this.windows) {
        if (window.start_ms >= hit.end) break;
        const overlap = Math.min(window.end_ms, hit.end) - Math.max(window.start_ms, hit.start);
        if (overlap <= 0) continue;
        covered += overlap;
        for (const [field, sum] of sums) {
          const value = window[field];
          if (value == null) sums.delete(field);
          else sums.set(field, sum + value * overlap);
        }
      }
      if (covered !== hit.end - hit.start || !covered) continue;
      const clip: LibraryClip = {id:0, dataset:this.recording.dataset.id as Dataset, recording:this.recording.id,
        start_ms:hit.start, end_ms:hit.end, score:null, transcript:null, media:this.media, hit};
      for (const [field, sum] of sums) clip[field] = sum / covered;
      if (ratings.every(rule => {
        const value = clip[rule.field];
        return value != null && fits(value, rule);
      })) matches.push(clip);
    }
    return matches;
  }
}

export class LibrarySearch {
  private readonly annotated: AnnotatedRecording[] = [];
  private readonly available: Set<string>;
  private readonly clips: string;

  constructor(private readonly db: Database) {
    const names = db.exec('PRAGMA table_info(clips)')[0].values.map(row => String(row[1]));
    const aliases = Object.entries(clipFields).filter(([name]) => names.includes(name));
    this.available = new Set([...names, ...aliases.map(([, field]) => field)]);
    this.clips = aliases.length
      ? '(SELECT *, ' + aliases.map(([name, field]) => name + ' AS ' + field).join(', ') + ' FROM clips)'
      : 'clips';
    for (const recording of recordings) {
      const rows = this.rows('SELECT * FROM ' + this.clips + ' WHERE dataset=? AND recording=? AND media=? ORDER BY start_ms',
        [recording.dataset.id, recording.id, recording.sourceHash + '.wav']);
      if (rows.length) this.annotated.push(new AnnotatedRecording(recording, rows));
    }
  }

  private rows(sql: string, params: (string|number)[]): LibraryClip[] {
    const statement = this.db.prepare(sql, params);
    try {
      const rows: LibraryClip[] = [];
      while (statement.step()) rows.push(statement.getAsObject() as unknown as LibraryClip);
      return rows;
    } finally {
      statement.free();
    }
  }

  get coverage(): Coverage {
    const datasetsWith = (field: string) => this.available.has(field)
      ? (this.db.exec('SELECT DISTINCT dataset FROM ' + this.clips + ' WHERE ' + field + ' IS NOT NULL')[0]?.values ?? []).map(row => String(row[0])).filter(key => Object.hasOwn(datasets, key))
      : [];
    return {annotated:this.annotated.length > 0, acousticDatasets:datasetsWith('level'), qualityDatasets:datasetsWith('qualityMos')};
  }

  get cutoff(): number {
    return Number(this.db.exec('SELECT noisy_cutoff FROM settings')[0].values[0][0]);
  }

  search(query: LibraryQuery, topicScores?: ReadonlyMap<string, number>): SearchResult {
    const plan = query.plan && validatePlan(query.plan);
    // Filter older cached snapshots using the same sources as the dataset buttons.
    const params: (string|number)[] = Object.keys(datasets);
    const where = [`dataset IN (${params.map(() => '?').join(',')})`];
    const keywords = CatalogText.terms(query.text);
    for (const token of [...keywords, ...CatalogText.terms(plan?.topic ?? '')]) {
      where.push("instr(lower(coalesce(transcript,'')), ?) > 0");
      params.push(token);
    }
    if (plan && (plan.scope !== 'excerpt' || plan.speaker)) where.push('0');
    for (const rule of plan?.rules ?? []) {
      const column = isMos(rule.field) ? (this.available.has(rule.field) ? rule.field : 'NULL') : columns[rule.field];
      where.push(column + ' ' + comparisons[rule.op] + ' ?');
      params.push(rule.value);
    }

    const passages: LibraryClip[] = [];
    if (plan || keywords.length) {
      const passagePlan = plan ?? {...fresh(), topic:topicScores ? query.text : ''};
      for (const indexed of this.annotated) {
        where.push('NOT (dataset=? AND recording=? AND media=?)');
        params.push(indexed.recording.dataset.id, indexed.recording.id, indexed.media);
        for (const clip of indexed.passages(passagePlan, topicScores)) {
          const transcript = clip.hit!.voices.map(v => v.during).join(' ').toLowerCase();
          if ((plan || !topicScores) && !keywords.every(word => transcript.includes(word))) continue;
          clip.id = -(passages.length + 1);
          passages.push(clip);
        }
      }
    }

    // Only IDs and scores cross into SQL. Rich transcript and playback data stay in the worker until paged.
    const select = 'SELECT id, dataset, score FROM ' + this.clips + ' WHERE ' + where.join(' AND ');
    const candidates = 'WITH matches AS (' + select +
      " UNION ALL SELECT -(key+1), value->>'dataset', value->>'score' FROM json_each(?)) ";
    params.push(JSON.stringify(passages.map(({dataset,score}) => ({dataset,score}))));
    const noise = query.threshold === null ? '1' : query.direction === 'min' ? 'score >= ?' : 'score <= ?';
    if (query.threshold !== null) params.push(query.threshold);
    const counts: Counts = {all:0, ami:0, librispeech:0};
    const groups = this.db.exec(candidates + 'SELECT dataset,count(*) FROM matches WHERE ' + noise + ' GROUP BY dataset', params);
    for (const [dataset, count] of groups[0]?.values ?? []) {
      counts[dataset as Dataset] = Number(count);
      counts.all += Number(count);
    }
    const page = Math.max(0, Math.min(query.page, Math.max(0, Math.ceil(counts[query.dataset]/pageSize)-1)));
    let selection = noise;
    if (query.dataset !== 'all') {
      selection += ' AND dataset=?';
      params.push(query.dataset);
    }
    // Preserve the explorer's relevance/chronological order when searching annotated passages without a noise sort.
    const withinCorpus = '(id<0) DESC, CASE WHEN id<0 THEN -id END, id';
    const browse = query.dataset === 'all' ? 'row_number() OVER (PARTITION BY dataset ORDER BY ' + withinCorpus + '), dataset' : withinCorpus;
    const order = query.threshold === null ? browse :
      'score ' + (query.direction === 'min' ? 'DESC' : 'ASC') + ', id';
    const ids = this.db.exec(candidates + 'SELECT id FROM matches WHERE ' + selection +
      ' ORDER BY ' + order + ' LIMIT ? OFFSET ?', [...params, pageSize, page*pageSize])[0]?.values.map(r => Number(r[0])) ?? [];
    const raw = this.rows('SELECT * FROM ' + this.clips + ' WHERE id IN (SELECT value FROM json_each(?))', [JSON.stringify(ids)]);
    const byId = new Map(raw.map(clip => [clip.id, clip]));
    const clips = ids.map(id => id < 0 ? passages[-id-1] : byId.get(id)!);
    return {clips, counts, page};
  }

  static noiseRequest = NoiseQuery.noiseRequest.bind(NoiseQuery);
  static noisePreset = NoiseQuery.noisePreset;
}
