import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnvFile, getEnvNum } from './env.mjs';
import { syncFutuSnapshot } from './sync_dashboard.mjs';

loadEnvFile();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOCS_DIR = path.resolve(__dirname, '..', 'docs');
const PORT = getEnvNum('FUTU_DASHBOARD_PORT', 3888);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml'
};

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (req.method === 'POST' && (urlPath === '/api/refresh' || urlPath === '/api/refresh-full')) {
    try {
      const fast = urlPath === '/api/refresh';
      const snap = await syncFutuSnapshot({ fast });
      sendJson(res, 200, { ok: true, mode: fast ? 'fast' : 'full', snapshot: snap });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || String(err) });
    }
    return;
  }

  let filePath;
  if (urlPath === '/' || urlPath === '/futu' || urlPath === '/futu.html') {
    filePath = path.join(DOCS_DIR, 'futu.html');
  } else if (urlPath === '/futu_snapshot.json') {
    filePath = path.join(DOCS_DIR, 'futu_snapshot.json');
  } else if (urlPath === '/index.html') {
    filePath = path.join(DOCS_DIR, 'index.html');
  } else if (urlPath === '/snapshot.json') {
    filePath = path.join(DOCS_DIR, 'snapshot.json');
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }

  if (!fs.existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('File not found');
    return;
  }

  const ext = path.extname(filePath);
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store'
  });
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Core-49 Futu Paper Dashboard running at: http://127.0.0.1:${PORT}/futu.html`);
  console.log('Press Ctrl+C to stop.');
});
