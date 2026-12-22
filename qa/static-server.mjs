// Serves client/dist like Cloudflare Pages does: SPA fallback + headers from dist/_headers.
import http from 'http';
import fs from 'fs';
import path from 'path';

const [, , distDir, port = '4173'] = process.argv;
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.json': 'application/json', '.ico': 'image/x-icon' };

// Minimal _headers parser (path patterns ending in * or exact paths).
const rules = [];
let current = null;
for (const line of fs.readFileSync(path.join(distDir, '_headers'), 'utf8').split('\n')) {
  if (!line.trim() || line.trim().startsWith('#')) continue;
  if (!line.startsWith(' ')) {
    current = { pattern: line.trim(), headers: [] };
    rules.push(current);
  } else if (current) {
    const i = line.indexOf(':');
    current.headers.push([line.slice(0, i).trim(), line.slice(i + 1).trim()]);
  }
}
const match = (p, url) => (p.endsWith('*') ? url.startsWith(p.slice(0, -1)) : url === p);

http
  .createServer((req, res) => {
    const url = decodeURIComponent(req.url.split('?')[0]);
    let file = path.join(distDir, url);
    if (!file.startsWith(distDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(distDir, 'index.html');
    const served = '/' + path.relative(distDir, file);
    for (const r of rules) if (match(r.pattern, served === '/index.html' ? '/index.html' : url) || match(r.pattern, url)) r.headers.forEach(([k, v]) => res.setHeader(k, v));
    res.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream');
    fs.createReadStream(file).pipe(res);
  })
  .listen(Number(port), '127.0.0.1', () => console.log(`static on http://localhost:${port}`));
