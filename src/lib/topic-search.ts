import weightsUrl from '../data/topic-model/potion-2m.i8?url';
import tokenizerUrl from '../data/topic-model/tokenizer.json?url';
import {loadEmbeddings} from './embeddings';
import {createRanker, topicEncoder} from './topic-index';

async function loadEncoder() {
  const [vocab, weights, index] = await Promise.all([fetch(tokenizerUrl), fetch(weightsUrl), loadEmbeddings()]);
  if (!vocab.ok || !weights.ok) throw Error('Missing topic model assets.');
  const encode = topicEncoder(await vocab.json(), new Int8Array(await weights.arrayBuffer()));
  const rank = createRanker(index);
  return (topic:string) => rank(topic, encode);
}

let encoder: ReturnType<typeof loadEncoder> | undefined;

export async function scoreTopic(topic: string) {
  encoder ??= loadEncoder().catch(() => {
    encoder = undefined;
    throw Error('The topic model could not load. Please retry the search.');
  });
  return (await encoder)(topic);
}
