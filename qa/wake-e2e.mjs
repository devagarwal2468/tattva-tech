// Fake "sleeping" backend: every request waits until WAKE_MS after the first request it ever saw.
import http from 'http';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer-core';

// Usage (from the repo root): node qa/wake-e2e.mjs
// Builds the site against a fake backend that "sleeps" like Render's free plan (first answer
// after WAKE_MS) and checks the wake-up ping, the instant fallback content and the waiting hints.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'tattva-wake-'));
execFileSync('npx', ['vite', 'build', '--outDir', dist, '--emptyOutDir'], {
  cwd: path.join(ROOT, 'client'), stdio: 'ignore', env: { ...process.env, VITE_API_BASE_URL: 'http://127.0.0.1:5077/api' },
});
// Production API is https (allowed by CSP connect-src https:); the fake API is http, so add it here only.
const hdr = path.join(dist, '_headers');
fs.writeFileSync(hdr, fs.readFileSync(hdr, 'utf8').replace("connect-src 'self' https:", "connect-src 'self' https: http://127.0.0.1:5077"));

const WAKE_MS = 8000;
let firstSeen = null; const log = [];
const reset = () => { firstSeen = null; };
const api = http.createServer((req, res) => {
  const now = Date.now(); if (firstSeen === null) firstSeen = now;
  log.push({ t: now, m: req.method, u: req.url });
  const h = { 'Access-Control-Allow-Origin': req.headers.origin || '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Content-Type': 'application/json' };
  const wait = Math.max(0, firstSeen + WAKE_MS - now);
  setTimeout(() => {
    if (req.method === 'OPTIONS') { res.writeHead(204, h); return res.end(); }
    if (req.url.startsWith('/api/health')) { res.writeHead(200, h); return res.end('{"status":"ok","db":"connected"}'); }
    if (req.url.startsWith('/api/contact') && req.method === 'POST') { res.writeHead(201, h); return res.end('{"success":true,"message":"Thank you! Your message has been received. Our team will get back to you shortly."}'); }
    res.writeHead(200, h); res.end('[]');
  }, wait);
}).listen(5077, '127.0.0.1');
const web = spawn('node', [path.join(ROOT, 'qa/static-server.mjs'), dist, '4188'], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 800));

let pass = 0, fail = 0;
const check = (name, ok, extra = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); };
const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage(); await page.setViewport({ width: 1440, height: 900 });
const errors = []; page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
const t0 = Date.now();
await page.goto('http://127.0.0.1:4188/', { waitUntil: 'domcontentloaded' });
await new Promise((r) => setTimeout(r, 1500));
const firstApi = log[0];
check('1. first backend request is the wake-up ping /api/health', firstApi?.u === '/api/health', JSON.stringify(firstApi?.u));
check('2. wake-up ping sent within 1.5 s of opening', firstApi && firstApi.t - t0 < 1500, `${firstApi ? firstApi.t - t0 : '-'} ms`);
const cards = await page.$$eval('#products-grid > *', (n) => n.length);
check('3. product cards visible at once while server is asleep', cards > 0, `${cards} cards`);
const insightText = await page.$eval('#insights', (el) => el.innerText.length).catch(() => 0);
check('4. insights section has articles at once', insightText > 300, `${insightText} chars`);
await new Promise((r) => setTimeout(r, 4500)); // now ~6 s
const body6 = await page.evaluate(() => document.body.innerText);
check('5. "server is waking up" shown in Work after 5 s', body6.includes('Our server is waking up'));
await new Promise((r) => setTimeout(r, 4000)); // ~10 s: server awake
const body10 = await page.evaluate(() => document.body.innerText);
check('6. waking message gone after server answered', !body10.includes('Our server is waking up'));
check('7. health answered once only (one ping per page load)', log.filter((l) => l.u === '/api/health').length === 1);

// Contact form while the server is asleep again
reset(); log.length = 0;
await page.$eval('#contact', (el) => el.scrollIntoView());
await page.type('#contact input[name="name"]', 'Wake Test');
await page.type('#contact input[name="email"]', 'wake.test@example.com');
await page.type('#contact textarea[name="message"]', 'Testing the slow first answer of a sleeping server.');
await page.click('#contact button[type="submit"]');
await new Promise((r) => setTimeout(r, 6000));
const c6 = await page.$eval('#contact', (el) => el.innerText);
check('8. contact form shows waking message while waiting', c6.includes('Our server is waking up'));
const ok = await page.waitForFunction(() => document.querySelector('#contact').innerText.includes('Thank you'), { timeout: 8000 }).then(() => true, () => false);
check('9. contact form succeeds once the server is awake', ok);
const cAfter = await page.$eval('#contact', (el) => el.innerText);
check('10. waking message gone after success', !cAfter.includes('Our server is waking up'));
check('11. no console errors', errors.length === 0, errors.join(' | '));
await browser.close(); web.kill('SIGKILL'); api.close();
fs.rmSync(dist, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
