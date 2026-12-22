// Full-stack E2E: in-memory MongoDB + real API (server/server.js) + production client
// build served with the real Cloudflare _headers (CSP etc.) + Google Chrome.
// Run from repo root:  cd qa && npm install && npm run e2e
// Uploads use the API's test storage (NODE_ENV=test), so no Cloudinary account is needed.
import { spawn, execFileSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API_PORT = 5055;
const WEB_PORT = 4173;
const API = `http://127.0.0.1:${API_PORT}/api`;
const WEB = `http://localhost:${WEB_PORT}`;
const ADMIN = { email: 'qa-admin@tattvatechsolutions.in', password: 'qa-admin-password-123' };
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';

const procs = [];
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

const start = (cmd, args, env, readyText) =>
  new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env: { ...process.env, ...env }, cwd: ROOT });
    procs.push(p);
    let out = '';
    const timer = setTimeout(() => reject(new Error(`${args.join(' ')} did not start:\n${out}`)), 60000);
    const onData = (d) => {
      out += d.toString();
      if (out.includes(readyText)) {
        clearTimeout(timer);
        resolve({ p, out });
      }
    };
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  // 1. Database
  const mongo = await start('node', ['qa/mongo.mjs', '27133'], {}, 'mongodb://');
  const MONGODB_URI = mongo.out.trim().split('\n').pop().replace(/\/$/, '') + '/tattva_e2e';
  const serverEnv = {
    MONGODB_URI,
    JWT_SECRET: 'e2e-secret-0123456789abcdef0123456789abcdef',
    PORT: String(API_PORT),
    NODE_ENV: 'test',
    CORS_ORIGINS: WEB,
  };

  // 2. Admin account via the CLI script (the only way to create one now)
  execFileSync('node', ['server/scripts/create-admin.js', '--email', ADMIN.email, '--name', 'QA Admin'], {
    cwd: ROOT,
    env: { ...process.env, ...serverEnv, ADMIN_PASSWORD: ADMIN.password },
    stdio: 'inherit',
  });

  // 3. API
  const api = await start('node', ['server/server.js'], serverEnv, 'listening on port');

  // 4. A published job through the API
  const login = await (await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(ADMIN) })).json();
  const token = login.token;
  const authH = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  await fetch(`${API}/jobs`, { method: 'POST', headers: authH, body: JSON.stringify({ title: 'QA Test Role', location: 'Gwalior', description: 'Testing the careers flow', employmentType: 'Internship' }) });

  // 5. Production build pointing at the API, served with the Cloudflare headers
  const dist = path.join(os.tmpdir(), `tattva-e2e-dist-${process.pid}`);
  execFileSync('npx', ['vite', 'build', '--outDir', dist, '--emptyOutDir'], {
    cwd: path.join(ROOT, 'client'),
    env: { ...process.env, VITE_API_BASE_URL: API },
    stdio: 'ignore',
  });
  // Production API is https (allowed by CSP connect-src https:); the local test API is http, so add it here only.
  const hdr = path.join(dist, '_headers');
  fs.writeFileSync(hdr, fs.readFileSync(hdr, 'utf8').replace("connect-src 'self' https:", `connect-src 'self' https: http://127.0.0.1:${API_PORT}`).replace(/; upgrade-insecure-requests/, ''));
  await start('node', ['qa/static-server.mjs', dist, String(WEB_PORT)], {}, 'static on');

  // 6. Browser
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1366, height: 900 });
  const consoleErrors = [];
  const cspViolations = [];
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
    if (/Content Security Policy/i.test(m.text())) cspViolations.push(m.text());
  });
  page.on('pageerror', (e) => consoleErrors.push(String(e)));
  await page.evaluateOnNewDocument(() => {
    document.addEventListener('securitypolicyviolation', (e) => console.error(`Content Security Policy violation: ${e.violatedDirective} ${e.blockedURI}`));
  });

  const textOnPage = (t) => page.evaluate((s) => document.body.innerText.includes(s), t);
  const waitText = async (t, timeout = 10000) => {
    try {
      await page.waitForFunction((s) => document.body.innerText.includes(s), { timeout }, t);
      return true;
    } catch {
      return false;
    }
  };
  const clickText = async (selector, t) => {
    const ok = await page.evaluate(
      (sel, s) => {
        const el = [...document.querySelectorAll(sel)].find((e) => e.innerText.trim().includes(s) && e.offsetParent !== null);
        if (el) el.click();
        return Boolean(el);
      },
      selector,
      t
    );
    if (!ok) throw new Error(`no visible ${selector} with "${t}"`);
  };

  // --- Home
  const resp = await page.goto(WEB, { waitUntil: 'networkidle0' });
  const csp = resp.headers()['content-security-policy'] || '';
  check('Home loads with CSP + security headers', resp.status() === 200 && csp.includes("default-src 'self'") && resp.headers()['x-frame-options'] === 'DENY');
  await page.evaluate(async () => {
    for (let y = 0; y < document.body.scrollHeight; y += 600) {
      window.scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 60));
    }
  });
  await sleep(800);
  check('Home: products/insights sections render', (await textOnPage('MailPilot')) && (await textOnPage('Insights')));

  // --- Contact form
  const contactName = `QA Visitor ${Date.now() % 100000}`;
  await page.$eval('#contact', (el) => el.scrollIntoView());
  await page.type('#contact input[name="name"]', contactName);
  await page.type('#contact input[name="email"]', 'qa.visitor@example.solutions');
  await page.type('#contact input[name="company"]', 'QA Co');
  await page.type('#contact textarea[name="message"]', 'Testing the contact form end to end.');
  await page.click('#contact button[type="submit"]');
  const contactOk = await waitText('Thank you! Your message has been received');
  const stored = await (await fetch(`${API}/contact?search=${encodeURIComponent(contactName)}`, { headers: authH })).json();
  check('Contact form: success message shown and enquiry stored in MongoDB', contactOk && stored.data?.length === 1);
  const anonList = await fetch(`${API}/contact`);
  check('Enquiries are NOT publicly readable', anonList.status === 401);

  // --- Careers + application with resume
  await page.evaluate(() => window.scrollTo(0, 0));
  await clickText('nav button, nav a, header button, header a', 'Careers');
  const jobShown = await waitText('QA Test Role');
  check('Careers: published job is listed', jobShown);
  await clickText('button', 'Apply Now');
  await page.waitForSelector('input[type="file"]');
  await page.type('input[placeholder="Jane Doe"]', 'QA Candidate');
  await page.type('input[placeholder="jane@example.com"]', 'qa.candidate@example.in');
  await page.type('input[placeholder="+91 98765 43210"]', '+91 98765 43210');
  await page.type('input[placeholder="https://linkedin.com/in/janedoe"]', 'https://github.com/qa');
  const resumePath = path.join(dist, 'qa-resume.pdf');
  fs.writeFileSync(resumePath, '%PDF-1.4\n% QA test resume\n');
  const fileInput = await page.$('input[type="file"]');
  await fileInput.uploadFile(resumePath);
  await clickText('button', 'Submit Application');
  await sleep(2500);
  const apps = await (await fetch(`${API}/applications/admin/all`, { headers: authH })).json();
  check('Careers: application with resume stored (job title from DB)', apps.data?.length === 1 && apps.data[0].jobTitle === 'QA Test Role', `${apps.data?.length} application(s)`);

  // --- Admin panel
  await page.goto(`${WEB}/admin`, { waitUntil: 'networkidle0' });
  const LF = 'form:has(input[name="password"])';
  await page.waitForSelector(`${LF} input[name="email"]`, { timeout: 8000 });
  await page.type(`${LF} input[name="email"]`, ADMIN.email);
  await page.type(`${LF} input[name="password"]`, 'wrong-password-xyz');
  await page.click(`${LF} button[type="submit"]`);
  check('Admin: wrong password shows an error', await waitText('Invalid email or password'));
  consoleErrors.length = 0; // that 401 was expected
  await page.click(`${LF} input[name="password"]`, { clickCount: 3 });
  await page.keyboard.press('Backspace');
  await page.type(`${LF} input[name="password"]`, ADMIN.password);
  await page.click(`${LF} button[type="submit"]`);
  check('Admin: login opens the dashboard', await waitText('Client Enquiries'));
  await clickText('button', 'Client Enquiries');
  check('Admin: enquiry from the contact form is visible', await waitText(contactName));
  await clickText('button', 'Candidate Applications');
  check('Admin: application is visible', await waitText('QA Candidate'));
  await clickText('button', 'Job Vacancies');
  await waitText('Post New Vacancy');
  await clickText('button', 'Post New Vacancy');
  await page.waitForSelector('input[placeholder="e.g. Senior Full-Stack Engineer"]');
  await page.type('input[placeholder="e.g. Senior Full-Stack Engineer"]', 'QA Created Role');
  await page.type('textarea[placeholder="Overview of the mission and team..."]', 'Created from the admin UI in the E2E test.');
  await clickText('button', 'Publish Vacancy');
  await sleep(1500);
  const pub = await (await fetch(`${API}/jobs`)).json();
  check('Admin: new vacancy created from the UI is public', pub.data?.some((j) => j.title === 'QA Created Role'));
  for (const tab of ['Products Management', 'Work & Projects', 'Insights & Case Studies', 'Overview']) {
    await clickText('button', tab);
    await sleep(700);
  }
  check('Admin: all tabs open without errors', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));

  // --- Expired / invalid session
  await page.evaluate(() => localStorage.setItem('tattva_admin_token', 'garbage.token.value'));
  await page.goto(`${WEB}/admin`, { waitUntil: 'networkidle0' });
  await sleep(1000);
  const loginShown = await page.$('form:has(input[name="password"]) input[name="email"]');
  check('Invalid saved session -> admin is asked to log in again', Boolean(loginShown));
  consoleErrors.length = 0; // the 401s above are expected

  // --- API down: friendly message instead of a crash
  api.p.kill('SIGKILL'); // hard stop: a graceful stop may still serve keep-alive requests
  await sleep(1000);
  await page.goto(WEB, { waitUntil: 'networkidle0' });
  await page.$eval('#contact', (el) => el.scrollIntoView());
  await page.type('#contact input[name="name"]', 'Offline Test');
  await page.type('#contact input[name="email"]', 'offline@example.com');
  await page.type('#contact textarea[name="message"]', 'Is anyone there?');
  await page.click('#contact button[type="submit"]');
  const friendly = await waitText('could not reach our server');
  const formText = friendly ? '' : await page.$eval('#contact', (el) => el.innerText.slice(0, 1500));
  check('API down: contact form shows a friendly message', friendly, formText.replace(/\s+/g, ' ').slice(-400));

  check('No CSP violations on any page', cspViolations.length === 0, cspViolations.slice(0, 3).join(' | '));
  await browser.close();
}

try {
  await main();
} catch (e) {
  check('E2E run completed', false, e.message);
} finally {
  procs.forEach((p) => p.kill('SIGTERM'));
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exitCode = failed.length ? 1 : 0;
  setTimeout(() => process.exit(process.exitCode), 1500);
}
