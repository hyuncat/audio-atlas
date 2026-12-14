import {interpretQuery} from '../src/lib/model-query.ts';

async function readQuery(request) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let text = '', bytes = 0;
  try {
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 8192) { await reader.cancel(); return null; }
      text += decoder.decode(value, {stream:true});
    }
    const query = JSON.parse(text + decoder.decode())?.query;
    return typeof query === 'string' && query.trim() && query.length <= 800 ? query : null;
  } catch { return null; }
  finally { reader.releaseLock(); }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/api/parse-query') return env.ASSETS.fetch(request);
    const headers = {'Cache-Control':'no-store', 'Vary':'Origin'};
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) {
      if (origin !== env.FRONTEND_ORIGIN) return new Response(null, {status:403,headers});
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
      headers['Access-Control-Allow-Headers'] = 'Content-Type';
    }
    if (request.method === 'OPTIONS') return new Response(null, {status:204,headers});
    if (request.method !== 'POST') return new Response(null, {status:405,headers:{...headers,Allow:'POST, OPTIONS'}});
    const query = await readQuery(request);
    if (!query) return Response.json({error:'Enter a query of 1 to 800 characters.'}, {status:400,headers});
    try {
      const plan = await interpretQuery(query, async (prompt, input) => {
        const output = await env.AI.run('@cf/ibm-granite/granite-4.0-h-micro', {
          messages:[{role:'system',content:prompt},{role:'user',content:input}],
          temperature:0, max_tokens:320,
        }).catch(() => { throw new Error('Model parsing is unavailable. Try the filter panel.', {cause:'unavailable'}); });
        const raw = output.response;
        return typeof raw === 'string' ? JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g,'')) : raw;
      });
      return Response.json(plan, {headers});
    } catch (err) {
      const error = err instanceof SyntaxError ? 'The parser returned incomplete filters. Try again or use the panel.' : err.message;
      return Response.json({error}, {status:err.cause === 'unavailable' ? 503 : 200, headers});
    }
  },
};
