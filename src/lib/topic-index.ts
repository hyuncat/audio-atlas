import { Tokenizer } from '@huggingface/tokenizers';
import rows from '../data/features.json';
import type {TopicIndex} from './embeddings';

function words(text: string) {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map(word => {
    if (/^(?:one|them|him|her|my|your|our)(?:self|selves)$/.test(word)) return 'oneself';
    if (word.length > 4 && word.endsWith('s') && !/(ss|us|is)$/.test(word)) return word.slice(0, -1);
    return word;
  });
}

const phrase = (text: string) => ' ' + words(text).join(' ') + ' ';
export function topicEncoder(vocab: object, table: Int8Array) {
  const tokenizer = new Tokenizer(vocab, {unk_token: '[UNK]'});
  const width = 64;
  if (table.length !== 29528 * width) throw Error('Incomplete topic model.');
  const unknown = tokenizer.token_to_id('[UNK]');
  return (text: string) => {
    const vector = new Float32Array(width);
    for (const id of tokenizer.encode(text, {add_special_tokens: false}).ids) {
      if (id === unknown) continue;
      for (let i = 0; i < width; i++) vector[i] += table[id * width + i];
    }
    const norm = Math.hypot(...vector) || 1;
    return vector.map(value => value / norm);
  };
}

export function createRanker(index: TopicIndex) {
  const entries = index.entries;
  const stopWords = new Set(index.stopWords);
  const conversational = new Set([...stopWords, ...'very good great nice fine cool excellent thanks thank you alright superb lovely yep yes sure exactly'.split(' ')]);
  const annotations = new Map(rows.filter(row => row.topic).map(row => [row.id, row.topic]));
  const passages = rows.filter(row => row.topicEvidence).map(row => {
    const e = entries[row.id];
    return {id: row.id, substantive:words(row.text).some(w => !conversational.has(w)), transcript: phrase(row.text), label: phrase(e.label ?? ''), action: phrase(e.action ?? ''),
      vector: e.vector, labelVector: e.labelVector, actionVector: e.actionVector,
      annotation: phrase(e.label ? '' : row.topic ?? annotations.get(row.parent ?? '') ?? ''),
      chapterVector: !e.label && row.parent ? entries[row.parent]?.vector : undefined};
  });

  // A dot product of normalized vectors is cosine similarity.
  function similaritiesTo(query: Float32Array) {
    return index.vectors.map(vector => vector.reduce((sum, v, i) => sum + v * query[i], 0));
  }

  return function rankTopics(topic: string, encode: (text: string) => Float32Array) {
    const scores = new Map<string, number>();
    const subject = phrase(topic);
    if (!subject.trim()) return scores;
    const terms = [...new Set(words(topic).filter(word => !stopWords.has(word)))];
    const similarities = similaritiesTo(encode(subject.trim()));
    const termScores = terms.length > 1 && terms.length <= 6 ? terms.map(term => similaritiesTo(encode(term))) : [];
    const recurring = new Map<string, {transcript: string; score: number}>();
    let floor = -Infinity;
    for (const p of passages) {
      const speech = similarities[p.vector];
      const label = p.labelVector === undefined ? 0 : similarities[p.labelVector];
      const action = p.actionVector === undefined ? 0 : similarities[p.actionVector];
      const direct = Math.max(speech, label, action);
      const literal = p.transcript.includes(subject);
      const named = p.label.includes(subject);
      const paraphrase = p.action.includes(subject);
      const annotated = p.substantive && p.annotation.trim() === subject.trim();
      if (!terms.length && !literal) continue;
      if (!p.substantive && !literal && !named && !paraphrase) continue;
      // A match on only one word of a compound query can describe a different action or object.
      const coverage = Math.min(...termScores.map(s => Math.max(s[p.vector],
        p.labelVector === undefined ? 0 : s[p.labelVector], p.actionVector === undefined ? 0 : s[p.actionVector])));
      const corroborated = speech >= 0.45 && label >= 0.45;
      if (!literal && !named && !paraphrase && !annotated && (coverage < 0.27 || (direct < 0.53 && !corroborated))) continue;
      // Require evidence from this speaker's words or generated descriptions. A shared chapter
      // label alone would give an unrelated acknowledgment the topic of the entire discussion.
      const context = p.chapterVector === undefined ? 0 : Math.max(0, similarities[p.chapterVector]);
      const lexical = named || paraphrase;
      const score = lexical ? 1 + Math.max(named ? label : 0, paraphrase ? action : 0)
        : direct + 0.16 * Math.max(0, speech) + 0.12 * Math.max(0, Math.min(label, action))
          + 0.32 * Number(literal) + 0.08 * context;
      scores.set(p.id, score);
      // Repeated independent examples with the same verified description establish a
      // precise sense of the query. Incidental semantic neighbors score well below them.
      for (const description of [named && p.label, paraphrase && p.action]) {
        if (!description) continue;
        const previous = recurring.get(description);
        if (previous && previous.transcript !== p.transcript) {
          floor = Math.max(floor, Math.min(previous.score, score) - 0.45);
        } else recurring.set(description, {transcript: p.transcript, score});
      }
    }
    for (const [id, score] of scores) if (score < floor) scores.delete(id);
    return scores;
  }
}
