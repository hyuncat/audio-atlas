import {fits, type Metric} from './filter-plan';
import type {MeetingNoteFilters} from './meeting-note-filters';
import type {Entry, Meeting, Group} from './meeting-notes-page';
import {DiscussionMatches} from './discussion-matches';

type Filters = Pick<MeetingNoteFilters, 'active' | 'plan' | 'noise' | 'direction' | 'text'>;
export interface Unit extends Entry {
  start_ms: number;
  end_ms: number;
  action?: string;
  parent?: string;
  whole_id?: string;
}
export interface MeetingRecord {
  meeting: Meeting;
  entries: Entry[];
  units: Unit[];
  links: [string, string][];
}
type MeetingData = {generic: string[]; meetings: MeetingRecord[]} & (
  {noisyMaxMos: number} | {cutoff: number}
);

const acoustic = new Set<Metric>(['pitch', 'level', 'rate', 'pitchRange', 'levelRange', 'snr']);

export class StaticMeetingIndex {
  readonly cutoff: number;
  private readonly threshold: number | null;
  private readonly topic: string;

  constructor(private data: MeetingData, private filters: Filters, private vocabulary = new Map<string, number[]>()) {
    this.cutoff = 'noisyMaxMos' in data ? data.noisyMaxMos : 5 - 4 * data.cutoff;
    this.threshold = filters.noise === 'preset' ? this.cutoff : filters.noise;
    this.topic = filters.plan.topic || filters.text;
    // Earlier exports keep the AMI topic annotation on its linked conversation.
    this.data = {...data, meetings:data.meetings.map(record => {
      const topics = record.units.filter(u => u.section === 'conversation' && u.body && u.body !== 'Conversation')
        .sort((a,b) => (a.end_ms - a.start_ms) - (b.end_ms - b.start_ms));
      const byId = new Map(topics.map(u => [u.id, u.body]));
      const annotate = <T extends Entry>(entry: T, parent?: string): T => {
        const {start_ms, end_ms} = entry;
        if (entry.annotatedTopic || start_ms == null || end_ms == null) return entry;
        const annotatedTopic = byId.get(parent ?? entry.id) ?? topics.find(t => t.start_ms <= start_ms && end_ms <= t.end_ms)?.body;
        return annotatedTopic ? {...entry, annotatedTopic} : entry;
      };
      return {...record, entries:record.entries.map(e => annotate(e)), units:record.units.map(u => annotate(u, u.parent))};
    })};
  }

  static async load(base: URL, filters: Filters) {
    const response = await fetch(new URL('library-assets/meetings.json', base));
    if (!response.ok) throw Error('Meeting index unavailable');
    // Transcripts, annotations and links can still answer a search without related terms.
    const vocabulary = filters.plan.topic || filters.text
      ? await DiscussionMatches.vocabulary(base).catch(() => undefined) : undefined;
    return new StaticMeetingIndex(await response.json(), filters, vocabulary);
  }

  detail(id: string) {
    const record = this.data.meetings.find(r => r.meeting.id === id);
    if (record) return {meeting:record.meeting, entries:record.entries, hits:this.filters.active ? this.hits(record) : []};
  }

  groups(date: string) {
    const groups: Group[] = [];
    for (const record of this.data.meetings) {
      if (date && record.meeting.recorded_date !== date) continue;
      const hits = this.filters.active ? this.hits(record) : record.entries;
      if (this.filters.active && !hits.length) continue;
      const excerpts = hits.slice(0, this.filters.active ? 3 : 1);
      if (this.filters.active && excerpts.every(e => e.start_ms === null)) {
        const timed = hits.find(e => e.start_ms !== null);
        if (timed) excerpts[excerpts.length - 1] = timed;
      }
      groups.push({...record.meeting, count:hits.length, excerpts});
    }
    return groups;
  }

  // A conversation's duration and noise apply to the whole result. Voice metrics
  // must all come from the same matching excerpt within that conversation.
  private accepts(target: Unit, evidence: Unit) {
    const {speaker, rules, scope} = this.filters.plan;
    if (speaker && evidence.speaker !== speaker) return false;
    if (this.threshold !== null) {
      const score = target.metrics?.rawMos;
      if (score == null || (this.filters.direction === 'min' ? score < this.threshold : score > this.threshold)) return false;
    }
    return rules.every(rule => {
      if (rule.field === 'speakers' && scope === 'overlap') return true;
      if (rule.field === 'duration') {
        if (scope === 'laughter' && !target.metrics?.event_ms) return false;
        return fits((target.end_ms - target.start_ms) / 1000, rule);
      }
      const value = (acoustic.has(rule.field) ? evidence : target).metrics?.[rule.field];
      return value != null && fits(value, rule);
    });
  }

  private hits(record: MeetingRecord) {
    const {scope, rules, speaker} = this.filters.plan;
    const units = (section: string) => record.units.filter(u => u.section === section);
    if (scope === 'overlap' || scope === 'laughter') {
      const tier = rules.find(r => r.field === 'speakers')?.value ?? 2;
      return units(scope).filter(u => (scope !== 'overlap' || u.tier === tier) && this.accepts(u, u));
    }

    let excerpts = units('excerpt');
    if (this.topic) {
      const clauses = units('clause');
      const split = new Set(clauses.map(c => c.whole_id));
      excerpts = excerpts.filter(e => !split.has(e.id)).concat(clauses).sort((a,b) => a.start_ms - b.start_ms);
    }
    const parents = new Map(units('conversation').map(u => [u.id, u]));
    const discussion = new DiscussionMatches(this.topic, record, excerpts, parents, this.data.generic, this.vocabulary);
    const hits = new Map<string, Entry>();
    if (scope === 'excerpt' && !speaker && !rules.length && this.threshold === null) {
      for (const entry of record.entries) if (discussion.ids.has(entry.id)) hits.set(entry.id, entry);
    }
    const whole = units('meeting')[0];
    const add = (target: Unit | undefined, evidence: Unit) => {
      if (!target || hits.has(target.id) || !this.accepts(target, evidence)) return;
      if (target === evidence) hits.set(target.id, target);
      else hits.set(target.id, {...target, body:evidence.body, context:target.body,
        aligned:[{start:evidence.start_ms, end:evidence.end_ms, metrics:evidence.metrics ?? {}}]});
    };
    for (const excerpt of excerpts) {
      if (this.topic && !discussion.ids.has(excerpt.id)) continue;
      if (scope === 'conversation') add(parents.get(excerpt.parent ?? ''), excerpt);
      else add(scope === 'meeting' ? whole : excerpt, excerpt);
    }

    const fields = rules.map(r => r.field).filter(f => acoustic.has(f));
    if (!speaker && fields.length && !fields.some(f => excerpts.some(e => e.metrics?.[f] != null))) {
      for (const window of units('window')) {
        const witness = this.topic && excerpts.find(e => e.start_ms >= window.start_ms && e.end_ms <= window.end_ms
          && discussion.ids.has(e.id));
        if (this.topic && !witness) continue;
        const evidence = witness ? {...window, body:witness.body} : window;
        if (scope === 'conversation') {
          add([...parents.values()].find(p => p.start_ms <= window.start_ms && window.end_ms <= p.end_ms), evidence);
        } else add(scope === 'meeting' ? whole : evidence, evidence);
      }
    }
    return [...hits.values()].sort((a,b) => (a.start_ms ?? -1) - (b.start_ms ?? -1) || a.id.localeCompare(b.id));
  }
}
