import {loadEmbeddings} from './embeddings';
import type {MeetingRecord, Unit} from './static-meetings';

const normalize = (text: string) => text.toLowerCase().replaceAll('favourite', 'favorite');
function terms(text: string) {
  const words = normalize(text).match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) ?? [];
  return new Set(words.map(w => w.length > 3 && w.endsWith('s') && !/(ss|us|is)$/.test(w) ? w.slice(0,-1) : w));
}

type Description = {label?: string; action?: string; labelVector?: number; actionVector?: number};

export class DiscussionMatches {
  readonly ids = new Set<string>();

  static async vocabulary(base:URL) {
    const index = await loadEmbeddings(base);
    const vectors = new Map<string, number[]>();
    for (const entry of Object.values(index.entries) as Description[]) {
      for (const field of ['label', 'action'] as const) {
        const position = entry[field === 'label' ? 'labelVector' : 'actionVector'];
        if (entry[field] && position != null) vectors.set(normalize(entry[field]), index.vectors[position]);
      }
    }
    return vectors;
  }

  constructor(text: string, record: MeetingRecord, excerpts: Unit[], parents: Map<string, Unit>,
    generic: string[], vocabulary: Map<string, number[]>) {
    const query = [...terms(text)];
    if (!query.length) return;
    const matches = (words: Set<string>) => query.every(w => words.has(w));
    const ignored = new Set(generic);
    for (const note of record.entries) {
      if (note.section !== 'transcript' && matches(terms(note.body))) this.ids.add(note.id);
    }
    const linked = new Set(record.links.filter(([id]) => this.ids.has(id)).map(([,origin]) => origin));
    const cited = new Set(record.links.map(([,origin]) => origin));
    const vector = vocabulary.get(normalize(text));
    const similarity = (value?: string) => {
      const other = value && vocabulary.get(normalize(value));
      return vector && other ? vector.reduce((sum,x,i) => sum + x * other[i], 0) : 0;
    };
    const evidence = excerpts.map(unit => {
      const body = terms(unit.body);
      const label = terms(unit.topic ?? '');
      const description = terms((unit.topic ?? '') + ' ' + (unit.action ?? ''));
      const content = [...body].filter(w => !ignored.has(w));
      const parent = parents.get(unit.parent ?? '');
      const annotation = terms(unit.annotatedTopic ?? (parent?.body === 'Conversation' ? '' : parent?.body ?? ''));
      const named = !unit.topic && content.length > 0 && annotation.size === query.length && matches(annotation);
      if (matches(body) || matches(description) || named) this.ids.add(unit.id);
      return {unit, body, label, description, content};
    });

    // Only expand a subject inside a chapter that has supporting annotations.
    let related = false;
    for (const [id, chapter] of parents) {
      const title = terms(chapter.topic ?? chapter.annotatedTopic ?? (chapter.body === 'Conversation' ? '' : chapter.body));
      const subjects = new Set(query.filter(w => title.has(w)));
      if (!subjects.size) continue;
      const rows = evidence.filter(e => e.unit.parent === id);
      const direct = rows.filter(e => this.ids.has(e.unit.id));
      if (!direct.length && !matches(title) && !rows.some(e => linked.has(e.unit.origin ?? ''))) continue;
      related = true;
      const counts = new Map<string, number>();
      for (const {label, body, description} of direct) {
        for (const word of [...label, ...[...body].filter(w => description.has(w))]) {
          if (!ignored.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
        }
      }
      for (const [word, count] of counts) if (count >= 2 && !query.includes(word)) subjects.add(word);
      const mentions = (words: Set<string>) => [...subjects].some(w => words.has(w));
      const names = new Set<string>();
      const supported = new Set<string>();
      for (const {unit, description, content, label} of rows) {
        if (similarity(unit.topic) >= .30 && similarity(unit.action) >= .25) supported.add(unit.id);
        if (mentions(description) || supported.has(unit.id)) {
          for (const w of content) if (content.length === 1 || (label.has(w) && !query.includes(w))) names.add(w);
        }
      }
      for (const {unit, content, description, body} of rows) {
        if (!content.length) continue;
        const origin = unit.origin ?? '';
        const reply = cited.has(origin) && direct.some(a => a.unit.start_ms < unit.end_ms && unit.start_ms < a.unit.end_ms);
        if (supported.has(unit.id) || mentions(body) || mentions(description) || content.some(w => names.has(w))
            || (!unit.whole_id && (linked.has(origin) || reply))) this.ids.add(unit.id);
      }
    }
    if (!related) {
      for (const {unit, content} of evidence) {
        if (content.length && !unit.whole_id && linked.has(unit.origin ?? '')) this.ids.add(unit.id);
      }
    }
  }
}
