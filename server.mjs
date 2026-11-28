import http from 'node:http';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDashboardCache, validateQuery } from './data.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff2': 'font/woff2' };
function json(res, code, value) { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value)); }

export function createServer(getDashboard = createDashboardCache()) {
  return http.createServer(async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Method not allowed' });
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { return json(res, 400, { error: 'Invalid URL' }); }
    if (url.pathname === '/api/dashboard') {
      let query;
      try { query = validateQuery(url.searchParams); } catch (error) { return json(res, 400, { error: error.message }); }
      try { return json(res, 200, await getDashboard(query.chainId, query.range)); }
      catch (error) { return json(res, 502, { error: 'Upstream unavailable', detail: error.message }); }
    }
    if (url.pathname.startsWith('/api/')) return json(res, 404, { error: 'Not found' });
    try {
      const decoded = decodeURIComponent(url.pathname);
      if (decoded.includes('\0') || decoded.split('/').some(part => part === '..' || part.startsWith('.'))) throw new Error('Invalid path');
      const base = await realpath(root);
      const candidate = path.resolve(base, '.' + (decoded === '/' ? '/index.html' : decoded));
      if (!candidate.startsWith(base + path.sep)) throw new Error('Invalid path');
      const actual = await realpath(candidate);
      if (!actual.startsWith(base + path.sep) || !(await stat(actual)).isFile()) throw new Error('Invalid path');
      const data = await readFile(actual);
      res.writeHead(200, { 'content-type': types[path.extname(actual).toLowerCase()] || 'application/octet-stream', 'x-content-type-options': 'nosniff' });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch { json(res, 404, { error: 'Not found' }); }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535');
  createServer().listen(port, '127.0.0.1', () => console.log(`Local dashboard: http://127.0.0.1:${port}/`));
}
