// Admin panel E2E: every admin feature driven in Google Chrome against the real API
// (server/server.js, NODE_ENV=test) + in-memory MongoDB + the production client build served
// with the real Cloudflare _headers (CSP). Each step is checked in the UI AND in MongoDB / the API.
//
// Run:  cd qa && node admin-e2e.mjs            (prints PASS/FAIL per check, exit code 1 on failure)
// Ports: API 5062, web 4181, MongoDB 27141 (different from run-e2e.mjs, both can exist side by side).
// Nothing outside this machine is contacted: every non-local browser request is answered locally
// (fake Cloudinary image URLs get a 1x1 PNG, Google Fonts get an empty stylesheet).
import { spawn, execFileSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer-core';
import mongoose from '../server/node_modules/mongoose/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API_PORT = 5062; // 5061 (SIP) is on the browser "unsafe ports" list: fetch and Chrome refuse it
const WEB_PORT = 4181;
const MONGO_PORT = 27141;
const API_ORIGIN = `http://127.0.0.1:${API_PORT}`;
const API = `${API_ORIGIN}/api`;
const WEB = `http://localhost:${WEB_PORT}`;
const ADMIN = { email: 'qa-admin@tattvatechsolutions.in', password: 'qa-admin-password-123', name: 'QA Admin' };
const NEW_PASSWORD = 'qa-new-password-456!';
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const OUT = path.join(ROOT, 'qa', 'out', 'admin');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tattva-admin-e2e-'));
const ONLY = (process.env.ONLY || '').split(',').filter(Boolean); // e.g. ONLY=jobs,mobile

const procs = [];
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `  (${String(detail).slice(0, 400)})` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

// ---------- test files ----------
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const file = (name, content) => {
  const f = path.join(TMP, name);
  fs.writeFileSync(f, content);
  return f;
};
const IMG_A = file('cover-a.png', PNG_1X1);
const IMG_B = file('cover-b.png', PNG_1X1);
const IMG_BIG = file('too-big.png', Buffer.concat([PNG_1X1, Buffer.alloc(4 * 1024 * 1024 + 1024, 7)]));
const NOT_IMAGE = file('notes.txt', 'this is not an image');
const SVG = file('vector.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
const RESUME_BYTES = Buffer.from('%PDF-1.4\n% QA resume used by admin-e2e\n%%EOF\n');

let api; // API process handle
let serverEnv;
let db; // direct MongoDB access (independent of the API)
let dbConn;
let browser;
let page;
let token; // admin token for independent API checks
const consoleErrors = [];
const cspViolations = [];
const dialogs = [];
const blockedExternal = [];
const apiCalls = []; // { method, url, status }

const col = (name) => db.collection(name);
const apiJson = async (pathname, opts = {}) => {
  const res = await fetch(`${API}${pathname}`, {
    ...opts,
    headers: { ...(opts.body && !(opts.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}), ...(opts.auth === false ? {} : { Authorization: `Bearer ${opts.token || token}` }), ...(opts.headers || {}) },
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* not json */
  }
  return { status: res.status, body };
};

const startApi = async () => {
  api = await start('node', ['server/server.js'], serverEnv, 'listening on port');
};

// ---------- browser helpers ----------
const norm = (s) => s.replace(/\s+/g, ' ').trim();
const bodyText = () => page.evaluate(() => document.body.innerText);
const hasText = async (t) => (await bodyText()).toLowerCase().includes(t.toLowerCase());
const waitText = async (t, timeout = 8000) => {
  try {
    await page.waitForFunction((s) => document.body.innerText.toLowerCase().includes(s), { timeout }, t.toLowerCase());
    return true;
  } catch {
    return false;
  }
};
const waitGone = async (t, timeout = 8000) => {
  try {
    await page.waitForFunction((s) => !document.body.innerText.toLowerCase().includes(s), { timeout }, t.toLowerCase());
    return true;
  } catch {
    return false;
  }
};
const waitFor = async (fn, timeout = 8000, ...args) => {
  try {
    await page.waitForFunction(fn, { timeout }, ...args);
    return true;
  } catch {
    return false;
  }
};
// until(): poll a Node-side async condition (DB / API state)
const until = async (fn, timeout = 6000) => {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return v;
    await sleep(120);
  }
};

// Finds a VISIBLE element by selector + text (textContent, so CSS uppercase does not matter).
const find = async (selector, text, { exact = false, timeout = 6000 } = {}) => {
  const end = Date.now() + timeout;
  for (;;) {
    const h = await page.evaluateHandle(
      (sel, t, ex) => {
        const n = (s) => (s || '').replace(/\s+/g, ' ').trim();
        // the top-most open dialog wins, so that we never click something behind an overlay
        const overlays = [...document.querySelectorAll('.fixed.inset-0')].filter((o) => o.getClientRects().length);
        const scopes = overlays.length ? [overlays[overlays.length - 1]] : [document];
        for (const scope of scopes) {
          const el = [...scope.querySelectorAll(sel)].find((e) => {
            if (!e.getClientRects().length) return false;
            if (t == null) return true;
            const c = n(e.textContent);
            return ex ? c === t : c.includes(t);
          });
          if (el) return el;
        }
        return null;
      },
      selector,
      text ?? null,
      exact
    );
    const el = h.asElement();
    if (el) return el;
    if (Date.now() > end) throw new Error(`no visible ${selector}${text ? ` with "${text}"` : ''}`);
    await sleep(100);
  }
};
// Real mouse click (so an element covered by something else is a failure, like for a real user).
const click = async (selector, text, opts) => {
  const el = await find(selector, text, opts);
  await el.evaluate((e) => e.scrollIntoView({ block: 'center', inline: 'nearest' }));
  await el.click();
  return el;
};
// An element near a heading/text: walks up from the element containing `text` until `inner` is found.
const near = async (anchorSel, text, inner, timeout = 6000) => {
  const end = Date.now() + timeout;
  for (;;) {
    const h = await page.evaluateHandle(
      (aSel, t, inn) => {
        const n = (s) => (s || '').replace(/\s+/g, ' ').trim();
        const a = [...document.querySelectorAll(aSel)].find((e) => e.getClientRects().length && n(e.textContent).includes(t));
        let node = a;
        while (node && node !== document.body) {
          const hit = node.querySelector(inn);
          if (hit) return hit;
          node = node.parentElement;
        }
        return null;
      },
      anchorSel,
      text,
      inner
    );
    const el = h.asElement();
    if (el) return el;
    if (Date.now() > end) throw new Error(`nothing matching ${inner} near ${anchorSel} "${text}"`);
    await sleep(100);
  }
};
const clickNear = async (anchorSel, text, inner) => {
  const el = await near(anchorSel, text, inner);
  await el.evaluate((e) => e.scrollIntoView({ block: 'center', inline: 'nearest' }));
  await el.click();
};
// Form control of the open dialog by its label text.
const field = async (label) => {
  const h = await page.evaluateHandle((lab) => {
    const n = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const overlays = [...document.querySelectorAll('.fixed.inset-0')].filter((o) => o.getClientRects().length);
    const scope = overlays.length ? overlays[overlays.length - 1] : document;
    const l = [...scope.querySelectorAll('label')].find((x) => n(x.textContent).startsWith(lab));
    if (!l) return null;
    return l.querySelector('input,textarea,select') || (l.htmlFor && document.getElementById(l.htmlFor)) || l.parentElement.querySelector('input:not([type=file]),textarea,select');
  }, label);
  const el = h.asElement();
  if (!el) throw new Error(`no form field labelled "${label}"`);
  return el;
};
const clear = async (el) => {
  await el.focus();
  await page.keyboard.down('Control');
  await page.keyboard.press('a');
  await page.keyboard.up('Control');
  await page.keyboard.press('Backspace');
};
const fill = async (label, value) => {
  const el = await field(label);
  await el.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await clear(el);
  if (value) {
    if (value.length > 300) {
      // long text: typed in one step (like a paste), still through real input events
      await el.focus();
      await page.keyboard.sendCharacter(value);
    } else {
      await el.type(value);
    }
  }
};
const valueOf = async (label) => (await field(label)).evaluate((e) => (e.type === 'checkbox' ? e.checked : e.value));
const choose = async (label, value) => {
  const el = await field(label);
  await el.select(value);
};
const setCheckbox = async (label, wanted) => {
  const el = await field(label);
  if ((await el.evaluate((e) => e.checked)) !== wanted) await el.click();
};
// <input type=date>: typed keystrokes depend on the browser locale, so the value is set the way
// React listens for it (native setter + input event).
const setDate = async (label, iso) => {
  const el = await field(label);
  await el.evaluate((e, v) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, v);
    e.dispatchEvent(new Event('input', { bubbles: true }));
    e.dispatchEvent(new Event('change', { bubbles: true }));
  }, iso);
};
const upload = async (filePath) => {
  const h = await page.evaluateHandle(() => {
    const overlays = [...document.querySelectorAll('.fixed.inset-0')].filter((o) => o.getClientRects().length);
    return (overlays.length ? overlays[overlays.length - 1] : document).querySelector('input[type=file]');
  });
  await h.asElement().uploadFile(filePath);
};
const toast = async (substr, type, timeout = 6000) =>
  waitFor(
    (s, t) => {
      const el = document.querySelector('[data-testid="admin-toast"]');
      return Boolean(el && el.dataset.type === t && el.textContent.toLowerCase().includes(s.toLowerCase()));
    },
    timeout,
    substr,
    type
  );
const toastText = () => page.evaluate(() => document.querySelector('[data-testid="admin-toast"]')?.textContent || '');
const dismissToast = async () => {
  await page.evaluate(() => document.querySelector('[data-testid="admin-toast"] button')?.click());
};
const dialogOpen = () => page.evaluate(() => [...document.querySelectorAll('.fixed.inset-0')].some((o) => o.getClientRects().length));
const waitDialogClosed = () => waitFor(() => ![...document.querySelectorAll('.fixed.inset-0')].some((o) => o.getClientRects().length));
const tab = async (label) => {
  const mobile = page.viewport().width < 768;
  if (mobile) {
    const open = await page.evaluate(() => [...document.querySelectorAll('button')].some((b) => b.getClientRects().length && b.textContent.includes('Candidate Applications')));
    if (!open) await (await find('div.md\\:hidden.sticky button:last-of-type')).click();
  }
  await click('button', label);
  await waitFor(() => !document.body.innerText.includes('Loading'), 8000);
};
const rowsWith = (text) => page.evaluate((t) => [...document.querySelectorAll('tbody tr')].filter((r) => r.innerText.includes(t)).length, text);
const rowCount = () => page.evaluate(() => document.querySelectorAll('tbody tr').length);
const search = async (placeholderStart, value) => {
  const el = await find(`input[placeholder^="${placeholderStart}"]`);
  await clear(el);
  if (value) await el.type(value);
  await page.keyboard.press('Enter');
  await sleep(150);
  await waitFor(() => !document.body.innerText.includes('Loading'), 8000);
};
const lsToken = () => page.evaluate(() => localStorage.getItem('tattva_admin_token'));
const LF = 'form:has(input[name="password"])';
const loginVisible = async (timeout = 6000) => {
  try {
    await page.waitForSelector(`${LF} input[name="email"]`, { visible: true, timeout });
    return true;
  } catch {
    return false;
  }
};
const loginUI = async (email, password) => {
  const e = await page.$(`${LF} input[name="email"]`);
  const p = await page.$(`${LF} input[name="password"]`);
  await clear(e);
  if (email) await e.type(email);
  await clear(p);
  if (password) await p.type(password);
  await page.click(`${LF} button[type="submit"]`);
};
const gotoAdmin = async () => {
  await page.goto(`${WEB}/admin`, { waitUntil: 'networkidle0' });
};
const ensureLoggedIn = async (password = ADMIN.password) => {
  await gotoAdmin();
  if (await loginVisible(1500)) {
    await loginUI(ADMIN.email, password);
    await waitText('Total Client Enquiries');
  }
};
const publicPageText = async (hash = '') => {
  await page.goto(`${WEB}/${hash}`, { waitUntil: 'networkidle0' });
  await page.evaluate(async () => {
    for (let y = 0; y < document.body.scrollHeight; y += 500) {
      window.scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 40));
    }
  });
  await sleep(600);
  return bodyText();
};
const shot = async (name) => {
  fs.mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
};
const unexpectedErrors = () => consoleErrors.filter((e) => !/Failed to load resource/.test(e));
const section = async (id, title, fn) => {
  if (ONLY.length && !ONLY.includes(id)) return;
  console.log(`\n--- ${title}`);
  const before = unexpectedErrors().length;
  try {
    await fn();
  } catch (e) {
    check(`[${id}] section ran to the end`, false, e.message);
    await shot(`FAILED-${id}`).catch(() => {});
    // leave a clean state for the next section
    await page.keyboard.press('Escape').catch(() => {});
  }
  const errs = unexpectedErrors().slice(before);
  check(`[${id}] no JavaScript errors / crashes in the console`, errs.length === 0, errs.slice(0, 3).join(' | '));
};

// ======================================================================================
async function main() {
  // 1. Database
  const mongo = await start('node', ['qa/mongo.mjs', String(MONGO_PORT)], {}, 'mongodb://');
  const MONGODB_URI = mongo.out.trim().split('\n').pop().replace(/\/$/, '') + '/tattva_admin_e2e';
  serverEnv = {
    MONGODB_URI,
    JWT_SECRET: 'admin-e2e-secret-0123456789abcdef0123456789abcdef',
    PORT: String(API_PORT),
    NODE_ENV: 'test',
    CORS_ORIGINS: WEB,
  };
  dbConn = await mongoose.createConnection(MONGODB_URI).asPromise();
  db = dbConn.db;

  // 2. Admin account (CLI script = the only way to create one)
  execFileSync('node', ['server/scripts/create-admin.js', '--email', ADMIN.email, '--name', ADMIN.name], {
    cwd: ROOT,
    env: { ...process.env, ...serverEnv, ADMIN_PASSWORD: ADMIN.password },
    stdio: 'ignore',
  });

  // 3. API
  await startApi();
  token = (await apiJson('/auth/login', { method: 'POST', body: JSON.stringify(ADMIN), auth: false })).body.token;

  // 4. Client build + static server with the Cloudflare headers
  const dist = path.join(TMP, 'dist');
  execFileSync('npx', ['vite', 'build', '--outDir', dist, '--emptyOutDir'], {
    cwd: path.join(ROOT, 'client'),
    env: { ...process.env, VITE_API_BASE_URL: API },
    stdio: 'ignore',
  });
  const hdr = path.join(dist, '_headers');
  fs.writeFileSync(hdr, fs.readFileSync(hdr, 'utf8').replace("connect-src 'self' https:", `connect-src 'self' https: ${API_ORIGIN}`).replace(/; upgrade-insecure-requests/, ''));
  await start('node', ['qa/static-server.mjs', dist, String(WEB_PORT)], {}, 'static on');

  // 5. Browser
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  page = await browser.newPage();
  await page.setViewport({ width: 1366, height: 900 });
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
    if (/Content Security Policy/i.test(m.text())) cspViolations.push(m.text());
  });
  page.on('pageerror', (e) => consoleErrors.push(`PAGEERROR ${String(e)}`));
  page.on('dialog', async (d) => {
    dialogs.push(`${d.type()}: ${d.message()}`);
    await d.dismiss();
  });
  page.on('response', (r) => {
    if (r.url().startsWith(API)) apiCalls.push({ method: r.request().method(), url: r.url().slice(API.length), status: r.status(), headers: r.headers(), reqHeaders: r.request().headers() });
  });
  await page.evaluateOnNewDocument(() => {
    document.addEventListener('securitypolicyviolation', (e) => console.error(`Content Security Policy violation: ${e.violatedDirective} ${e.blockedURI}`));
  });
  // No request leaves this machine.
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const u = req.url();
    if (u.startsWith(WEB) || u.startsWith(API_ORIGIN) || u.startsWith('data:') || u.startsWith('blob:')) return req.continue();
    if (u.startsWith('https://res.cloudinary.com/test-cloud/')) return req.respond({ status: 200, contentType: 'image/png', body: PNG_1X1 });
    if (/^https:\/\/fonts\.(googleapis|gstatic)\.com\//.test(u)) return req.respond({ status: 200, contentType: u.includes('gstatic') ? 'font/woff2' : 'text/css', body: '' });
    blockedExternal.push(u);
    return req.respond({ status: 204, body: '' });
  });
  const cdp = await page.createCDPSession();
  const downloadDir = path.join(TMP, 'downloads');
  fs.mkdirSync(downloadDir);
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir });

  // ---------- seed (through the public endpoints, like real visitors) ----------
  const seedContact = (i, extra = {}) =>
    apiJson('/contact', { method: 'POST', auth: false, body: JSON.stringify({ name: `Enquirer ${i}`, email: `enquirer${i}@example.in`, company: i % 2 ? `Company ${i}` : '', message: `Message number ${i}: we need a website.`, ...extra }) });
  for (let i = 1; i <= 3; i += 1) {
    await seedContact(i);
    await sleep(15);
  }
  const seedJob = (await apiJson('/jobs', { method: 'POST', body: JSON.stringify({ title: 'Seed Role (R&D)', location: 'Gwalior', description: 'Seeded vacancy for the applications tests', employmentType: 'Internship' }) })).body.data;
  const seedApplication = async (name, email) => {
    const fd = new FormData();
    fd.append('applicantName', name);
    fd.append('email', email);
    fd.append('phone', '+91 98765 43210');
    fd.append('portfolioUrl', 'https://example.in/portfolio');
    fd.append('coverLetter', `Cover letter of ${name}`);
    fd.append('jobId', seedJob._id);
    fd.append('resume', new Blob([RESUME_BYTES], { type: 'application/pdf' }), 'resume.pdf');
    return apiJson('/applications', { method: 'POST', auth: false, body: fd });
  };
  await seedApplication('Candidate Alpha', 'alpha@example.in');
  await sleep(15);
  await seedApplication('Candidate Beta', 'beta@example.in');

  // ====================================================================================
  await section('login', 'Login', async () => {
    await gotoAdmin();
    check('Login: /admin without a session shows the login dialog', await loginVisible());
    const before = apiCalls.filter((c) => c.url.startsWith('/auth/login')).length;
    await page.click(`${LF} button[type="submit"]`);
    await sleep(400);
    const invalid = await page.$eval(`${LF} input[name="email"]`, (e) => !e.checkValidity());
    check('Login: empty fields are stopped by the form (no request sent, dialog stays)', invalid && apiCalls.filter((c) => c.url.startsWith('/auth/login')).length === before && (await loginVisible(500)));
    await loginUI(ADMIN.email, '');
    await sleep(300);
    check('Login: email without password is stopped by the form', apiCalls.filter((c) => c.url.startsWith('/auth/login')).length === before);
    await loginUI(ADMIN.email, 'wrong-password-xyz');
    check('Login: wrong password -> "Invalid email or password"', await waitText('Invalid email or password'));
    await loginUI('nobody@example.in', ADMIN.password);
    await sleep(300);
    check('Login: unknown email -> same message (no account enumeration)', await waitText('Invalid email or password'));
    check('Login: failed attempts store no token', (await lsToken()) === null);
    await loginUI(ADMIN.email.toUpperCase(), ADMIN.password);
    check('Login: correct password (email in capitals) opens the dashboard', await waitText('Total Client Enquiries'));
    const t = await lsToken();
    const me = await apiJson('/auth/me', { token: t });
    check('Login: token saved in the browser is valid for the API', me.status === 200 && me.body.user.email === ADMIN.email);
    check('Login: admin name and email shown in the header', (await hasText(ADMIN.name)) && (await hasText(ADMIN.email)));
    await page.reload({ waitUntil: 'networkidle0' });
    check('Login: session survives a page reload', await waitText('Total Client Enquiries'));
  });

  // ====================================================================================
  await section('dashboard', 'Dashboard', async () => {
    await ensureLoggedIn();
    await tab('Overview');
    await waitText('Total Client Enquiries');
    const cards = await page.evaluate(() =>
      Object.fromEntries(
        [...document.querySelectorAll('div.cursor-pointer')].map((c) => [c.querySelector('span').textContent.trim(), { value: c.querySelector('.text-3xl').textContent.trim(), sub: c.querySelector('.text-blue-600 span').textContent.trim() }])
      )
    );
    const n = async (c, q = {}) => String(await col(c).countDocuments(q));
    const expected = {
      'Total Client Enquiries': { value: await n('contacts'), sub: `${await n('contacts', { status: 'New' })} New pending` },
      'SaaS Products': { value: await n('products', { isPublished: true }), sub: `${await n('products')} In-house catalog` },
      'Work & Projects': { value: await n('projects', { isPublished: true }), sub: `${await n('projects')} Total portfolio` },
      'Insights & Case Studies': { value: await n('insights', { isPublished: true }), sub: `${await n('insights')} Articles published` },
      'Active Job Vacancies': { value: await n('jobs', { status: 'Published' }), sub: 'Live on Careers page' },
      'Total Job Applications': { value: await n('applications'), sub: `${await n('applications', { status: 'New' })} New candidate profiles` },
    };
    check('Dashboard: all 6 cards equal the MongoDB counts', JSON.stringify(cards) === JSON.stringify(expected), `${JSON.stringify(cards)} vs ${JSON.stringify(expected)}`);
    check('Dashboard: seeded numbers are the expected ones (3 enquiries, 2 applications, 1 job)', cards['Total Client Enquiries']?.value === '3' && cards['Total Job Applications']?.value === '2' && cards['Active Job Vacancies']?.value === '1');
    const recent = await page.evaluate(() => [...document.querySelectorAll('.divide-y > div .font-bold.truncate')].map((e) => e.textContent.trim()));
    const dbRecent = [...(await col('contacts').find().sort({ createdAt: -1 }).limit(5).toArray()).map((c) => c.name), ...(await col('applications').find().sort({ createdAt: -1 }).limit(5).toArray()).map((a) => a.applicantName)];
    check('Dashboard: recent enquiries + applications lists match MongoDB (newest first)', JSON.stringify(recent) === JSON.stringify(dbRecent), `${recent} vs ${dbRecent}`);
    await click('div.cursor-pointer', 'Total Job Applications');
    check('Dashboard: clicking a card opens that section', await waitText('Candidate Alpha'));
    await tab('Overview');
    await click('button', 'View All (3)');
    check('Dashboard: "View All" opens the enquiries list', await waitText('Enquirer 1'));
  });

  // ====================================================================================
  await section('enquiries', 'Enquiries', async () => {
    await ensureLoggedIn();
    await tab('Client Enquiries');
    await waitText('Enquirer 1');
    const names = await page.evaluate(() => [...document.querySelectorAll('tbody tr td:first-child .font-bold')].map((e) => e.textContent));
    check('Enquiries: list shows all enquiries, newest first', JSON.stringify(names) === JSON.stringify(['Enquirer 3', 'Enquirer 2', 'Enquirer 1']), names);
    await search('Search by client', 'enquirer2@');
    check('Enquiries: search (by email) shows only the match', (await rowCount()) === 1 && (await rowsWith('Enquirer 2')) === 1);
    await search('Search by client', 'Company 3');
    check('Enquiries: search (by company) shows only the match', (await rowCount()) === 1 && (await rowsWith('Enquirer 3')) === 1);
    await search('Search by client', '.*');
    check('Enquiries: search text is not treated as a pattern (".*" finds nothing) and an empty result is explained', (await rowCount()) === 0 && (await hasText('No client enquiries found')) && (await hasText('Adjust your search')));
    await search('Search by client', '');
    check('Enquiries: clearing the search shows everything again', (await rowCount()) === 3);

    // status from the table
    const sel = await near('tbody tr td', 'Enquirer 2', 'select');
    await sel.select('Contacted');
    check('Enquiries: status change shows a confirmation', await toast('Enquiry marked as "Contacted"', 'success'));
    check('Enquiries: status saved in MongoDB', await until(async () => (await col('contacts').findOne({ name: 'Enquirer 2' })).status === 'Contacted'));
    await click('button', 'Contacted', { exact: true });
    await waitFor(() => document.querySelectorAll('tbody tr').length === 1);
    check('Enquiries: status filter "Contacted" shows exactly that enquiry', (await rowCount()) === 1 && (await rowsWith('Enquirer 2')) === 1);
    await click('button', 'Converted', { exact: true });
    check('Enquiries: filter with no matches shows the empty state', await waitText('No client enquiries found'));
    await click('button', 'All', { exact: true });
    await waitFor(() => document.querySelectorAll('tbody tr').length === 3);

    // detail dialog
    await clickNear('tbody tr td', 'Enquirer 1', 'button[title="View Details"]');
    check('Enquiries: detail dialog shows the full message, email and date', (await waitText('Client Enquiry Details')) && (await hasText('Message number 1: we need a website.')) && (await hasText('enquirer1@example.in')));
    await (await find('select')).select('In Discussion');
    check('Enquiries: status changed inside the dialog -> confirmation visible ABOVE the dialog', (await toast('In Discussion', 'success')) && (await page.evaluate(() => {
      const t = document.querySelector('[data-testid="admin-toast"]').getBoundingClientRect();
      const top = document.elementFromPoint(t.left + t.width / 2, t.top + t.height / 2);
      return Boolean(top && top.closest('[data-testid="admin-toast"]'));
    })));
    check('Enquiries: dialog status saved in MongoDB', await until(async () => (await col('contacts').findOne({ name: 'Enquirer 1' })).status === 'In Discussion'));
    await fill('Internal Notes', 'Called on Monday.\nSend proposal by Friday.');
    await click('button', 'Save Notes');
    check('Enquiries: notes saved (confirmation shown)', await toast('Notes saved', 'success'));
    check('Enquiries: notes stored in MongoDB', await until(async () => (await col('contacts').findOne({ name: 'Enquirer 1' })).notes === 'Called on Monday.\nSend proposal by Friday.'));
    await click('button[aria-label="Close enquiry details"]');
    await waitDialogClosed();
    await page.reload({ waitUntil: 'networkidle0' });
    await tab('Client Enquiries');
    await clickNear('tbody tr td', 'Enquirer 1', 'button[title="View Details"]');
    await waitText('Client Enquiry Details');
    check('Enquiries: notes and status are still there after a reload', (await valueOf('Internal Notes')) === 'Called on Monday.\nSend proposal by Friday.' && (await (await find('select')).evaluate((e) => e.value)) === 'In Discussion');
    const reply = await (await find('a', 'Reply via Email')).evaluate((a) => a.getAttribute('href'));
    check('Enquiries: "Reply via Email" is a well-formed mailto link', /^mailto:enquirer1@example\.in\?subject=[^ &#]+$/.test(reply), reply);

    // delete from inside the dialog: cancel first, then confirm
    await click('button', 'Delete Enquiry');
    check('Enquiries: delete asks for confirmation', await waitText('Delete Enquiry?'));
    await click('button', 'Cancel');
    await sleep(300);
    check('Enquiries: Cancel keeps the enquiry (UI + MongoDB)', (await hasText('Client Enquiry Details')) && (await col('contacts').countDocuments({ name: 'Enquirer 1' })) === 1);
    await click('button', 'Delete Enquiry');
    await click('button', 'Yes, Delete');
    check('Enquiries: confirmed delete removes it from the list', (await toast('Enquiry deleted', 'success')) && (await waitDialogClosed()) && (await rowsWith('Enquirer 1')) === 0 && (await rowCount()) === 2);
    check('Enquiries: deleted in MongoDB', (await col('contacts').countDocuments({ name: 'Enquirer 1' })) === 0);
    // delete from the table
    await clickNear('tbody tr td', 'Enquirer 3', 'button[title="Delete Enquiry"]');
    await click('button', 'Yes, Delete');
    await waitFor(() => document.querySelectorAll('tbody tr').length === 1);
    await clickNear('tbody tr td', 'Enquirer 2', 'button[title="Delete Enquiry"]');
    await click('button', 'Yes, Delete');
    check('Enquiries: empty list explains itself ("No client enquiries yet")', (await waitText('No client enquiries yet')) && (await col('contacts').countDocuments()) === 0);

    // long content must stay usable
    await seedContact(9, { name: 'Long Message Person', message: `${'Long line of text with spaces. '.repeat(60)}\n${'x'.repeat(120)}` });
    await click('button[title="Refresh"]');
    await clickNear('tbody tr td', 'Long Message Person', 'button[title="View Details"]');
    await waitText('Client Enquiry Details');
    const fits = await page.evaluate(() => {
      const d = [...document.querySelectorAll('.fixed.inset-0 > div')].pop();
      const r = d.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= window.innerHeight && r.right <= window.innerWidth && d.scrollWidth <= d.clientWidth + 1;
    });
    check('Enquiries: a 2,000-character message keeps the dialog inside the screen (scrolls inside)', fits);
    await click('button[aria-label="Close enquiry details"]');
  });

  // ====================================================================================
  // Products / Projects / Insights share the same checks.
  const cms = [
    {
      id: 'products',
      tab: 'Products Management',
      collection: 'products',
      api: 'products',
      addButton: 'Add Product',
      submitNew: 'Publish Product',
      submitEdit: 'Save Product Changes',
      titleKey: 'name',
      titleLabel: 'Product Name',
      rowSel: 'tbody tr td',
      searchPh: 'Search products',
      deleteTitle: 'Delete SaaS Product?',
      kindKey: 'previewType',
      kindDefault: 'mail',
      publicHash: '#products',
      emptyText: 'No products found',
      toggle: async (title) => clickNear('tbody tr td', title, 'td:nth-child(6) button'),
      isDraftShown: async (title) => (await (await near('tbody tr td', title, 'td:nth-child(6) button')).evaluate((b) => b.textContent.trim())) === 'Draft',
      edit: (title) => clickNear('tbody tr td', title, 'button[title="Edit"]'),
      del: (title) => clickNear('tbody tr td', title, 'button[title="Delete"]'),
      noFakeDefaults: async () => {
        const v = [await valueOf('Active Users'), await valueOf('Delivery / Uptime'), await valueOf('Growth / Velocity'), await valueOf('Key Features')];
        return { ok: v.every((x) => x === ''), detail: JSON.stringify(v) };
      },
      fillAll: async (t) => {
        await fill('Product Name', t);
        await fill('Category', 'CRM');
        await fill('Tagline', `${t} tagline`);
        await fill('Badge', 'New');
        await choose('Icon Style', 'Bot');
        await choose('Card Mockup Style', 'analytics');
        await fill('Detailed Description', `${t} description line 1\nline 2`);
        await fill('Key Features', 'Feature one, Feature two ,Feature three');
        await fill('Product / Demo URL', 'https://example.in/demo');
        await fill('Active Users', '12');
        await fill('Delivery / Uptime', '99%');
        await fill('Growth / Velocity', '2x');
        await setCheckbox('Feature prominently', true);
      },
      expectDoc: (t) => ({ name: t, category: 'CRM', tagline: `${t} tagline`, badge: 'New', icon: 'Bot', previewType: 'analytics', description: `${t} description line 1\nline 2`, features: ['Feature one', 'Feature two', 'Feature three'], productUrl: 'https://example.in/demo', metrics: { activeUsers: '12', deliveryRate: '99%', engagement: '2x' }, isFeatured: true, isPublished: true, coverImage: '' }),
      badUrl: async () => fill('Product / Demo URL', 'ftp://example.in/file'),
      badUrlMessage: 'Product URL must start with http',
      requiredMinimum: async (t) => {
        await fill('Product Name', t);
        await fill('Tagline', `${t} tagline`);
      },
      categoryPill: 'CRM',
      otherPill: 'Analytics',
    },
    {
      id: 'projects',
      tab: 'Work & Projects',
      collection: 'projects',
      api: 'projects',
      addButton: 'Add Completed Project',
      submitNew: 'Save Project',
      submitEdit: 'Update Project',
      titleKey: 'title',
      titleLabel: 'Project Title',
      rowSel: 'h3',
      searchPh: 'Search by title, client',
      deleteTitle: 'Delete Work Project?',
      kindKey: 'previewType',
      kindDefault: 'crm_dark',
      publicHash: '#work',
      emptyText: 'No projects added yet',
      toggle: async (title) => clickNear('h3', title, 'button[title*="ublish"]'),
      isDraftShown: async (title) => (await (await near('h3', title, 'button[title*="ublish"]')).evaluate((b) => b.textContent.trim())) === 'Publish',
      edit: (title) => clickNear('h3', title, 'button[title="Edit Project"]'),
      del: (title) => clickNear('h3', title, 'button[title="Delete Project"]'),
      noFakeDefaults: async () => {
        const v = [await valueOf('Impact Metric'), await valueOf('Technologies')];
        return { ok: v.every((x) => x === ''), detail: JSON.stringify(v) };
      },
      fillAll: async (t) => {
        await fill('Project Title', t);
        await fill('Client Name', 'QA Client Pvt Ltd');
        await choose('Category', 'AI Solutions');
        await fill('Impact Metric', 'Pilot project');
        await fill('Technologies', 'React, Node.js ,MongoDB');
        await fill('Project Description', `${t} description line 1\nline 2`);
        await fill('Live Demo / Project URL', 'https://example.in/project');
      },
      expectDoc: (t) => ({ title: t, clientName: 'QA Client Pvt Ltd', category: 'AI Solutions', impactMetric: 'Pilot project', technologies: ['React', 'Node.js', 'MongoDB'], description: `${t} description line 1\nline 2`, projectUrl: 'https://example.in/project', isPublished: true, coverImage: '' }),
      badUrl: async () => fill('Live Demo / Project URL', 'ftp://example.in/file'),
      badUrlMessage: 'Project URL must start with http',
      requiredMinimum: async (t) => {
        await fill('Project Title', t);
        await fill('Client Name', 'Min Client');
        await fill('Project Description', 'Min description');
      },
      categoryPill: 'AI Solutions',
      otherPill: 'Mobile Apps',
    },
    {
      id: 'insights',
      tab: 'Insights & Case Studies',
      collection: 'insights',
      api: 'insights',
      addButton: 'Add Case Study / Insight',
      submitNew: 'Publish Insight',
      submitEdit: 'Save Changes',
      titleKey: 'title',
      titleLabel: 'Headline / Title',
      rowSel: 'tbody tr td',
      searchPh: 'Search articles',
      deleteTitle: 'Delete Insight / Case Study?',
      kindKey: 'previewVisual',
      kindDefault: 'robot',
      publicHash: '#insights',
      emptyText: 'No articles or case studies found',
      toggle: async (title) => clickNear('tbody tr td', title, 'td:nth-child(5) button'),
      isDraftShown: async (title) => (await (await near('tbody tr td', title, 'td:nth-child(5) button')).evaluate((b) => b.textContent.trim())) === 'Draft',
      edit: (title) => clickNear('tbody tr td', title, 'button[title="Edit"]'),
      del: (title) => clickNear('tbody tr td', title, 'button[title="Delete"]'),
      noFakeDefaults: async () => {
        const v = await valueOf('Author Name');
        return { ok: !/Aarav|Priya|Karan/.test(v), detail: v };
      },
      fillAll: async (t) => {
        await fill('Headline / Title', t);
        await fill('Tag / Category', 'Case Study');
        await fill('Author Name', 'QA Author');
        await fill('Estimated Read Time', '7 min read');
        await fill('Publication Date', 'Dec 22, 2026');
        await choose('Visual Card Style', 'code');
        await fill('Card Summary / Excerpt', `${t} summary`);
        await fill('Full Article / Case Study Story', `### Heading\n${t} body paragraph.\n\n- point one\n- point two`);
        await setCheckbox('Mark as Featured', true);
      },
      expectDoc: (t) => ({ title: t, tag: 'Case Study', author: 'QA Author', readTime: '7 min read', date: 'Dec 22, 2026', previewVisual: 'code', summary: `${t} summary`, content: `### Heading\n${t} body paragraph.\n\n- point one\n- point two`, isFeatured: true, isPublished: true, coverImage: '' }),
      badUrl: null,
      requiredMinimum: async (t) => {
        await fill('Headline / Title', t);
        await fill('Card Summary / Excerpt', 'Min summary');
      },
      categoryPill: 'Case Study',
      otherPill: 'Cloud',
    },
  ];

  for (const c of cms) {
    await section(c.id, c.tab, async () => {
      const L = c.tab.split(' ')[0];
      const T1 = `QA ${L} One`;
      const T2 = `QA ${L} Two (image)`;
      const one = () => col(c.collection).findOne({ [c.titleKey]: T1 });
      const two = () => col(c.collection).findOne({ [c.titleKey]: { $regex: `^QA ${L} Two` } });
      const posts = () => apiCalls.filter((x) => x.method === 'POST' && x.url.startsWith(`/${c.api}`)).length;

      await ensureLoggedIn();
      await tab(c.tab);
      check(`${L}: empty list explains itself`, await waitText(c.emptyText));

      // ---- create without image, all fields
      await click('button', c.addButton);
      await waitFor(() => document.querySelector('.fixed.inset-0 form'));
      const defaults = await c.noFakeDefaults();
      check(`${L}: new-item form has no invented default content`, defaults.ok, defaults.detail);
      const before = posts();
      await click('button[type="submit"]', c.submitNew);
      await sleep(400);
      check(`${L}: empty required fields are stopped by the form (nothing sent)`, posts() === before && (await dialogOpen()) && (await col(c.collection).countDocuments()) === 0);
      await c.fillAll(T1);
      await click('button[type="submit"]', c.submitNew);
      check(`${L}: create -> confirmation, dialog closes, item listed`, (await toast('', 'success')) && (await waitDialogClosed()) && (await waitText(T1)));
      const d1 = await one();
      const exp = c.expectDoc(T1);
      const got = d1 && Object.fromEntries(Object.keys(exp).map((k) => [k, d1[k]]));
      check(`${L}: every field stored correctly in MongoDB`, JSON.stringify(got) === JSON.stringify(exp), `${JSON.stringify(got)} vs ${JSON.stringify(exp)}`);

      // ---- server validation message reaches the admin
      if (c.badUrl) {
        await c.edit(T1);
        await waitFor(() => document.querySelector('.fixed.inset-0 form'));
        await c.badUrl();
        await click('button[type="submit"]', c.submitEdit);
        check(`${L}: server validation error is shown as a clear message and the form stays open`, (await toast(c.badUrlMessage, 'error')) && (await dialogOpen()), await toastText());
        check(`${L}: rejected edit changed nothing in MongoDB`, JSON.stringify(await one()) === JSON.stringify(d1));
        await dismissToast();
        await click('button', 'Cancel');
        await waitDialogClosed();
      }

      // ---- create with image + wrong file type + too large
      await click('button', c.addButton);
      await waitFor(() => document.querySelector('.fixed.inset-0 form'));
      await c.requiredMinimum(T2);
      await upload(NOT_IMAGE);
      const wrongType = (await toast('Only image files', 'error')) && !(await page.$('.fixed.inset-0 img[alt="Preview"]'));
      await dismissToast();
      await upload(SVG);
      check(`${L}: wrong file types (.txt, .svg) are refused with a clear message`, wrongType && (await toast('Only image files', 'error')) && !(await page.$('.fixed.inset-0 img[alt="Preview"]')));
      await dismissToast();
      await upload(IMG_BIG);
      check(`${L}: image over 4 MB is refused with a clear message before uploading`, (await toast('Maximum size is 4 MB', 'error')) && !(await page.$('.fixed.inset-0 img[alt="Preview"]')), await toastText());
      await dismissToast();
      await upload(IMG_A);
      check(`${L}: chosen image is previewed`, await waitFor(() => document.querySelector('.fixed.inset-0 img[alt="Preview"]')));
      await click('button[type="submit"]', c.submitNew);
      await waitDialogClosed();
      const d2 = await until(two);
      check(`${L}: create with image -> image URL stored, "uploaded image" style`, Boolean(d2) && /^https:\/\/res\.cloudinary\.com\/.+cover-a\.png$/.test(d2.coverImage) && d2[c.kindKey] === 'custom_image', JSON.stringify(d2 && { coverImage: d2.coverImage, kind: d2[c.kindKey] }));
      const imgA = d2.coverImage;

      // ---- edit: change fields + replace image
      await c.edit(T2);
      await waitFor(() => document.querySelector('.fixed.inset-0 form'));
      check(`${L}: edit form is filled with the saved values and shows the saved image`, (await valueOf(c.titleLabel)) === T2 && (await page.$eval('.fixed.inset-0 img[alt="Preview"]', (i) => i.src)) === imgA);
      const T2b = `QA ${L} Two edited`;
      await fill(c.titleLabel, T2b);
      await upload(IMG_B);
      await click('button[type="submit"]', c.submitEdit);
      await waitDialogClosed();
      const d2b = await until(async () => {
        const d = await two();
        return d && d[c.titleKey] === T2b ? d : null;
      });
      check(`${L}: edit -> changed field + replaced image stored, same record`, Boolean(d2b) && String(d2b._id) === String(d2._id) && /cover-b\.png$/.test(d2b.coverImage) && d2b.coverImage !== imgA && (await waitText(T2b)), JSON.stringify(d2b && d2b.coverImage));

      // ---- edit: remove image
      await c.edit(T2b);
      await waitFor(() => document.querySelector('.fixed.inset-0 form'));
      await click('button[aria-label="Remove image"]');
      await click('button[type="submit"]', c.submitEdit);
      await waitDialogClosed();
      const d2c = await until(async () => {
        const d = await two();
        return d && d.coverImage === '' ? d : null;
      });
      check(`${L}: removing the image clears it and falls back to a built-in visual`, Boolean(d2c) && d2c[c.kindKey] === c.kindDefault, JSON.stringify(d2c && { coverImage: d2c.coverImage, kind: d2c[c.kindKey] }));

      // ---- publish / unpublish + public site
      const pubNames = async () => (await apiJson(`/${c.api}`, { auth: false })).body.data.map((x) => x[c.titleKey]).sort();
      check(`${L}: public API lists exactly the published items`, JSON.stringify(await pubNames()) === JSON.stringify([T1, T2b].sort()), await pubNames());
      await c.toggle(T2b);
      check(`${L}: unpublish -> confirmation + shown as draft`, (await toast('hidden from the website', 'success')) && (await c.isDraftShown(T2b)));
      check(`${L}: unpublished in MongoDB and gone from the public API`, (await two()).isPublished === false && JSON.stringify(await pubNames()) === JSON.stringify([T1]));
      const anonAdmin = await apiJson(`/${c.api}/admin/all`, { auth: false });
      check(`${L}: the admin list (with drafts) is not readable without login`, anonAdmin.status === 401);
      let pub = await publicPageText(c.publicHash);
      check(`${L}: public website shows the published item and NOT the draft`, pub.includes(T1) && !pub.includes(T2b), `has T1=${pub.includes(T1)} has draft=${pub.includes(T2b)}`);
      await ensureLoggedIn();
      await tab(c.tab);
      await c.toggle(T2b);
      check(`${L}: publish again -> confirmation, MongoDB + public API updated`, (await toast('published on the website', 'success')) && (await two()).isPublished === true && JSON.stringify(await pubNames()) === JSON.stringify([T1, T2b].sort()));

      // ---- search + filter
      await search(c.searchPh, 'two edited');
      const items = async () => page.evaluate((sel, t1, t2) => ({ one: [...document.querySelectorAll(sel)].some((e) => e.textContent.includes(t1)), two: [...document.querySelectorAll(sel)].some((e) => e.textContent.includes(t2)) }), c.rowSel, T1, T2b);
      let s = await items();
      check(`${L}: search shows only the matching item`, !s.one && s.two, JSON.stringify(s));
      await search(c.searchPh, '');
      await click('button', c.categoryPill, { exact: true });
      await waitFor(() => !document.body.innerText.includes('Loading'));
      await sleep(300);
      s = await items();
      check(`${L}: category filter "${c.categoryPill}" shows the item in that category only`, s.one && !s.two, JSON.stringify(s));
      await click('button', c.otherPill, { exact: true });
      await sleep(300);
      await waitFor(() => !document.body.innerText.includes('Loading'));
      s = await items();
      check(`${L}: filter with no matches shows an empty state`, !s.one && !s.two && (await page.evaluate(() => /No .* (found|match)/i.test(document.body.innerText))));
      await click('button', 'All', { exact: true });
      await waitText(T1);

      // ---- delete (cancel, then confirm)
      await c.del(T2b);
      check(`${L}: delete asks for confirmation`, await waitText(c.deleteTitle));
      await click('button', 'Cancel');
      await waitDialogClosed();
      check(`${L}: Cancel keeps the item`, (await col(c.collection).countDocuments()) === 2 && (await hasText(T2b)));
      await c.del(T2b);
      await click('button', 'Yes, Delete');
      check(`${L}: confirmed delete removes it (UI + MongoDB + public API)`, (await waitDialogClosed()) && (await waitGone(T2b)) && (await col(c.collection).countDocuments()) === 1 && JSON.stringify(await pubNames()) === JSON.stringify([T1]));

      // ---- Insights only: preview reader + long article
      if (c.id === 'insights') {
        await clickNear('tbody tr td', T1, 'button[title="Preview Article"]');
        check('Insights: preview shows the article text', (await waitText('Close Preview')) && (await hasText(`${T1} body paragraph.`)) && (await hasText('By QA Author')));
        await click('button', 'Close Preview');
        await waitDialogClosed();
        const long = `${'यह एक लंबा लेख है। This is a long article. '.repeat(700)}END-OF-ARTICLE`;
        await c.edit(T1);
        await waitFor(() => document.querySelector('.fixed.inset-0 form'));
        await fill('Full Article / Case Study Story', long);
        await click('button[type="submit"]', c.submitEdit);
        await waitDialogClosed();
        check(`Insights: a ${Math.round(Buffer.byteLength(long) / 1024)} KB article (Hindi + English) is saved completely`, await until(async () => (await one()).content === long));
      }

      // keep T1 published for the final public-site check; show what the admin list looks like
      await shot(`desktop-${c.id}`);
    });
  }

  // ====================================================================================
  await section('jobs', 'Job vacancies', async () => {
    await ensureLoggedIn();
    await tab('Job Vacancies');
    await waitText('Seed Role (R&D)');
    const J = 'QA Backend Engineer';
    const job = () => col('jobs').findOne({ title: { $regex: '^QA Backend Engineer' } });

    await click('button', 'Post New Vacancy');
    await waitFor(() => document.querySelector('.fixed.inset-0 form'));
    const defaults = [await valueOf('Salary / Stipend'), await valueOf('Key Requirements'), await valueOf('Responsibilities')];
    check('Jobs: new-vacancy form has no invented salary / requirements', defaults.every((v) => v === ''), JSON.stringify(defaults));
    const before = apiCalls.filter((x) => x.method === 'POST' && x.url === '/jobs').length;
    await click('button[type="submit"]', 'Publish Vacancy');
    await sleep(300);
    check('Jobs: empty title/description is stopped by the form', apiCalls.filter((x) => x.method === 'POST' && x.url === '/jobs').length === before && (await dialogOpen()));
    await fill('Job Title', J);
    await fill('Department', 'Platform');
    await choose('Type', 'Contract');
    await fill('Location', 'Gwalior / Remote');
    await fill('Salary / Stipend', '');
    await setDate('Application Deadline', '2031-03-15');
    await fill('Description', 'Build and run our APIs.\nSecond line.');
    await fill('Key Requirements', 'Node.js\n\n  MongoDB  \nTesting');
    await fill('Responsibilities', 'Write code\nReview code');
    await click('button[type="submit"]', 'Publish Vacancy');
    check('Jobs: create -> confirmation and listed', (await toast('New job vacancy posted', 'success')) && (await waitDialogClosed()) && (await waitText(J)));
    const d = await job();
    const got = d && { title: d.title, department: d.department, employmentType: d.employmentType, location: d.location, salary: d.salary, deadline: d.deadline && d.deadline.toISOString().slice(0, 10), description: d.description, requirements: d.requirements, responsibilities: d.responsibilities, status: d.status };
    const exp = { title: J, department: 'Platform', employmentType: 'Contract', location: 'Gwalior / Remote', salary: '', deadline: '2031-03-15', description: 'Build and run our APIs.\nSecond line.', requirements: ['Node.js', 'MongoDB', 'Testing'], responsibilities: ['Write code', 'Review code'], status: 'Published' };
    check('Jobs: all fields, deadline and both lists stored correctly in MongoDB', JSON.stringify(got) === JSON.stringify(exp), `${JSON.stringify(got)} vs ${JSON.stringify(exp)}`);
    check('Jobs: deadline shown on the vacancy card', await page.evaluate((t) => [...document.querySelectorAll('h3')].find((h) => h.textContent === t).parentElement.textContent.includes('Deadline:'), J));

    let pub = await publicPageText('#careers');
    check('Jobs: public careers page lists the new vacancy', pub.includes(J) && pub.includes('Seed Role (R&D)'));
    await ensureLoggedIn();
    await tab('Job Vacancies');

    // edit
    await clickNear('h3', J, 'button[title="Edit Vacancy"]');
    await waitFor(() => document.querySelector('.fixed.inset-0 form'));
    check('Jobs: edit form shows the saved values (deadline, lists)', (await valueOf('Application Deadline')) === '2031-03-15' && (await valueOf('Key Requirements')) === 'Node.js\nMongoDB\nTesting' && (await valueOf('Type')) === 'Contract');
    await fill('Job Title', `${J} II`);
    await fill('Salary / Stipend', 'As per experience');
    await setDate('Application Deadline', '');
    await fill('Key Requirements', 'Node.js');
    await click('button[type="submit"]', 'Update Vacancy');
    await waitDialogClosed();
    const d2 = await until(async () => {
      const x = await job();
      return x.title === `${J} II` ? x : null;
    });
    check('Jobs: edit stored (title, salary, deadline cleared, list shortened), same record', Boolean(d2) && String(d2._id) === String(d._id) && d2.salary === 'As per experience' && d2.deadline === null && JSON.stringify(d2.requirements) === '["Node.js"]', JSON.stringify(d2));

    // search + status filter
    await search('Search by title, department', 'platform');
    check('Jobs: search (by department) shows only the match', (await hasText(`${J} II`)) && !(await hasText('Seed Role')));
    await search('Search by title, department', '');
    await waitText('Seed Role');

    // status: Closed -> not public; Draft -> not public; Published -> public
    const publicTitles = async () => (await apiJson('/jobs', { auth: false })).body.data.map((x) => x.title).sort();
    await (await near('h3', `${J} II`, 'select')).select('Closed');
    check('Jobs: status "Closed" -> confirmation, MongoDB updated, removed from the public API', (await toast('Job status updated to Closed', 'success')) && (await job()).status === 'Closed' && JSON.stringify(await publicTitles()) === '["Seed Role (R&D)"]');
    await click('button', 'Closed', { exact: true });
    await sleep(400);
    check('Jobs: status filter "Closed" shows only the closed vacancy', (await hasText(`${J} II`)) && !(await hasText('Seed Role')));
    await click('button', 'Draft', { exact: true });
    check('Jobs: filter with no matches shows an empty state', await waitText('No vacancies match'));
    await click('button', 'All', { exact: true });
    await waitText('Seed Role');
    pub = await publicPageText('#careers');
    check('Jobs: closed vacancy is not on the public careers page', !pub.includes(`${J} II`) && pub.includes('Seed Role (R&D)'));
    const closedApply = new FormData();
    closedApply.append('applicantName', 'Late Person');
    closedApply.append('email', 'late@example.in');
    closedApply.append('phone', '9876543210');
    closedApply.append('jobId', String(d._id));
    closedApply.append('resume', new Blob([RESUME_BYTES], { type: 'application/pdf' }), 'r.pdf');
    check('Jobs: nobody can apply to the closed vacancy', (await apiJson('/applications', { method: 'POST', auth: false, body: closedApply })).status === 400);
    await ensureLoggedIn();
    await tab('Job Vacancies');
    await (await near('h3', `${J} II`, 'select')).select('Draft');
    await toast('Draft', 'success');
    check('Jobs: status "Draft" stays hidden from the public', (await job()).status === 'Draft' && JSON.stringify(await publicTitles()) === '["Seed Role (R&D)"]');
    await (await near('h3', `${J} II`, 'select')).select('Published');
    await toast('Published', 'success');
    check('Jobs: status "Published" makes it public again', JSON.stringify(await publicTitles()) === JSON.stringify([`${J} II`, 'Seed Role (R&D)']));

    // deadline in the past: the admin is told that applications are closed, and applying is refused
    await clickNear('h3', `${J} II`, 'button[title="Edit Vacancy"]');
    await waitFor(() => document.querySelector('.fixed.inset-0 form'));
    await setDate('Application Deadline', '2020-01-01');
    await click('button[type="submit"]', 'Update Vacancy');
    await waitDialogClosed();
    const lateApply = new FormData();
    lateApply.append('applicantName', 'Late Person');
    lateApply.append('email', 'late@example.in');
    lateApply.append('phone', '9876543210');
    lateApply.append('jobId', String(d._id));
    lateApply.append('resume', new Blob([RESUME_BYTES], { type: 'application/pdf' }), 'r.pdf');
    check('Jobs: a published vacancy with a passed deadline is flagged for the admin, and applying to it is refused', (await waitText('Deadline passed: applications closed')) && (await apiJson('/applications', { method: 'POST', auth: false, body: lateApply })).status === 400 && (await col('applications').countDocuments({ email: 'late@example.in' })) === 0);

    // delete
    await clickNear('h3', `${J} II`, 'button[title="Delete Vacancy"]');
    check('Jobs: delete asks for confirmation', await waitText('Delete Vacancy?'));
    await click('button', 'Cancel');
    await waitDialogClosed();
    check('Jobs: Cancel keeps the vacancy', (await col('jobs').countDocuments()) === 2);
    await clickNear('h3', `${J} II`, 'button[title="Delete Vacancy"]');
    await click('button', 'Yes, Delete');
    check('Jobs: confirmed delete removes it (UI + MongoDB + public API)', (await toast('Vacancy removed', 'success')) && (await waitGone(`${J} II`)) && (await col('jobs').countDocuments()) === 1 && JSON.stringify(await publicTitles()) === '["Seed Role (R&D)"]');
    await shot('desktop-jobs');
  });

  // ====================================================================================
  await section('applications', 'Candidate applications', async () => {
    await ensureLoggedIn();
    await tab('Candidate Applications');
    await waitText('Candidate Alpha');
    const names = await page.evaluate(() => [...document.querySelectorAll('tbody tr td:first-child .font-bold')].map((e) => e.textContent));
    check('Applications: list shows all applications, newest first, with the job title', JSON.stringify(names) === JSON.stringify(['Candidate Beta', 'Candidate Alpha']) && (await rowsWith('Seed Role (R&D)')) === 2, names);
    await search('Search candidate', 'alpha@');
    check('Applications: search (by email) shows only the match', (await rowCount()) === 1 && (await rowsWith('Candidate Alpha')) === 1);
    await search('Search candidate', '');
    await waitFor(() => document.querySelectorAll('tbody tr').length === 2);

    await (await near('tbody tr td', 'Candidate Beta', 'select')).select('Shortlisted');
    check('Applications: status change -> confirmation + MongoDB', (await toast('Application status updated to "Shortlisted"', 'success')) && (await until(async () => (await col('applications').findOne({ applicantName: 'Candidate Beta' })).status === 'Shortlisted')));
    await click('button', 'Shortlisted', { exact: true });
    await waitFor(() => document.querySelectorAll('tbody tr').length === 1);
    check('Applications: status filter shows exactly the shortlisted candidate', (await rowsWith('Candidate Beta')) === 1);
    await click('button', 'Hired', { exact: true });
    check('Applications: filter with no matches shows the empty state', await waitText('No candidate applications found'));
    await click('button', 'All', { exact: true });
    await waitFor(() => document.querySelectorAll('tbody tr').length === 2);

    // detail + notes
    await clickNear('tbody tr td', 'Candidate Alpha', 'button[title="View Details"]');
    check('Applications: detail dialog shows contact data, cover letter and portfolio link', (await waitText('Candidate Dossier')) && (await hasText('alpha@example.in')) && (await hasText('+91 98765 43210')) && (await hasText('Cover letter of Candidate Alpha')) && (await (await find('a', 'View Link')).evaluate((a) => a.href)) === 'https://example.in/portfolio');
    const mailto = await (await find('a', 'Contact Candidate')).evaluate((a) => a.getAttribute('href'));
    check('Applications: "Contact Candidate" mailto keeps the full job title ("R&D" is encoded)', /^mailto:alpha@example\.in\?subject=[^ &#]+$/.test(mailto) && decodeURIComponent(mailto).endsWith('regarding Seed Role (R&D)'), mailto);
    await (await find('select')).select('Interview Scheduled');
    await toast('Interview Scheduled', 'success');
    await fill('Admin Notes', 'Interview Friday 4 pm.');
    await click('button', 'Save Notes');
    check('Applications: notes saved -> confirmation + MongoDB (status untouched)', (await toast('Notes saved', 'success')) && (await until(async () => {
      const a = await col('applications').findOne({ applicantName: 'Candidate Alpha' });
      return a.adminNotes === 'Interview Friday 4 pm.' && a.status === 'Interview Scheduled';
    })));
    await click('button[aria-label="Close candidate details"]');
    await waitDialogClosed();
    await page.reload({ waitUntil: 'networkidle0' });
    await tab('Candidate Applications');
    await clickNear('tbody tr td', 'Candidate Alpha', 'button[title="View Details"]');
    await waitText('Candidate Dossier');
    check('Applications: notes are still there after a reload', (await valueOf('Admin Notes')) === 'Interview Friday 4 pm.');

    // resume download (file served from the API's test storage; see the report for what this does not cover)
    const downloadsDir = path.join(TMP, 'downloads');
    await click('button', 'Download Resume');
    const saved = await until(() => {
      const f = fs.readdirSync(downloadsDir).filter((x) => !x.endsWith('.crdownload'));
      return f.length ? f : null;
    }, 8000);
    const call = apiCalls.filter((x) => /^\/applications\/[a-f0-9]{24}\/resume$/.test(x.url)).pop();
    check('Applications: resume download request is authenticated and answered as a PDF attachment', Boolean(call) && call.status === 200 && /^Bearer .+/.test(call.reqHeaders.authorization || '') && call.headers['content-type'] === 'application/pdf' && call.headers['content-disposition'] === 'attachment; filename="Candidate_Alpha_resume.pdf"' && call.headers['cache-control'] === 'no-store', JSON.stringify(call && call.headers));
    check('Applications: browser saves "Candidate_Alpha_resume.pdf" with exactly the uploaded bytes', Boolean(saved) && saved[0] === 'Candidate_Alpha_resume.pdf' && Buffer.compare(fs.readFileSync(path.join(downloadsDir, saved[0])), RESUME_BYTES) === 0, saved);
    const anon = await fetch(`${API}${call ? call.url : '/applications/000000000000000000000000/resume'}`);
    check('Applications: the resume cannot be downloaded without login', anon.status === 401);
    // storage failure -> clear message in the dialog
    const alpha = await col('applications').findOne({ applicantName: 'Candidate Alpha' });
    await col('applications').updateOne({ _id: alpha._id }, { $set: { resumeUrl: 'https://res.cloudinary.com/test-cloud/raw/upload/v1/tattvaa-tech/test/lost.pdf' } });
    await click('button', 'Download Resume');
    check('Applications: when the file cannot be fetched the admin sees a clear error (above the dialog)', await toast('Download failed: Could not retrieve the resume', 'error'), await toastText());
    await col('applications').updateOne({ _id: alpha._id }, { $set: { resumeUrl: alpha.resumeUrl } });
    await dismissToast();
    await click('button[aria-label="Close candidate details"]');
    await waitDialogClosed();
    // download from the table button too
    await clickNear('tbody tr td', 'Candidate Beta', 'button[title="Download Resume"]');
    check('Applications: "Resume" button in the table downloads too', Boolean(await until(() => fs.readdirSync(downloadsDir).includes('Candidate_Beta_resume.pdf'), 8000)));

    // delete
    await clickNear('tbody tr td', 'Candidate Beta', 'button[title="Delete Application"]');
    check('Applications: delete asks for confirmation', await waitText('Delete Candidate Record?'));
    await click('button', 'Cancel');
    await waitDialogClosed();
    check('Applications: Cancel keeps the record', (await col('applications').countDocuments()) === 2);
    const beta = await col('applications').findOne({ applicantName: 'Candidate Beta' });
    await clickNear('tbody tr td', 'Candidate Beta', 'button[title="Delete Application"]');
    await click('button', 'Yes, Delete');
    check('Applications: confirmed delete removes the record (UI + MongoDB) and its resume file', (await toast('Application record deleted', 'success')) && (await rowsWith('Candidate Beta')) === 0 && (await col('applications').countDocuments()) === 1 && (await apiJson(`/applications/${beta._id}/resume`)).status === 404);
    await shot('desktop-applications');
  });

  // ====================================================================================
  await section('public', 'Back to the public site and return', async () => {
    await ensureLoggedIn();
    await click('button', 'View Public Website');
    check('Public site: "View Public Website" shows the public home page', await waitFor(() => Boolean(document.querySelector('#contact')) && !document.body.innerText.includes('MANAGEMENT CONSOLE')));
    await click('button[title="Open Admin Dashboard"]');
    check('Public site: the admin button in the menu returns to the dashboard without logging in again', (await waitText('Total Client Enquiries')) && !(await loginVisible(300)));
    const pub = await publicPageText('');
    const shown = ['QA Products One', 'QA Work One', 'QA Insights One'].map((t) => pub.includes(t));
    check('Public site: home page shows the published product, project and insight created above', shown.every(Boolean), JSON.stringify(shown));
  });

  // ====================================================================================
  await section('password', 'Change password', async () => {
    await ensureLoggedIn();
    const oldToken = await lsToken();
    await click('button', 'Change Password');
    await waitText('Choose a new password');
    const pw = async (cur, nw, conf) => {
      for (const [name, v] of [['currentPassword', cur], ['newPassword', nw], ['confirmPassword', conf]]) {
        const el = await page.$(`input[name="${name}"]`);
        await clear(el);
        await el.type(v);
      }
      await click('button[type="submit"]', 'Update Password');
    };
    await pw('wrong-current-pw', NEW_PASSWORD, NEW_PASSWORD);
    check('Password: wrong current password -> clear error, still logged in', (await waitText('Current password is incorrect')) && (await lsToken()) === oldToken && (await hasText('Choose a new password')));
    await pw(ADMIN.password, NEW_PASSWORD, `${NEW_PASSWORD}x`);
    check('Password: confirmation mismatch -> clear error', await waitText('do not match'));
    await pw(ADMIN.password, 'short', 'short');
    await sleep(300);
    check('Password: too short is stopped (nothing changed)', (await apiJson('/auth/me', { token: oldToken })).status === 200 && !(await hasText('Password changed successfully')));
    await pw(ADMIN.password, ADMIN.password, ADMIN.password);
    check('Password: same as current -> clear error', await waitText('must be different'));
    await pw(ADMIN.password, NEW_PASSWORD, NEW_PASSWORD);
    check('Password: success message shown', await waitText('Password changed successfully'));
    const newToken = await lsToken();
    check('Password: this browser received a new token', Boolean(newToken) && newToken !== oldToken);
    check('Password: old session token is rejected by the API', (await apiJson('/auth/me', { token: oldToken })).status === 401 && (await apiJson('/admin/stats', { token })).status === 401);
    check('Password: new token works', (await apiJson('/auth/me', { token: newToken })).status === 200);
    token = newToken;
    await click('button[aria-label="Close change password dialog"]');
    await waitDialogClosed();
    await tab('Job Vacancies');
    check('Password: admin keeps working in the same tab (not logged out)', (await waitText('Seed Role (R&D)')) && !(await loginVisible(300)));
    await page.reload({ waitUntil: 'networkidle0' });
    check('Password: still logged in after a reload', (await waitText('Total Client Enquiries')) && !(await loginVisible(300)));
    check('Password: old password no longer logs in, new one does (API)', (await apiJson('/auth/login', { method: 'POST', auth: false, body: JSON.stringify({ email: ADMIN.email, password: ADMIN.password }) })).status === 401 && (await apiJson('/auth/login', { method: 'POST', auth: false, body: JSON.stringify({ email: ADMIN.email, password: NEW_PASSWORD }) })).status === 200);
  });

  // ====================================================================================
  await section('logout', 'Logout', async () => {
    await ensureLoggedIn(NEW_PASSWORD);
    await click('button[title="Logout"]');
    check('Logout: returns to the public site and clears the saved session', (await waitFor(() => Boolean(document.querySelector('#contact')))) && (await lsToken()) === null && (await page.evaluate(() => localStorage.getItem('tattva_admin_user'))) === null);
    await gotoAdmin();
    check('Logout: /admin asks for login again', await loginVisible());
    await loginUI(ADMIN.email, ADMIN.password);
    check('Logout: the OLD password is refused in the UI', await waitText('Invalid email or password'));
    await loginUI(ADMIN.email, NEW_PASSWORD);
    check('Logout: login with the NEW password works', await waitText('Total Client Enquiries'));
    token = await lsToken();
  });

  // ====================================================================================
  await section('session', 'Session expiry (401 mid-session)', async () => {
    await ensureLoggedIn(NEW_PASSWORD);
    await tab('Products Management');
    await waitText('QA Products One');
    // "password changed on another device": every token issued before becomes invalid
    await col('users').updateOne({ email: ADMIN.email }, { $inc: { tokenVersion: 1 } });
    await click('button', 'Add Product');
    await waitFor(() => document.querySelector('.fixed.inset-0 form'));
    await fill('Product Name', 'Should not be saved');
    await fill('Tagline', 'x');
    await click('button[type="submit"]', 'Publish Product');
    check('Session: saving with an expired session -> login dialog with an explanation (no blank screen)', (await loginVisible()) && (await waitText('Your session has expired. Please log in again.')));
    check('Session: expired session is removed from the browser and nothing was saved', (await lsToken()) === null && (await col('products').countDocuments({ name: 'Should not be saved' })) === 0);
    await loginUI(ADMIN.email, NEW_PASSWORD);
    check('Session: logging in again returns to the dashboard', await waitText('Total Client Enquiries'));
    token = await lsToken();
    // expired while only browsing (list request)
    await col('users').updateOne({ email: ADMIN.email }, { $inc: { tokenVersion: 1 } });
    await tab('Client Enquiries').catch(() => {});
    check('Session: opening a section with an expired session -> login dialog with an explanation', (await loginVisible()) && (await waitText('Your session has expired')));
    // garbage token saved in the browser
    await page.evaluate(() => localStorage.setItem('tattva_admin_token', 'garbage.token.value'));
    await gotoAdmin();
    check('Session: a broken saved token -> login dialog', await loginVisible());
    await loginUI(ADMIN.email, NEW_PASSWORD);
    await waitText('Total Client Enquiries');
    token = await lsToken();
  });

  // ====================================================================================
  await section('apidown', 'API down', async () => {
    await ensureLoggedIn(NEW_PASSWORD);
    await tab('Client Enquiries');
    await waitText('Long Message Person');
    api.p.kill('SIGKILL');
    await sleep(800);
    const friendly = 'could not reach our server';
    for (const [label, loaded] of [['Products Management', 'QA Products One'], ['Work & Projects', 'QA Work One'], ['Insights & Case Studies', 'QA Insights One'], ['Job Vacancies', 'Seed Role'], ['Candidate Applications', 'Candidate Alpha'], ['Client Enquiries', 'Long Message Person']]) {
      await tab(label);
      const ok = await waitFor(() => Boolean(document.querySelector('[data-testid="admin-load-error"]')));
      const noFalseEmpty = !(await page.evaluate(() => /No (products|projects|articles|vacancies|candidate|client)[^.]* (found|yet|match)/i.test(document.body.innerText)));
      check(`API down: "${label}" shows a clear error with Retry (not a false "nothing found")`, (await hasText(friendly)) && Boolean(await page.$('[data-testid="admin-load-error"] button')) && noFalseEmpty, `ok=${ok} noFalseEmpty=${noFalseEmpty} loaded=${loaded}`);
    }
    await tab('Overview');
    check('API down: dashboard shows a clear error with Retry', (await waitText(friendly)) && Boolean(await find('button', 'Retry')));
    check('API down: admin stays logged in (a network error is not treated as an expired session)', (await lsToken()) !== null && !(await loginVisible(300)));
    await shot('desktop-api-down');
    // an action while the API is down
    await startApi();
    await click('button', 'Retry');
    check('API back: Retry on the dashboard loads the numbers', await waitText('Total Client Enquiries'));
    await tab('Client Enquiries');
    await waitText('Long Message Person');
    api.p.kill('SIGKILL');
    await sleep(800);
    await (await near('tbody tr td', 'Long Message Person', 'select')).select('Closed');
    check('API down: a failed action shows a clear error and the screen keeps working', (await toast(friendly, 'error')) && (await rowsWith('Long Message Person')) === 1, await toastText());
    await dismissToast();
    await click('button[title="Refresh"]');
    await waitFor(() => Boolean(document.querySelector('[data-testid="admin-load-error"]')));
    await startApi();
    await click('[data-testid="admin-load-error"] button');
    check('API back: Retry in a list loads the data again', (await waitText('Long Message Person')) && !(await page.$('[data-testid="admin-load-error"]')));
    check('API down/back: the unsaved status change was not applied', (await col('contacts').findOne({ name: 'Long Message Person' })).status === 'New' && (await (await near('tbody tr td', 'Long Message Person', 'select')).evaluate((s) => s.value)) === 'New');
  });

  // ====================================================================================
  await section('mobile', 'Mobile width (390 px)', async () => {
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    await ensureLoggedIn(NEW_PASSWORD);
    // things sticking out of the screen that cannot be reached by scrolling inside a scroll area
    const overflow = () =>
      page.evaluate(() => {
        const vw = window.innerWidth;
        const bad = [];
        for (const el of document.querySelectorAll('body *')) {
          const r = el.getBoundingClientRect();
          if (!r.width || !r.height) continue;
          if (r.right <= vw + 1 && r.left >= -1) continue;
          let p = el.parentElement;
          let scrollable = false;
          while (p && p !== document.body) {
            const o = getComputedStyle(p).overflowX;
            if (o === 'auto' || o === 'scroll' || o === 'hidden') {
              scrollable = true;
              break;
            }
            p = p.parentElement;
          }
          if (!scrollable) bad.push(`${el.tagName.toLowerCase()}.${String(el.className).slice(0, 50)} [${Math.round(r.left)}..${Math.round(r.right)}]`);
          if (bad.length >= 4) break;
        }
        return { pageWidth: document.documentElement.scrollWidth, vw, bad };
      });
    const tabs = [
      ['Overview', 'Total Client Enquiries', null],
      ['Client Enquiries', 'Long Message Person', null],
      ['Products Management', 'QA Products One', 'Add Product'],
      ['Work & Projects', 'QA Work One', 'Add Completed Project'],
      ['Insights & Case Studies', 'QA Insights One', 'Add Case Study / Insight'],
      ['Job Vacancies', 'Seed Role', 'Post New Vacancy'],
      ['Candidate Applications', 'Candidate Alpha', null],
    ];
    for (const [label, expectText, addButton] of tabs) {
      await tab(label);
      const loaded = await waitText(expectText);
      const o = await overflow();
      await shot(`mobile-${label.split(' ')[0].toLowerCase()}`);
      check(`Mobile: "${label}" opens from the menu, loads, and nothing sticks out of the 390 px screen`, loaded && o.pageWidth <= o.vw + 1 && o.bad.length === 0, JSON.stringify(o));
      if (addButton) {
        await click('button', addButton);
        await waitFor(() => document.querySelector('.fixed.inset-0 form'));
        const fit = await page.evaluate(async () => {
          const d = [...document.querySelectorAll('.fixed.inset-0 > div')].pop();
          const r = d.getBoundingClientRect();
          const submit = d.querySelector('button[type="submit"]');
          submit.scrollIntoView({ block: 'center' });
          await new Promise((res) => setTimeout(res, 200));
          const s = submit.getBoundingClientRect();
          const top = document.elementFromPoint(s.left + s.width / 2, s.top + s.height / 2);
          const inputsOk = [...d.querySelectorAll('input:not([type=file]):not([type=checkbox]),textarea,select')].every((i) => {
            const b = i.getBoundingClientRect();
            return b.width >= 60 && b.right <= window.innerWidth && b.left >= 0;
          });
          return { inside: r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight, noSideScroll: d.scrollWidth <= d.clientWidth + 1, submitReachable: s.bottom <= window.innerHeight && s.top >= 0 && Boolean(top && (top === submit || submit.contains(top))), inputsOk };
        });
        await shot(`mobile-${label.split(' ')[0].toLowerCase()}-form`);
        check(`Mobile: "${addButton}" form fits the screen, fields usable, Save button reachable`, fit.inside && fit.noSideScroll && fit.submitReachable && fit.inputsOk, JSON.stringify(fit));
        await click('button', 'Cancel');
        await waitDialogClosed();
      }
    }
    // a real action on mobile: open enquiry, save a note
    await tab('Client Enquiries');
    await clickNear('tbody tr td', 'Long Message Person', 'button[title="View Details"]');
    await waitText('Client Enquiry Details');
    await fill('Internal Notes', 'Note typed on a phone');
    await click('button', 'Save Notes');
    const savedOnPhone = (await toast('Notes saved', 'success')) && (await until(async () => (await col('contacts').findOne({ name: 'Long Message Person' })).notes === 'Note typed on a phone'));
    await shot('mobile-enquiry-dialog');
    const dialogFits = await page.evaluate(() => {
      const d = [...document.querySelectorAll('.fixed.inset-0 > div')].pop();
      const r = d.getBoundingClientRect();
      return r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight && d.scrollWidth <= d.clientWidth + 1;
    });
    check('Mobile: enquiry dialog with a long message fits, and a note can be saved', savedOnPhone && dialogFits);
    await click('button[aria-label="Close enquiry details"]');
    check('Mobile: the dialog can be closed right after saving (the confirmation does not cover the close button)', await waitDialogClosed());
    // table actions reachable by scrolling the table sideways
    const actionReachable = await page.evaluate(async () => {
      const wrap = document.querySelector('.overflow-x-auto');
      wrap.scrollLeft = wrap.scrollWidth;
      await new Promise((r) => setTimeout(r, 200));
      const b = document.querySelector('tbody tr button[title="Delete Enquiry"]').getBoundingClientRect();
      return b.right <= window.innerWidth && b.left >= 0;
    });
    check('Mobile: table action buttons are reachable by swiping the table', actionReachable);
    // change password + logout from the mobile menu
    await (await find('div.md\\:hidden.sticky button:last-of-type')).click();
    await click('button', 'Change Password');
    check('Mobile: change-password dialog opens from the menu and fits', (await waitText('Choose a new password')) && (await page.evaluate(() => {
      const r = document.querySelector('[role="dialog"]').getBoundingClientRect();
      return r.left >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight;
    })));
    await click('button[aria-label="Close change password dialog"]');
    await (await find('div.md\\:hidden.sticky button:last-of-type')).click();
    await click('button', 'Logout');
    check('Mobile: logout from the menu works', (await waitFor(() => Boolean(document.querySelector('#contact')))) && (await lsToken()) === null);
    await gotoAdmin();
    const loginFits = (await loginVisible()) && (await page.evaluate(() => {
      const r = document.querySelector('form:has(input[name="password"])').parentElement.getBoundingClientRect();
      return r.left >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight;
    }));
    await shot('mobile-login');
    check('Mobile: login dialog fits the screen', loginFits);
    await page.setViewport({ width: 1366, height: 900 });
  });

  // ====================================================================================
  console.log('\n--- Whole run');
  check('No browser alert()/confirm() pop-ups were used anywhere', dialogs.length === 0, dialogs.slice(0, 3).join(' | '));
  check('No Content-Security-Policy violations in the admin panel', cspViolations.length === 0, cspViolations.slice(0, 3).join(' | '));
  check('No request tried to leave this machine (other than test image/font URLs answered locally)', blockedExternal.length === 0, [...new Set(blockedExternal)].slice(0, 4).join(' | '));
  const server5xx = apiCalls.filter((c) => c.status >= 500 && c.status !== 502);
  check('The API never answered with a 5xx error (except the deliberate storage-failure 502)', server5xx.length === 0, JSON.stringify(server5xx.slice(0, 3).map((c) => `${c.method} ${c.url} ${c.status}`)));
}

try {
  await main();
} catch (e) {
  check('Admin E2E run completed', false, e.stack || e.message);
} finally {
  if (browser) await browser.close().catch(() => {});
  if (dbConn) await dbConn.close().catch(() => {});
  procs.forEach((p) => p.kill('SIGTERM'));
  await sleep(500);
  procs.forEach((p) => {
    if (p.exitCode === null) p.kill('SIGKILL');
  });
  fs.rmSync(TMP, { recursive: true, force: true });
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) console.log(`FAILED:\n${failed.map((f) => ` - ${f.name}`).join('\n')}`);
  process.exitCode = failed.length ? 1 : 0;
  setTimeout(() => process.exit(process.exitCode), 1500);
}
