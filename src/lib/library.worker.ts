import {readDescriptions} from './embeddings';
import {textTopicMatches} from './feature-search';
import initSqlJs from 'sql.js';
import wasmUrl from 'sql.js/dist/sql-wasm.wasm?url';
import { LibrarySearch, type LibraryQuery } from './library-search';

let catalog: LibrarySearch;
let lastTopic = '';
let topicScores: Promise<ReadonlyMap<string, number>> | undefined;
self.onmessage = async ({data}: MessageEvent<{id:number; catalogUrl?:string; query?:LibraryQuery}>) => {
  try {
    if (data.catalogUrl) {
      const [SQL, response] = await Promise.all([initSqlJs({locateFile:() => wasmUrl}), fetch(data.catalogUrl)]);
      if (!response.ok) throw Error('The audio catalog is unavailable. Reload to try again.');
      const db = new SQL.Database(new Uint8Array(await response.arrayBuffer()));
      db.run('PRAGMA query_only=ON');
      readDescriptions(db);
      catalog = new LibrarySearch(db);
      self.postMessage({id:data.id, cutoff:catalog.cutoff, coverage:catalog.coverage});
    } else if (data.query) {
      const topic = data.query.plan?.topic || (!data.query.plan && data.query.text);
      if (topic && catalog.coverage.annotated && (!topicScores || topic !== lastTopic)) {
        lastTopic = topic;
        topicScores = import('./topic-search').then(({scoreTopic}) => scoreTopic(topic));
      }
      let scores: ReadonlyMap<string, number> | undefined;
      let message = '';
      if (topic && topicScores) {
        const pending = topicScores;
        self.postMessage({id:data.id, step:'Look up related topics'});
        try { scores = await pending; }
        catch {
          if (pending === topicScores) topicScores = undefined;
          scores = textTopicMatches(topic);
          message = 'Showing text matches. Related topics are unavailable.';
          self.postMessage({id:data.id, step:'Use text matches for the topic'});
        }
      }
      self.postMessage({id:data.id, step:'Retrieve matching passages'});
      self.postMessage({id:data.id, result:catalog.search(data.query, scores), message});
    }
  } catch (error) {
    topicScores = undefined;
    self.postMessage({id:data.id, error:(error as Error).message});
  }
};
