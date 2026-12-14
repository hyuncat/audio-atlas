// Same-origin, loopback-only transport for the browser's SQLite snapshot and source audio.
import {execFile} from 'node:child_process';
import {createReadStream} from 'node:fs';
import {stat} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {WaveformTile} from './waveform.mjs';
import {promisify} from 'node:util';

const run = promisify(execFile);
const reader = fileURLToPath(new URL('../read_web_catalog.py', import.meta.url));
const notesReader = fileURLToPath(new URL('../meeting_notes.py', import.meta.url));
const localAddresses = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export class LocalLibrary {
  media = new Map();
  loading;

  async refresh() {
    if (!this.loading) {
      this.loading = run('python3', [reader],
        {maxBuffer: 64 * 1024 * 1024}).then(({stdout}) => {
          const {snapshot, media} = JSON.parse(stdout);
          this.media = new Map(Object.entries(media));
          return Buffer.from(snapshot, 'base64');
        }).finally(() => { this.loading = undefined; });
    }
    return this.loading;
  }

  async serve(req, res, next) {
    const path = (req.url || '').split('?')[0];
    if (!path.startsWith('/library-assets/')) return next();
    const error = (code, message) => { res.writeHead(code, {'Content-Type':'text/plain'}); res.end(message); };
    if (!localAddresses.has(req.socket.remoteAddress) ||
        !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host || '')) return error(403, 'Local access only');
    if (req.method !== 'GET' && req.method !== 'HEAD') return error(405, 'Use GET or HEAD');
    const json = (status, data, cache = 'no-store') => {
      res.writeHead(status, {'Content-Type':'application/json', 'Cache-Control':cache});
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify(data));
    };
    try {
      if (path === '/library-assets/meeting-notes') {
        const params = new URL(req.url, 'http://localhost').searchParams;
        const key = params.get('id') || '', query = (params.get('q') || '').trim();
        const date = params.get('date') || '';
        if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return error(400, 'Invalid meeting date.');
        if (key.length > 120 || query.length > 300) return error(400, 'Search is too long.');
        const filters = params.get('filters');
        if (filters && filters.length > 3500) return error(400, 'Too many filters.');
        let plan;
        try { plan = filters ? JSON.parse(filters) : {}; } catch { return error(400, 'Invalid filters.'); }
        if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return error(400, 'Invalid filters.');
        const threshold = params.get('noise');
        const noise = threshold === 'preset' || threshold === null ? threshold : Number(threshold);
        if (typeof noise === 'number' && (!Number.isFinite(noise) || noise < 0 || noise > 1)) return error(400, 'Invalid noise score.');
        const options = JSON.stringify({plan,noise,direction:params.get('direction') === 'max' ? 'max' : 'min'});
        const {stdout} = await run('python3', [notesReader, key, query, date, options],
          {maxBuffer: 16 * 1024 * 1024});
        const result = JSON.parse(stdout);
        return json(result.error ? 400 : result.meeting === null ? 404 : 200, result);
      }
      if (path === '/library-assets/audio_metadata.sqlite' || path === '/library-assets/embeddings.sqlite') {
        const data = path.endsWith('/embeddings.sqlite')
          ? (await run('python3', [reader, '--embeddings'], {encoding:'buffer', maxBuffer:64 * 1024 * 1024})).stdout
          : await this.refresh();
        res.writeHead(200, {'Content-Type':'application/vnd.sqlite3','Content-Length':data.length,'Cache-Control':'no-store'});
        return res.end(req.method === 'HEAD' ? undefined : data);
      }
      const match = /^\/library-assets\/media\/([a-f0-9]{64}\.(?:wav|flac))$/.exec(path);
      const tile = /^\/library-assets\/waveform\/([a-f0-9]{64}\.wav)\/(\d{1,6})$/.exec(path);
      const key = (match || tile)?.[1];
      if (!key) return error(404, 'Unknown asset');
      if (!this.media.has(key)) await this.refresh();
      const file = this.media.get(key);
      if (!file) return error(404, 'Recording unavailable');
      if (tile) return json(200, await WaveformTile.read(file, Number(tile[2])), 'private, max-age=86400');
      const {size} = await stat(file);
      let start = 0, end = size - 1;
      const range = req.headers.range;
      if (range) {
        const parts = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (parts && (parts[1] || parts[2])) {
          start = parts[1] ? Number(parts[1]) : Math.max(0, size - Number(parts[2]));
          end = parts[1] && parts[2] ? Math.min(end, Number(parts[2])) : end;
        } else start = size;
        if (start > end || start >= size) {
          res.setHeader('Content-Range', 'bytes */' + size);
          return error(416, 'Invalid range');
        }
        res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
      }
      res.writeHead(range ? 206 : 200, {'Content-Type':file.endsWith('.flac') ? 'audio/flac' : 'audio/wav',
        'Accept-Ranges':'bytes','Content-Length':end - start + 1});
      if (req.method === 'HEAD') return res.end();
      const stream = createReadStream(file, {start, end});
      res.on('close', () => stream.destroy());
      stream.on('error', () => res.destroy());
      stream.pipe(res);
    } catch (cause) {
      console.error('Local audio catalog:', cause.message);
      if (!res.headersSent) error(503, 'The local catalog or its source audio is unavailable.');
    }
  }

  static plugin() {
    const library = new LocalLibrary();
    const install = server => { server.middlewares.use(library.serve.bind(library)); };
    return {name:'local-audio-library', configureServer:install, configurePreviewServer:install};
  }
}
