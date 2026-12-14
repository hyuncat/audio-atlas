import type {Database} from 'sql.js';

type Entry = {vector:number; label?:string; action?:string; labelVector?:number; actionVector?:number};
export type TopicIndex = {vectors:number[][]; entries:Record<string,Entry>; stopWords:string[]};

const descriptions = new Map<string, {label?:string; action?:string}>();
export function readDescriptions(db: Database) {
  descriptions.clear();
  for (const [dataset,id,label,action] of db.exec('SELECT dataset,passage_id,label,action FROM topic_descriptions')[0]?.values ?? []) {
    descriptions.set(dataset + '/' + id, {label:label == null ? undefined : String(label), action:action == null ? undefined : String(action)});
  }
}

export function readEmbeddings(db: Database): TopicIndex {
  const meta = db.exec("SELECT dimensions,stop_words FROM indexes WHERE dataset='demo'")[0]?.values[0];
  if (!meta || meta[0] !== 64) throw Error('Unsupported topic index');
  const vectors:number[][] = [];
  const positions = new Map<string,number>();
  for (const [id, data] of db.exec('SELECT id,data FROM vectors')[0]?.values ?? []) {
    if (!(data instanceof Uint8Array) || data.byteLength !== 256) throw Error('Invalid embedding');
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    positions.set(String(id), vectors.length);
    vectors.push(Array.from({length:64}, (_,i) => view.getFloat32(4*i, true)));
  }
  function position(id: unknown) {
    const i = positions.get(String(id));
    if (i === undefined) throw Error('Missing embedding');
    return i;
  }
  const entries:Record<string,Entry> = Object.create(null);
  // Active AMI passages override matching IDs in the bundled example.
  const sql = "SELECT dataset,passage_id,vector,label_vector,action_vector FROM entries ORDER BY dataset='demo' DESC";
  for (const [dataset,id,v,l,a] of db.exec(sql)[0]?.values ?? []) {
    const {label, action} = descriptions.get(dataset + '/' + id) ?? {};
    const entry:Entry = {vector:position(v)};
    if (l !== null && label) { entry.label = String(label); entry.labelVector = position(l); }
    if (a !== null && action) { entry.action = String(action); entry.actionVector = position(a); }
    entries[dataset === 'demo' || dataset === 'ami' ? String(id) : dataset + '/' + id] = entry;
  }
  return loaded = {vectors, entries, stopWords:JSON.parse(String(meta[1]))};
}

let loaded: TopicIndex | undefined;
let pending: Promise<TopicIndex> | undefined;
export const topicLabel = (id:string) => loaded?.entries[id]?.label ?? descriptions.get('ami/' + id)?.label ?? descriptions.get('demo/' + id)?.label;

async function openDatabase(data: Uint8Array) {
  const [{default:init}, {default:wasm}] = await Promise.all([
    import('sql.js'), import('sql.js/dist/sql-wasm.wasm?url'),
  ]);
  const SQL = await init({locateFile:() => wasm});
  return new SQL.Database(data);
}

export function loadEmbeddings(base = new URL('/', location.href), open = openDatabase): Promise<TopicIndex> {
  pending ??= (async () => {
    if (!descriptions.size) {
      const catalog = await fetch(new URL('library-assets/audio_metadata.sqlite', base));
      if (!catalog.ok) throw Error('Topic descriptions unavailable');
      const db = await open(new Uint8Array(await catalog.arrayBuffer()));
      try { readDescriptions(db); }
      finally { db.close(); }
    }
    const response = await fetch(new URL('library-assets/embeddings.sqlite', base));
    if (!response.ok) throw Error('Topic embeddings unavailable');
    const db = await open(new Uint8Array(await response.arrayBuffer()));
    try { return readEmbeddings(db); }
    finally { db.close(); }
  })().catch(error => { pending = undefined; throw error; });
  return pending;
}
