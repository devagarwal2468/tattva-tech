// Public-site browser QA: every section and interactive feature of the public pages,
// at 1440 / 768 / 390 px, against the real API + in-memory MongoDB, the production client
// build and the real client/public/_headers CSP.
//
//   cd qa && node public-e2e.mjs            (exit code 1 when any check fails)
//   KEEP=1 node public-e2e.mjs              (leave the stack running for manual checks)
//
// Ports: API 5071, web 4191, Mongo 27151 (different from run-e2e.mjs so both can run).
// The browser is kept hermetic: requests to other hosts are answered locally
// (Google Fonts -> empty stylesheet, test cover images -> 1x1 PNG, everything else aborted).
import { spawn, execFileSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API_PORT = 5071;
const WEB_PORT = 4191;
const MONGO_PORT = 27151;
const API = `http://127.0.0.1:${API_PORT}/api`;
const WEB = `http://localhost:${WEB_PORT}`;
const ADMIN = { email: 'qa-public@tattvatechsolutions.in', password: 'qa-public-password-123' };
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const OUT = path.join(ROOT, 'qa', 'out', 'public');
fs.mkdirSync(OUT, { recursive: true });

const procs = [];
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? `  (${String(detail).slice(0, 400)})` : ''}`);
};
// Runs one group of checks; an exception fails that group but the run continues.
const group = async (name, fn) => {
  try {
    await fn();
  } catch (e) {
    check(`${name}: completed without exception`, false, e.message.split('\n')[0]);
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const start = (cmd, args, env, readyText) =>
  new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env: { ...process.env, ...env }, cwd: ROOT });
    procs.push(p);
    let out = '';
    const timer = setTimeout(() => reject(new Error(`${args.join(' ')} did not start:\n${out}`)), 90000);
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

const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

async function main() {
  // ---------------------------------------------------------------- stack
  const mongo = await start('node', ['qa/mongo.mjs', String(MONGO_PORT)], {}, 'mongodb://');
  const MONGODB_URI = mongo.out.trim().split('\n').pop().replace(/\/$/, '') + '/tattva_public_e2e';
  const serverEnv = {
    MONGODB_URI,
    JWT_SECRET: 'public-e2e-secret-0123456789abcdef0123456789abcdef',
    PORT: String(API_PORT),
    NODE_ENV: 'test',
    CORS_ORIGINS: WEB,
  };
  execFileSync('node', ['server/scripts/create-admin.js', '--email', ADMIN.email, '--name', 'QA Public'], {
    cwd: ROOT,
    env: { ...process.env, ...serverEnv, ADMIN_PASSWORD: ADMIN.password },
    stdio: 'ignore',
  });
  const startApi = () => start('node', ['server/server.js'], serverEnv, 'listening on port');
  let api = await startApi();

  const login = await (await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(ADMIN) })).json();
  const authH = { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/json' };
  const post = async (url, body) => {
    const r = await fetch(`${API}${url}`, { method: 'POST', headers: authH, body: JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) throw new Error(`seed ${url} failed: ${r.status} ${j.message}`);
    return j.data;
  };

  const dist = path.join(os.tmpdir(), `tattva-public-e2e-dist-${process.pid}`);
  execFileSync('npx', ['vite', 'build', '--outDir', dist, '--emptyOutDir'], {
    cwd: path.join(ROOT, 'client'),
    env: { ...process.env, VITE_API_BASE_URL: API },
    stdio: 'ignore',
  });
  // Production API is https (allowed by CSP connect-src https:); the local test API is http, so add it here only.
  const hdr = path.join(dist, '_headers');
  fs.writeFileSync(hdr, fs.readFileSync(hdr, 'utf8').replace("connect-src 'self' https:", `connect-src 'self' https: http://127.0.0.1:${API_PORT}`).replace(/; upgrade-insecure-requests/, ''));
  await start('node', ['qa/static-server.mjs', dist, String(WEB_PORT)], {}, 'static on');

  // ---------------------------------------------------------------- browser helpers
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  const cspViolations = [];
  const externalRequests = new Set();

  const openPage = async (width, height, { mobile = false } = {}) => {
    const page = await browser.newPage();
    await page.setViewport({ width, height, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: 1 });
    page.errors = [];
    page.apiCalls = [];
    page.delayContact = 0;
    page.on('console', (m) => {
      const t = m.text();
      if (/Content Security Policy/i.test(t)) cspViolations.push(t);
      else if (m.type() === 'error') page.errors.push(t);
    });
    page.on('pageerror', (e) => page.errors.push(`pageerror: ${e}`));
    await page.evaluateOnNewDocument(() => {
      document.addEventListener('securitypolicyviolation', (e) => console.error(`Content Security Policy violation: ${e.violatedDirective} ${e.blockedURI}`));
      window.__opened = [];
      window.open = (u) => { window.__opened.push(String(u)); return null; };
    });
    await page.setRequestInterception(true);
    page.on('request', async (req) => {
      const u = req.url();
      try {
        if (u.startsWith(WEB) || u.startsWith('data:') || u.startsWith('blob:')) return await req.continue();
        if (u.startsWith(API)) {
          page.apiCalls.push(`${req.method()} ${u.slice(API.length)}`);
          if (page.delayContact && req.method() === 'POST' && u.endsWith('/contact')) await sleep(page.delayContact);
          return await req.continue();
        }
        externalRequests.add(new URL(u).host);
        if (u.includes('fonts.googleapis.com')) return await req.respond({ status: 200, contentType: 'text/css', body: '' });
        if (u.includes('res.cloudinary.com/test-cloud')) return await req.respond({ status: 200, contentType: 'image/png', body: PNG_1PX });
        return await req.abort();
      } catch { /* page closed */ }
    });
    return page;
  };

  const settle = (page) =>
    page.evaluate(
      () =>
        new Promise((resolve) => {
          let last = window.scrollY;
          let same = 0;
          const t = setInterval(() => {
            if (window.scrollY === last) same += 1;
            else { same = 0; last = window.scrollY; }
            if (same >= 5) { clearInterval(t); resolve(); }
          }, 60);
        })
    );
  const has = (page, t) => page.evaluate((s) => document.body.innerText.includes(s), t);
  const waitText = async (page, t, timeout = 8000) => {
    try {
      await page.waitForFunction((s) => document.body.innerText.includes(s), { timeout }, t);
      return true;
    } catch {
      return false;
    }
  };
  const waitGone = async (page, selector, timeout = 4000) => {
    try {
      await page.waitForFunction((s) => !document.querySelector(s), { timeout }, selector);
      return true;
    } catch {
      return false;
    }
  };
  // Real mouse click on the first visible element matching selector (+ text).
  const clickOn = async (page, selector, text = '') => {
    const handle = await page.evaluateHandle(
      (sel, s) =>
        [...document.querySelectorAll(sel)].find((e) => {
          const r = e.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden' && (!s || (e.innerText || e.getAttribute('aria-label') || '').includes(s));
        }) || null,
      selector,
      text
    );
    const el = handle.asElement();
    if (!el) throw new Error(`no visible ${selector}${text ? ` with "${text}"` : ''}`);
    // The site keeps a deep-linked section aligned for ~2 s unless the visitor starts to scroll;
    // tell it the "visitor" is scrolling before the test scrolls by script.
    await page.evaluate(() => window.dispatchEvent(new Event('wheel')));
    await el.evaluate((e) => e.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await sleep(120);
    await el.click();
    return el;
  };
  const sectionTop = (page, id) => page.evaluate((i) => Math.round(document.getElementById(i)?.getBoundingClientRect().top ?? 99999), id);
  const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  const scrollThrough = (page) =>
    page.evaluate(async () => {
      for (let y = 0; y < document.documentElement.scrollHeight; y += 500) {
        window.scrollTo(0, y);
        await new Promise((r) => setTimeout(r, 70));
      }
      window.scrollTo(0, 0);
    });
  const brokenImages = (page) =>
    page.evaluate(() => [...document.images].filter((i) => i.complete && i.naturalWidth === 0).map((i) => i.currentSrc || i.src));
  const shot = (page, name, full = false) => page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: full });
  const DIALOG = '[role="dialog"][aria-modal="true"]';
  const NAV_SECTIONS = ['services', 'products', 'work', 'about', 'insights'];
  const ALL_SECTIONS = ['home', 'services', 'products', 'work', 'about', 'insights', 'faq', 'contact'];

  // ================================================================ 1. EMPTY DATABASE
  let page = await openPage(1440, 900);
  await group('Empty DB', async () => {
    const resp = await page.goto(WEB, { waitUntil: 'networkidle0' });
    const h = resp.headers();
    check('Empty DB: home loads (200) with the real CSP header', resp.status() === 200 && (h['content-security-policy'] || '').includes("default-src 'self'"));
    await scrollThrough(page);
    check('Empty DB: all 8 sections exist', await page.evaluate((ids) => ids.every((i) => document.getElementById(i)), ALL_SECTIONS));
    check('Empty DB: Products shows the built-in catalogue (4 cards)', (await page.$$eval('#products .product-card', (e) => e.length)) === 4);
    check('Empty DB: Insights shows the built-in articles (3 cards)', (await page.$$eval('#insights .insights-card', (e) => e.length)) === 3);
    check('Empty DB: Work shows a clear empty message (no spinner left)', (await has(page, 'No case studies published yet')) && !(await has(page, 'Fetching live portfolio')));
    await page.goto(`${WEB}/#careers`, { waitUntil: 'networkidle0' });
    check('Empty DB: Careers shows "No active vacancies right now"', await waitText(page, 'No active vacancies right now'));
    check('Empty DB: no console errors', page.errors.length === 0, page.errors.join(' | '));
  });
  await page.close();

  // ================================================================ seed real data through the API
  const in30d = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
  const past = new Date(Date.now() - 5 * 864e5).toISOString().slice(0, 10);
  const jobOpen = await post('/jobs', {
    title: 'QA Frontend Engineer', department: 'Engineering', location: 'Gwalior', employmentType: 'Full-Time', salary: 'As per experience',
    description: 'Build and test the public website.\nSecond paragraph of the description that must be readable in full by a candidate.',
    requirements: 'Two years of React\nComfortable with testing', responsibilities: 'Ship features\nReview code', deadline: in30d,
  });
  await post('/jobs', { title: 'QA Expired Role', department: 'Design', location: 'Remote', description: 'Deadline is over.', deadline: past });
  const jobToClose = await post('/jobs', { title: 'QA Soon Closed Role', department: 'Marketing', location: 'Remote', description: 'Will be closed while the form is open.' });
  await post('/jobs', { title: 'QA Draft Role', location: 'Remote', description: 'Draft, must never be public.', status: 'Draft' });

  const seedForm = async (url, fields) => {
    const fd = new FormData();
    Object.entries(fields).forEach(([k, v]) => fd.append(k, v));
    const r = await fetch(`${API}${url}`, { method: 'POST', headers: { Authorization: authH.Authorization }, body: fd });
    const j = await r.json();
    if (!r.ok) throw new Error(`seed ${url} failed: ${r.status} ${j.message}`);
    return j.data;
  };
  await seedForm('/projects', { title: 'QA Web Project', clientName: 'QA Client One', category: 'Web Apps', description: 'First line of the web project.\nSecond line.', technologies: 'React, Node.js', projectUrl: 'https://example.com/qa-web', previewType: 'crm_dark', impactMetric: 'QA metric' });
  await seedForm('/projects', { title: 'QA Mobile Project', clientName: 'QA Client Two', category: 'Mobile Apps', description: 'A mobile project.', technologies: 'Flutter', previewType: 'mobile_shop' });
  const coverPng = new File([PNG_1PX], 'cover.png', { type: 'image/png' });
  await seedForm('/projects', { title: 'QA Cover Project', clientName: 'QA Client Three', category: 'AI Solutions', description: 'Project with an uploaded cover image.', coverImage: coverPng });
  await seedForm('/projects', { title: 'QA Hidden Project', clientName: 'Hidden', category: 'Web Apps', description: 'Unpublished.', isPublished: 'false' });
  await seedForm('/products', { name: 'QA Product Alpha', tagline: 'Alpha tagline for QA.', category: 'QA Tools', description: 'Alpha long description shown in the product details.', features: 'Feature one, Feature two', productUrl: 'https://example.com/alpha', previewType: 'crm', badge: 'QA' });
  await seedForm('/products', { name: 'QA Product Beta', tagline: 'Beta tagline for QA.', category: 'QA Analytics', previewType: 'analytics', badge: 'QA' });
  await seedForm('/insights', { title: 'QA Insight Article', tag: 'QA Tag', author: 'QA Author', readTime: '2 min read', date: 'Dec 22, 2026', summary: 'Summary of the QA article.', content: 'Opening paragraph of the QA article.\n\n### 1. First Heading\nBody under the first heading.\n\n### 2. Second Heading\nBody under the second heading.', previewVisual: 'code' });
  await seedForm('/insights', { title: 'QA Undated Insight', tag: 'QA Tag', summary: 'No date was entered for this one.', content: 'Plain content.', previewVisual: 'laptop' });

  // ================================================================ 2. DESKTOP 1440
  page = await openPage(1440, 900);
  await group('Desktop load', async () => {
    await page.goto(WEB, { waitUntil: 'networkidle0' });
    await scrollThrough(page);
    await sleep(400);
    check('Desktop: no horizontal overflow at 1440', (await overflow(page)) <= 0, `${await overflow(page)}px`);
    const broken = await brokenImages(page);
    check('Desktop: no broken images', broken.length === 0, broken.join(', '));
    const noAlt = await page.$$eval('img:not([alt])', (e) => e.map((i) => i.src));
    check('Desktop: every image has an alt attribute', noAlt.length === 0, noAlt.join(', '));
    const unnamed = await page.evaluate(() =>
      [...document.querySelectorAll('button, a[href], [role="button"]')]
        .filter((e) => !(e.innerText || '').trim() && !e.getAttribute('aria-label') && !e.getAttribute('aria-labelledby') && !e.getAttribute('title'))
        .map((e) => e.outerHTML.slice(0, 90))
    );
    check('Desktop: every button/link has an accessible name', unnamed.length === 0, unnamed.join(' || '));
    const badLinks = await page.$$eval('a', (as) => as.map((a) => a.getAttribute('href')).filter((h) => !h || h === '#' || /^javascript:/i.test(h)));
    check('Desktop: no links to "#" / empty / javascript:', badLinks.length === 0, badLinks.join(', '));
    const fakePointers = await page.evaluate(() =>
      [...document.querySelectorAll('footer span, footer p')].filter((e) => getComputedStyle(e).cursor === 'pointer' && !e.closest('a, button, [role="button"]')).map((e) => e.innerText.trim())
    );
    check('Footer: no text that only looks clickable (pointer cursor without a link)', fakePointers.length === 0, fakePointers.join(', '));
    await shot(page, 'desktop-home-full', true);
  });

  await group('Navbar desktop', async () => {
    for (const id of NAV_SECTIONS) {
      await clickOn(page, 'header nav button', id === 'work' ? 'Work' : id[0].toUpperCase() + id.slice(1));
      await settle(page);
      const top = await sectionTop(page, id);
      const active = await page.evaluate(() => [...document.querySelectorAll('header nav button')].filter((b) => b.getAttribute('aria-current')).map((b) => b.innerText.trim()));
      check(`Navbar: "${id}" scrolls to its section and is marked active`, Math.abs(top) <= 100 && active.length === 1 && active[0].toLowerCase() === id, `top=${top}px active=${active}`);
      check(`Navbar: URL hash is #${id}`, (await page.evaluate(() => location.hash)) === `#${id}`);
    }
    await clickOn(page, 'header button', "Let's Talk");
    await settle(page);
    check('Navbar: "Let\'s Talk" scrolls to the contact form', Math.abs(await sectionTop(page, 'contact')) <= 100, `top=${await sectionTop(page, 'contact')}`);
    await clickOn(page, 'header button[aria-label$="go to home"]');
    await settle(page);
    check('Navbar: logo goes back to the top (home)', (await page.evaluate(() => window.scrollY)) < 5);

    // Careers view and back, browser history
    await clickOn(page, 'header nav button', 'Services');
    await settle(page);
    await clickOn(page, 'header nav button', 'Careers');
    check('Navbar: Careers opens the careers view', (await waitText(page, 'Build the Future With Us')) && (await page.evaluate(() => location.hash)) === '#careers' && !(await page.$('#services')));
    await page.goBack();
    await sleep(500);
    await settle(page);
    check('Browser Back from Careers returns to the main page section', Boolean(await page.$('#services')) && (await page.evaluate(() => location.hash)) === '#services' && Math.abs(await sectionTop(page, 'services')) <= 100, `hash=${await page.evaluate(() => location.hash)} top=${await sectionTop(page, 'services')}`);
    await page.goForward();
    await sleep(500);
    check('Browser Forward returns to Careers', (await has(page, 'Build the Future With Us')) && !(await page.$('#services')));
    await clickOn(page, 'header nav button', 'About');
    await sleep(1200);
    await settle(page);
    check('Navbar: from Careers, "About" goes to the About section', Math.abs(await sectionTop(page, 'about')) <= 100, `top=${await sectionTop(page, 'about')}`);
    // typing a hash by hand
    await page.evaluate(() => { location.hash = '#careers'; });
    check('Changing the hash to #careers by hand opens Careers', await waitText(page, 'Build the Future With Us', 3000));
    await page.evaluate(() => { location.hash = '#faq'; });
    await sleep(1200);
    await settle(page);
    check('Changing the hash to #faq by hand shows the FAQ section', Math.abs(await sectionTop(page, 'faq')) <= 100, `top=${await sectionTop(page, 'faq')}`);
  });

  await group('Hash on first load', async () => {
    for (const id of ['products', 'contact']) {
      await page.goto('about:blank');
      await page.goto(`${WEB}/#${id}`, { waitUntil: 'networkidle0' });
      await sleep(900);
      await settle(page);
      check(`First load of /#${id} lands on that section (after data loads)`, Math.abs(await sectionTop(page, id)) <= 100, `top=${await sectionTop(page, id)}`);
    }
    await page.goto('about:blank');
    await page.goto(`${WEB}/#careers`, { waitUntil: 'networkidle0' });
    check('First load of /#careers opens Careers with the job list', (await waitText(page, 'QA Frontend Engineer')) && !(await page.$('#home')));
    await page.goto('about:blank');
    await page.goto(`${WEB}/some/unknown/path`, { waitUntil: 'networkidle0' });
    check('Unknown path falls back to the site (SPA) without errors', Boolean(await page.$('#home')));
  });

  await group('Home', async () => {
    await page.goto(WEB, { waitUntil: 'networkidle0' });
    await clickOn(page, '#home button', 'Start a Project');
    await settle(page);
    check('Home: "Start a Project" goes to Contact', Math.abs(await sectionTop(page, 'contact')) <= 100);
    await clickOn(page, '#home button', 'Explore Products');
    await settle(page);
    check('Home: "Explore Products" goes to Products', Math.abs(await sectionTop(page, 'products')) <= 100);
    for (const [label, id] of [['Explore Services', 'services'], ['View SaaS Products', 'products'], ['About Tattva Tech', 'about']]) {
      await clickOn(page, '#home [role="link"], #home a, #home button', label);
      await settle(page);
      check(`Home: teaser "${label}" goes to ${id}`, Math.abs(await sectionTop(page, id)) <= 100, `top=${await sectionTop(page, id)}`);
    }
    const teaserFocusable = await page.$$eval('#home [role="link"], #home a, #home button', (els) => els.filter((e) => /Explore Services|View SaaS Products|About Tattva Tech/.test(e.innerText)).every((e) => e.tabIndex >= 0) );
    check('Home: teaser cards are reachable by keyboard', teaserFocusable);
    await clickOn(page, '#home button', 'Discuss Your Project');
    await settle(page);
    check('Home: "Discuss Your Project" goes to Contact', Math.abs(await sectionTop(page, 'contact')) <= 100);
  });

  const modalChecks = async (label, open) => {
    await open();
    await page.waitForSelector(DIALOG, { timeout: 4000 });
    check(`${label}: modal opens`, true);
    check(`${label}: page behind the modal does not scroll`, (await page.evaluate(() => getComputedStyle(document.body).overflow)) === 'hidden');
    await page.keyboard.press('Escape');
    check(`${label}: Esc closes the modal`, await waitGone(page, DIALOG));
    await open();
    await page.waitForSelector(DIALOG, { timeout: 4000 });
    await page.click(`${DIALOG} button[aria-label="Close"]`);
    check(`${label}: close button closes the modal`, await waitGone(page, DIALOG));
    await open();
    await page.waitForSelector(DIALOG, { timeout: 4000 });
    await page.mouse.click(8, 450);
    check(`${label}: clicking the backdrop closes the modal`, await waitGone(page, DIALOG));
    check(`${label}: page scrolls again after closing`, (await page.evaluate(() => getComputedStyle(document.body).overflow)) !== 'hidden');
  };

  await group('Services', async () => {
    await page.goto(`${WEB}/#services`, { waitUntil: 'networkidle0' });
    const cards = await page.$$eval('#services .service-card', (e) => e.length);
    check('Services: service cards render', cards >= 6, `${cards} cards`);
    await modalChecks('Services', () => clickOn(page, '#services .service-card'));
    await page.focus('#services .service-card');
    await page.keyboard.press('Enter');
    await page.waitForSelector(DIALOG);
    check('Services: Enter on a focused card opens the details', true);
    await shot(page, 'desktop-services-modal');
    await clickOn(page, `${DIALOG} button`, 'Request a Quote');
    await waitGone(page, DIALOG);
    await settle(page);
    check('Services: "Request a Quote" closes the modal and goes to Contact', Math.abs(await sectionTop(page, 'contact')) <= 100);
    await clickOn(page, '#services button', 'Discuss Your Project');
    await settle(page);
    check('Services: "Discuss Your Project" goes to Contact', Math.abs(await sectionTop(page, 'contact')) <= 100);
  });

  await group('Products', async () => {
    await page.goto(`${WEB}/#products`, { waitUntil: 'networkidle0' });
    await waitText(page, 'QA Product Alpha');
    check('Products: API products are shown instead of the built-in list', (await page.$$eval('#products .product-card', (e) => e.length)) === 2 && (await has(page, 'QA Product Beta')));
    const tabs = await page.$$eval('#products [role="tablist"] button, #products .product-filter button', (e) => e.map((b) => b.innerText.trim()));
    check('Products: category filters come from the data', ['All Products', 'QA Tools', 'QA Analytics'].every((t) => tabs.includes(t)), tabs.join(','));
    await clickOn(page, '#products button', 'QA Analytics');
    await sleep(200);
    const afterFilter = await page.$$eval('#products .product-card h3', (e) => e.map((h) => h.innerText));
    check('Products: category filter narrows the list', afterFilter.length === 1 && afterFilter[0] === 'QA Product Beta', afterFilter.join(','));
    await clickOn(page, '#products button', 'All Products');
    await sleep(200);
    check('Products: "All Products" shows everything again', (await page.$$eval('#products .product-card', (e) => e.length)) === 2);
    await clickOn(page, '#products .product-card', 'QA Product Alpha');
    await page.waitForSelector(DIALOG, { timeout: 4000 });
    const dlg = await page.$eval(DIALOG, (e) => e.innerText);
    check('Products: card opens details of THAT product (description, features)', dlg.includes('QA Product Alpha') && dlg.includes('Alpha long description') && dlg.includes('Feature two'), dlg.slice(0, 200));
    const visit = await page.$eval(`${DIALOG} a[href^="http"]`, (a) => [a.href, a.target, a.rel]).catch(() => null);
    check('Products: product link opens the saved URL in a new tab (noopener)', visit && visit[0] === 'https://example.com/alpha' && visit[1] === '_blank' && /noopener|noreferrer/.test(visit[2]), JSON.stringify(visit));
    await shot(page, 'desktop-product-modal');
    await page.keyboard.press('Escape');
    await waitGone(page, DIALOG);
    await modalChecks('Products', () => clickOn(page, '#products .product-card', 'QA Product Beta'));
    await page.focus('#products .product-card');
    await page.keyboard.press('Enter');
    check('Products: card works from the keyboard (Enter)', Boolean(await page.waitForSelector(DIALOG, { timeout: 3000 }).catch(() => null)));
    await page.keyboard.press('Escape');
    await waitGone(page, DIALOG);
    // MailPilot showcase: the laptop picture is an illustration, so it must not contain fake controls
    let dialogs = 0;
    page.on('dialog', async (d) => { dialogs += 1; await d.dismiss(); });
    const mock = await page.evaluate(() => {
      const img = document.querySelector('#featured-mailpilot [role="img"]');
      return { labelled: Boolean(img?.getAttribute('aria-label')), controls: img ? img.querySelectorAll('button, a, input').length : -1 };
    });
    check('Products: the MailPilot screen is a labelled illustration without dead buttons', mock.labelled && mock.controls === 0, JSON.stringify(mock));
    const showcaseButtons = await page.$$eval('#featured-mailpilot button', (e) => e.map((b) => b.innerText.trim()));
    check('Products: showcase has only real buttons (Start Free Trial, Book a Demo)', showcaseButtons.join() === 'Start Free Trial,Book a Demo', showcaseButtons.join());
    await clickOn(page, '#featured-mailpilot button', 'Start Free Trial');
    await settle(page);
    check('Products: "Start Free Trial" goes to Contact (there is no self-service trial; see report)', Math.abs(await sectionTop(page, 'contact')) <= 100);
    check('Products: no alert() popups', dialogs === 0, `${dialogs} alert(s)`);
    await page.evaluate(() => window.scrollTo(0, 0));
    await clickOn(page, '#products button', 'QA Analytics');
    await clickOn(page, '#products button', 'View All Products');
    await settle(page);
    const grid = await page.evaluate(() => ({ top: document.getElementById('products-grid')?.getBoundingClientRect().top, n: document.querySelectorAll('#products .product-card').length }));
    check('Products: "View All Products" clears the filter and shows the product list', grid.n === 2 && grid.top > 0 && grid.top < 400, JSON.stringify(grid));
    await clickOn(page, '#featured-mailpilot button', 'Book a Demo');
    await settle(page);
    check('Products: "Book a Demo" goes to Contact', Math.abs(await sectionTop(page, 'contact')) <= 100);
    await page.goto(`${WEB}/#products`, { waitUntil: 'networkidle0' });
    const bars = await page.evaluate(() => {
      const tallest = (root) => Math.max(0, ...[...root.querySelectorAll('[style*="height"]')].map((b) => b.getBoundingClientRect().height));
      return { showcase: tallest(document.querySelector('#featured-mailpilot')), card: tallest(document.querySelector('#products-grid')) };
    });
    check('Products: bar charts in the product previews are drawn (bars have height)', bars.showcase > 20 && bars.card > 20, JSON.stringify(bars));
    await page.$eval('#featured-mailpilot', (e) => e.scrollIntoView());
    await shot(page, 'desktop-products');
  });

  await group('Work', async () => {
    await page.goto(`${WEB}/#work`, { waitUntil: 'networkidle0' });
    await waitText(page, 'QA Web Project');
    const titles = () => page.$$eval('#work .work-card h3', (e) => e.map((h) => h.innerText));
    const all = await titles();
    check('Work: published projects are listed, unpublished hidden', all.length === 3 && !all.includes('QA Hidden Project'), all.join(','));
    check('Work: uploaded cover image is shown', (await page.$$eval('#work .work-card img', (e) => e.filter((i) => i.naturalWidth > 0).length)) === 1);
    await clickOn(page, '#work button', 'Mobile Apps');
    await page.waitForFunction(() => document.querySelectorAll('#work .work-card').length === 1, { timeout: 5000 });
    check('Work: filter "Mobile Apps" shows only mobile projects', (await titles()).join() === 'QA Mobile Project');
    await clickOn(page, '#work button', 'SaaS Products');
    check('Work: empty category shows a clear message', await waitText(page, 'No published projects in this category'));
    // fast switching must end on the last filter chosen (no stale response)
    await page.evaluate(() => {
      const b = (t) => [...document.querySelectorAll('#work button')].find((x) => x.innerText.trim() === t);
      b('Web Apps').click(); b('AI Solutions').click(); b('All').click(); b('Web Apps').click();
    });
    await sleep(1200);
    check('Work: quick filter switching ends on the chosen filter', (await titles()).join() === 'QA Web Project', (await titles()).join(','));
    await clickOn(page, '#work button', 'All');
    await page.waitForFunction(() => document.querySelectorAll('#work .work-card').length === 3, { timeout: 5000 });
    await modalChecks('Work', () => clickOn(page, '#work .work-card', 'QA Web Project'));
    await clickOn(page, '#work .work-card', 'QA Web Project');
    await page.waitForSelector(DIALOG);
    const dlg = await page.$eval(DIALOG, (e) => e.innerText);
    const link = await page.$eval(`${DIALOG} a`, (a) => [a.href, a.target, a.rel]);
    check('Work: case study shows the full description, client, metric and live link', dlg.includes('Second line.') && dlg.includes('QA Client One') && dlg.includes('QA metric') && link[0] === 'https://example.com/qa-web' && link[1] === '_blank' && /noopener|noreferrer/.test(link[2]), dlg.slice(0, 150));
    await shot(page, 'desktop-work-modal');
    await clickOn(page, `${DIALOG} button`, 'Build Similar Product');
    await waitGone(page, DIALOG);
    await settle(page);
    check('Work: "Build Similar Product" goes to Contact', Math.abs(await sectionTop(page, 'contact')) <= 100);
    await page.focus('#work .work-card');
    await page.keyboard.press('Enter');
    check('Work: card works from the keyboard (Enter)', Boolean(await page.waitForSelector(DIALOG, { timeout: 3000 }).catch(() => null)));
    await page.keyboard.press('Escape');
    await waitGone(page, DIALOG);
  });

  await group('About + FAQ', async () => {
    await page.goto(`${WEB}/#about`, { waitUntil: 'networkidle0' });
    check('About: section renders its heading', (await page.$$eval('#about h1, #about h2', (e) => e.length)) > 3);
    const aboutButtons = await page.$$eval('#about button, #about a', (e) => e.map((b) => b.innerText.trim()));
    for (const label of aboutButtons.filter(Boolean)) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await clickOn(page, '#about button, #about a', label);
      await settle(page);
      check(`About: button "${label}" does something (page moved to a section)`, (await page.evaluate(() => window.scrollY)) > 100);
    }
    await page.goto(`${WEB}/#faq`, { waitUntil: 'networkidle0' });
    const state = () => page.$$eval('#faq button[aria-expanded]', (e) => e.map((b) => b.getAttribute('aria-expanded')).join(''));
    const initial = await state();
    check('FAQ: first question is open at start', initial.startsWith('true') && initial.split('true').length === 2, initial);
    await clickOn(page, '#faq-question-3');
    const visible3 = await page.$eval('#faq-answer-3', (e) => e.offsetHeight > 0);
    const visible1 = await page.$eval('#faq-answer-1', (e) => e.offsetHeight > 0);
    check('FAQ: clicking question 3 opens it and closes question 1', visible3 && !visible1);
    await clickOn(page, '#faq-question-3');
    check('FAQ: clicking again closes it', !(await page.$eval('#faq-answer-3', (e) => e.offsetHeight > 0)));
    await page.focus('#faq-question-5');
    await page.keyboard.press('Enter');
    check('FAQ: works from the keyboard', await page.$eval('#faq-answer-5', (e) => e.offsetHeight > 0));
    await clickOn(page, '#faq button', 'Contact Us');
    await settle(page);
    check('FAQ: "Contact Us" goes to Contact', Math.abs(await sectionTop(page, 'contact')) <= 100);
  });

  await group('Insights', async () => {
    await page.goto(`${WEB}/#insights`, { waitUntil: 'networkidle0' });
    await waitText(page, 'QA Insight Article');
    check('Insights: API articles are shown instead of the built-in ones', (await page.$$eval('#insights .insights-card', (e) => e.length)) === 2);
    const cardText = await page.$$eval('#insights .insights-card', (e) => e.map((c) => c.innerText).join(' || '));
    check('Insights: article without a typed date shows its publish date (not blank)', /QA Undated Insight[\s\S]*\b20\d\d\b/.test(cardText.split('||').find((c) => c.includes('QA Undated')) || ''), cardText.slice(0, 300));
    await page.evaluate(() => window.scrollTo(0, 0));
    await clickOn(page, '#insights button', 'View All Articles');
    await settle(page);
    const firstCardTop = await page.$eval('#insights .insights-card', (e) => e.getBoundingClientRect().top);
    check('Insights: "View All Articles" scrolls to the articles (not to the top of the site)', firstCardTop > 0 && firstCardTop < 500, `first card top=${Math.round(firstCardTop)}`);
    await modalChecks('Insights', () => clickOn(page, '#insights .insights-card', 'QA Insight Article'));
    await clickOn(page, '#insights .insights-card', 'QA Insight Article');
    await page.waitForSelector(DIALOG);
    const reader = await page.$eval(DIALOG, (e) => ({ text: e.innerText, headings: [...e.querySelectorAll('h3, h4')].map((h) => h.innerText) }));
    check('Insights: reader shows author, date and full content', reader.text.includes('QA Author') && reader.text.includes('Dec 22, 2026') && reader.text.includes('Body under the second heading.'));
    check('Insights: "### heading" lines render as headings, not raw "###"', !reader.text.includes('###') && reader.headings.some((h) => h.includes('First Heading')), reader.headings.join(','));
    await shot(page, 'desktop-insight-reader');
    await clickOn(page, `${DIALOG} button`, 'Start a Conversation');
    await waitGone(page, DIALOG);
    await settle(page);
    check('Insights: "Start a Conversation" goes to Contact', Math.abs(await sectionTop(page, 'contact')) <= 100);
    await page.focus('#insights .insights-card');
    await page.keyboard.press('Enter');
    check('Insights: card works from the keyboard (Enter)', Boolean(await page.waitForSelector(DIALOG, { timeout: 3000 }).catch(() => null)));
    await page.keyboard.press('Escape');
    await waitGone(page, DIALOG);
  });

  const contactCount = async () => (await (await fetch(`${API}/contact`, { headers: authH })).json()).data.length;
  await group('Contact form', async () => {
    await page.goto(`${WEB}/#contact`, { waitUntil: 'networkidle0' });
    const F = '#contact form';
    const labelled = await page.$$eval(`${F} input:not([type="hidden"]), ${F} textarea`, (els) => els.filter((e) => e.offsetParent !== null).every((e) => e.labels?.length > 0 || e.getAttribute('aria-label')));
    check('Contact: every field has a label for screen readers', labelled);
    const before = await contactCount();
    await page.click(`${F} button[type="submit"]`);
    check('Contact: empty form shows a validation message', await waitText(page, 'Please fill in all required fields', 3000));
    await page.type(`${F} input[name="name"]`, 'QA Visitor');
    await page.type(`${F} input[name="email"]`, 'not-an-email');
    await page.type(`${F} textarea[name="message"]`, 'Hello');
    await page.click(`${F} button[type="submit"]`);
    check('Contact: invalid email shows a validation message', await waitText(page, 'valid email address', 3000));
    await page.$eval(`${F} input[name="name"]`, (e) => e.focus());
    await page.click(`${F} input[name="name"]`, { clickCount: 3 });
    await page.keyboard.type('   ');
    await page.click(`${F} button[type="submit"]`);
    check('Contact: spaces-only name is rejected', await waitText(page, 'Please fill in all required fields', 3000));
    check('Contact: nothing was sent to the API while invalid', (await contactCount()) === before && !page.apiCalls.some((c) => c.startsWith('POST /contact')));
    const lens = await page.evaluate((f) => ['name', 'email', 'company', 'message'].map((n) => document.querySelector(`${f} [name="${n}"]`).maxLength), F);
    check('Contact: field length limits match the API (100 / 254 / 120 / 2000)', lens.join() === '100,254,120,2000', lens.join());
    await page.$eval(`${F} textarea[name="message"]`, (e) => { e.focus(); });
    await page.click(`${F} textarea[name="message"]`, { clickCount: 3 });
    await page.evaluate(() => navigator.clipboard?.writeText?.('').catch(() => {}));
    // typing 2,100 chars is slow; insert text like a paste instead
    await page.keyboard.press('Backspace');
    await page.evaluate((f) => document.querySelector(`${f} textarea[name="message"]`).focus(), F);
    await browser.defaultBrowserContext().overridePermissions(WEB, []);
    const client = await page.createCDPSession();
    await client.send('Input.insertText', { text: 'x'.repeat(2100) });
    const msgLen = await page.$eval(`${F} textarea[name="message"]`, (e) => e.value.length);
    check('Contact: message cannot go beyond 2000 characters', msgLen === 2000, `${msgLen}`);
    check('Contact: character counter is shown', await has(page, '2000 / 2000'));
    // valid submit, delayed response, double click
    await page.click(`${F} input[name="name"]`, { clickCount: 3 });
    await page.keyboard.type('QA Visitor Public');
    await page.click(`${F} input[name="email"]`, { clickCount: 3 });
    await page.keyboard.type('qa.public@example.solutions');
    await page.type(`${F} input[name="company"]`, 'QA Co');
    page.delayContact = 900;
    page.apiCalls.length = 0;
    await page.evaluate((f) => { const b = document.querySelector(`${f} button[type="submit"]`); b.click(); b.click(); document.querySelector(f).requestSubmit(); }, F);
    await sleep(250);
    const busy = await page.$eval(`${F} button[type="submit"]`, (b) => [b.disabled, b.innerText.trim()]);
    check('Contact: button is disabled and says "Sending" while the request runs', busy[0] && /Sending/.test(busy[1]), busy.join(' / '));
    const ok = await waitText(page, 'Thank you! Your message has been received');
    page.delayContact = 0;
    const posts = page.apiCalls.filter((c) => c.startsWith('POST /contact')).length;
    check('Contact: success message is shown', ok);
    check('Contact: triple submit sends exactly one enquiry', posts === 1 && (await contactCount()) === before + 1, `${posts} POST(s), ${(await contactCount()) - before} stored`);
    const saved = (await (await fetch(`${API}/contact?search=QA%20Visitor%20Public`, { headers: authH })).json()).data[0];
    check('Contact: enquiry stored with all fields (2000-char message intact)', saved && saved.email === 'qa.public@example.solutions' && saved.company === 'QA Co' && saved.message.length === 2000);
    check('Contact: form is cleared after success', (await page.$eval(`${F} input[name="name"]`, (e) => e.value)) === '');
    const role = await page.evaluate(() => Boolean(document.querySelector('#contact [role="status"], #contact [role="alert"]')));
    check('Contact: result message is announced (role=status/alert)', role);
    await shot(page, 'desktop-contact-success');
    const links = await page.$$eval('#contact a', (as) => as.map((a) => a.getAttribute('href')));
    check('Contact: email / phone / social links are real links', links.some((h) => h.startsWith('mailto:')) && links.some((h) => h.startsWith('tel:+91')) && links.filter((h) => h.startsWith('https://')).length >= 2, links.join(', '));
    check('Contact: location photos load', (await page.$$eval('#contact .location-card img', (e) => e.filter((i) => i.complete && i.naturalWidth > 0).length)) === 3);
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tattva-public-e2e-'));
  const files = {
    pdf: path.join(tmp, 'qa-resume.pdf'),
    txt: path.join(tmp, 'notes.txt'),
    big: path.join(tmp, 'huge-resume.pdf'),
  };
  fs.writeFileSync(files.pdf, '%PDF-1.4\n% QA public test resume\n');
  fs.writeFileSync(files.txt, 'not a resume');
  fs.writeFileSync(files.big, Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(4 * 1024 * 1024 + 10, 32)]));
  const appCount = async () => (await (await fetch(`${API}/applications/admin/all`, { headers: authH })).json()).data.length;
  const fillApply = async (p, { name = 'QA Candidate', email = 'qa.candidate@example.in', phone = '+91 98765 43210', url = '' } = {}) => {
    const set = async (sel, v) => {
      await p.click(`${DIALOG} ${sel}`, { clickCount: 3 });
      await p.keyboard.press('Backspace');
      if (v) await p.type(`${DIALOG} ${sel}`, v);
    };
    await set('input[name="applicantName"]', name);
    await set('input[name="email"]', email);
    await set('input[name="phone"]', phone);
    await set('input[name="portfolioUrl"]', url);
  };
  const submitApply = (p) => clickOn(p, `${DIALOG} button[type="submit"]`);
  const dialogHas = async (p, t, timeout = 4000) => {
    try {
      await p.waitForFunction((d, s) => document.querySelector(d)?.innerText.includes(s), { timeout }, DIALOG, t);
      return true;
    } catch {
      return false;
    }
  };

  await group('Careers', async () => {
    await page.goto(`${WEB}/#careers`, { waitUntil: 'networkidle0' });
    await waitText(page, 'QA Frontend Engineer');
    const text = await page.evaluate(() => document.querySelector('main').innerText);
    check('Careers: published jobs listed, draft hidden, count correct', text.includes('QA Soon Closed Role') && !text.includes('QA Draft Role') && text.includes('Current Openings (2)'), text.match(/Current Openings \(\d+\)/)?.[0]);
    await clickOn(page, 'main button', 'View Open Positions');
    await settle(page);
    check('Careers: "View Open Positions" scrolls to the list', (await page.$eval('#open-positions', (e) => e.getBoundingClientRect().top)) < 200);
    // details
    const inJob = async (p, title, buttonText) => {
      const h = await p.evaluateHandle(
        (t, b) => [...document.querySelectorAll('#open-positions .job-card')].find((c) => c.querySelector('h3')?.innerText === t)?.querySelector(`button${b === 'Apply Now' ? '[aria-label^="Apply now"]' : '[aria-expanded]'}`) || null,
        title,
        buttonText
      );
      const el = h.asElement();
      if (!el) throw new Error(`no "${buttonText}" button in job "${title}"`);
      await p.evaluate(() => window.dispatchEvent(new Event('wheel')));
      await el.evaluate((e) => e.scrollIntoView({ block: 'center', behavior: 'instant' }));
      await sleep(120);
      await el.click();
    };
    await inJob(page, 'QA Frontend Engineer', 'View details');
    const detail = await page.evaluate(() => document.querySelector('main').innerText);
    check('Careers: job details show full description, responsibilities, requirements and last date', detail.includes('Second paragraph of the description') && detail.includes('Ship features') && detail.includes('Comfortable with testing') && /Apply by/.test(detail), detail.slice(0, 200));
    await shot(page, 'desktop-careers', true);
    const expired = await page.evaluate(() => {
      const card = [...document.querySelectorAll('#open-positions article, #open-positions .job-card')].find((c) => c.innerText.includes('QA Expired Role'));
      return card ? { text: card.innerText, apply: [...card.querySelectorAll('button')].some((b) => /Apply Now/.test(b.innerText)) } : null;
    });
    // The API may either still list an expired vacancy (then the page must mark it closed) or hide it.
    console.log(`INFO  expired vacancy is ${expired ? 'listed by the API and shown as closed' : 'not listed by the API'}`);
    check('Careers: job past its deadline cannot be applied to (hidden, or shown as "Applications closed" without Apply)', !expired || (/Applications closed/i.test(expired.text) && !expired.apply), JSON.stringify(expired));

    const openApply = () => inJob(page, 'QA Frontend Engineer', 'Apply Now');
    await modalChecks('Careers apply', openApply);
    await openApply();
    await page.waitForSelector(DIALOG);
    const labelled = await page.$$eval(`${DIALOG} input, ${DIALOG} textarea`, (els) => els.every((e) => e.labels?.length > 0 || e.getAttribute('aria-label')));
    check('Careers: every form field has a label', labelled);
    const before = await appCount();
    page.apiCalls.length = 0;
    await submitApply(page);
    check('Careers: empty form shows a validation message', await dialogHas(page, 'Please enter your full name'));
    await fillApply(page, { email: 'wrong@' });
    await submitApply(page);
    check('Careers: invalid email is rejected with a message', await dialogHas(page, 'valid email address'));
    await fillApply(page, { phone: '12ab' });
    await submitApply(page);
    check('Careers: invalid phone is rejected with a message', await dialogHas(page, 'valid phone number'));
    await fillApply(page, { url: 'linkedin.com/in/me' });
    await submitApply(page);
    check('Careers: link without http(s) is rejected with a message', await dialogHas(page, 'must start with http'));
    await fillApply(page);
    await submitApply(page);
    check('Careers: missing resume is rejected with a visible message', await dialogHas(page, 'Please upload your resume'));
    const fileInput = await page.$(`${DIALOG} input[type="file"]`);
    await fileInput.uploadFile(files.txt);
    check('Careers: wrong file type (.txt) is rejected with a message', await dialogHas(page, 'Only PDF, DOC or DOCX'));
    await fileInput.uploadFile(files.big);
    check('Careers: resume over 4 MB is rejected with a message', await dialogHas(page, 'under 4 MB'));
    await submitApply(page);
    await sleep(300);
    check('Careers: nothing was sent to the API while the form was invalid', !page.apiCalls.some((c) => c.startsWith('POST /applications')) && (await appCount()) === before);
    await fileInput.uploadFile(files.pdf);
    check('Careers: chosen file name is shown', await dialogHas(page, 'qa-resume.pdf'));
    await fillApply(page, { url: 'https://github.com/qa' });
    await page.type(`${DIALOG} textarea`, 'Cover note from the public QA run.');
    await page.evaluate((d) => { const b = document.querySelector(`${d} button[type="submit"]`); b.click(); b.click(); }, DIALOG);
    const done = await dialogHas(page, 'Application Submitted!', 10000);
    check('Careers: valid application shows the success state', done);
    await shot(page, 'desktop-careers-success');
    const apps = (await (await fetch(`${API}/applications/admin/all`, { headers: authH })).json()).data;
    check('Careers: exactly one application stored (double click), right job, resume attached', apps.length === before + 1 && apps[0].jobTitle === 'QA Frontend Engineer' && /qa-resume\.pdf$/.test(apps[0].resumeUrl) && apps[0].coverLetter.includes('public QA run'), `${apps.length - before} stored`);
    await clickOn(page, `${DIALOG} button`, 'Close Window');
    check('Careers: "Close Window" closes the success state', await waitGone(page, DIALOG));

    // job closed while the form is open
    await inJob(page, 'QA Soon Closed Role', 'Apply Now');
    await page.waitForSelector(DIALOG);
    await fetch(`${API}/jobs/${jobToClose._id}/status`, { method: 'PATCH', headers: authH, body: JSON.stringify({ status: 'Closed' }) });
    await fillApply(page);
    await (await page.$(`${DIALOG} input[type="file"]`)).uploadFile(files.pdf);
    await submitApply(page);
    check('Careers: applying to a job that was just closed shows a clear message', await dialogHas(page, 'no longer accepting applications', 8000));
    page.errors = page.errors.filter((e) => !/status of 400/.test(e)); // that 400 was the expected answer
    await page.keyboard.press('Escape');
    await waitGone(page, DIALOG);
    await clickOn(page, 'main button', 'Refresh Roles');
    const refreshed = await waitText(page, 'Current Openings (1)', 5000);
    check('Careers: "Refresh Roles" reloads the list (closed job disappears)', refreshed && !(await has(page, 'QA Soon Closed Role')));
  });

  await group('WhatsApp widget + footer + admin login', async () => {
    await page.goto(WEB, { waitUntil: 'networkidle0' });
    await clickOn(page, 'button[aria-label="Open WhatsApp chat"]');
    await page.waitForSelector('#whatsapp-chat-panel');
    const hrefs = await page.$$eval('#whatsapp-chat-panel a', (as) => as.map((a) => [a.href, a.target, a.rel]));
    check('WhatsApp: 6 topic links go to wa.me/919131195754 with a prefilled message, in a new tab', hrefs.length === 6 && hrefs.every(([h, t, r]) => h.startsWith('https://wa.me/919131195754?text=Hello') && t === '_blank' && r.includes('noopener')), JSON.stringify(hrefs[0]));
    await shot(page, 'desktop-whatsapp');
    await page.keyboard.press('Escape');
    check('WhatsApp: Esc closes the panel', await waitGone(page, '#whatsapp-chat-panel'));
    await clickOn(page, 'button[aria-label="Open WhatsApp chat"]');
    await page.waitForSelector('#whatsapp-chat-panel');
    await page.click('#whatsapp-chat-panel button[aria-label="Close WhatsApp chat"]');
    check('WhatsApp: close button closes the panel', await waitGone(page, '#whatsapp-chat-panel'));

    for (const [label, id] of [['Services', 'services'], ['SaaS Products', 'products'], ['Case Studies & Work', 'work'], ['About Us', 'about'], ['FAQ', 'faq'], ['LeadFlow CRM', 'products'], ['Mobile & Web Apps', 'services'], ['Discuss Your Project', 'contact']]) {
      await clickOn(page, 'footer button', label);
      await settle(page);
      const top = await sectionTop(page, id);
      check(`Footer: "${label}" goes to the ${id} section`, Math.abs(top) <= 100, `top=${top}px`);
    }
    await clickOn(page, 'footer button', 'Home');
    await settle(page);
    check('Footer: "Home" goes to the top', (await page.evaluate(() => window.scrollY)) < 5);
    const fl = await page.$$eval('footer a', (as) => as.map((a) => [a.getAttribute('href'), a.target, a.rel, a.getAttribute('aria-label') || a.innerText.trim()]));
    const ext = fl.filter(([h]) => h.startsWith('http'));
    check('Footer: external links (LinkedIn, Instagram, Website) open in a new tab with noopener', ext.length === 3 && ext.every(([, t, r]) => t === '_blank' && /noopener|noreferrer/.test(r)), JSON.stringify(ext));
    check('Footer: email and phone links', fl.some(([h]) => h.startsWith('mailto:')) && fl.some(([h]) => h === 'tel:+919131195754'));

    await clickOn(page, 'header button', 'Admin Login');
    const opened = await page.waitForSelector('form input[name="password"]', { timeout: 4000 }).catch(() => null);
    check('Navbar: "Admin Login" opens the login form', Boolean(opened));
    await shot(page, 'desktop-admin-login');
  });

  await group('Keyboard focus', async () => {
    await page.goto(WEB, { waitUntil: 'networkidle0' });
    const noRing = [];
    for (let i = 0; i < 14; i += 1) {
      await page.keyboard.press('Tab');
      const info = await page.evaluate(() => {
        const e = document.activeElement;
        if (!e || e === document.body) return null;
        const s = getComputedStyle(e);
        const ring = (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0) || (s.boxShadow && s.boxShadow !== 'none');
        return { ring, label: (e.innerText || e.getAttribute('aria-label') || e.tagName).trim().slice(0, 30) };
      });
      if (info && !info.ring) noRing.push(info.label);
    }
    check('Keyboard: the first 14 Tab stops all show a visible focus indicator', noRing.length === 0, noRing.join(', '));
    const skip = await page.evaluate(() => document.querySelector('a[href="#main-content"], a.skip-link') !== null);
    check('Keyboard: "Skip to content" link exists', skip);
  });

  check('Desktop: no console errors in the whole desktop run', page.errors.length === 0, page.errors.slice(0, 4).join(' | '));

  // ================================================================ 3. accessibility scan (axe-core, if installed)
  await group('axe', async () => {
    const axePath = path.join(ROOT, 'qa', 'node_modules', 'axe-core', 'axe.min.js');
    if (!fs.existsSync(axePath)) return console.log('SKIP  axe-core not installed');
    const src = fs.readFileSync(axePath, 'utf8');
    for (const [name, url] of [['home', WEB], ['careers', `${WEB}/#careers`]]) {
      await page.goto('about:blank');
      await page.setBypassCSP(true); // only to inject the scanner; CSP is checked everywhere else
      await page.goto(url, { waitUntil: 'networkidle0' });
      await scrollThrough(page);
      await page.evaluate(src);
      const res = await page.evaluate(() => window.axe.run(document, { runOnly: ['wcag2a', 'wcag2aa'] }));
      const serious = res.violations.filter((v) => ['critical', 'serious'].includes(v.impact));
      fs.writeFileSync(path.join(OUT, `axe-${name}.json`), JSON.stringify(res.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.map((n) => n.target.join(' ')).slice(0, 12) })), null, 1));
      const structural = serious.filter((v) => v.id !== 'color-contrast');
      console.log(`INFO  axe ${name}: ${res.violations.length} rule(s) violated: ${res.violations.map((v) => `${v.id}[${v.impact}]x${v.nodes.length}`).join(', ') || 'none'}`);
      check(`axe (${name}): no critical/serious WCAG A/AA problems except colour contrast (design)`, structural.length === 0, structural.map((v) => `${v.id}x${v.nodes.length}`).join(', '));
      await page.setBypassCSP(false);
    }
  });
  await page.close();

  // ================================================================ 4. TABLET 768
  page = await openPage(768, 1024, { mobile: true });
  await group('Tablet 768', async () => {
    await page.goto(WEB, { waitUntil: 'networkidle0' });
    await scrollThrough(page);
    check('Tablet 768: no horizontal overflow (home)', (await overflow(page)) <= 0, `${await overflow(page)}px`);
    await shot(page, 'tablet-home-full', true);
    await page.goto(`${WEB}/#careers`, { waitUntil: 'networkidle0' });
    await waitText(page, 'QA Frontend Engineer');
    check('Tablet 768: no horizontal overflow (careers)', (await overflow(page)) <= 0, `${await overflow(page)}px`);
    check('Tablet 768: no console errors', page.errors.length === 0, page.errors.join(' | '));
  });
  await page.close();

  // ================================================================ 5. MOBILE 390
  page = await openPage(390, 844, { mobile: true });
  await group('Mobile 390', async () => {
    await page.goto(WEB, { waitUntil: 'networkidle0' });
    await scrollThrough(page);
    await sleep(300);
    check('Mobile 390: no horizontal overflow (home)', (await overflow(page)) <= 0, `${await overflow(page)}px`);
    const wide = await page.evaluate(() =>
      [...document.querySelectorAll('main *, header *, footer *')]
        .filter((e) => {
          const r = e.getBoundingClientRect();
          if (r.width === 0 || r.right <= window.innerWidth + 1) return false;
          // elements inside a horizontally clipped/scrolling parent (marquees etc.) are fine
          for (let p = e.parentElement; p; p = p.parentElement) {
            const o = getComputedStyle(p).overflowX;
            if (o !== 'visible') return false;
          }
          return true;
        })
        .slice(0, 5)
        .map((e) => `${e.tagName}.${String(e.className).slice(0, 40)}`)
    );
    check('Mobile 390: no element sticks out of the screen', wide.length === 0, wide.join(' | '));
    const broken = await brokenImages(page);
    check('Mobile 390: no broken images', broken.length === 0, broken.join(', '));
    await shot(page, 'mobile-home-full', true);
    const headerFits = await page.evaluate(() => [...document.querySelectorAll('header button, header img')].filter((e) => e.offsetParent).every((e) => { const r = e.getBoundingClientRect(); return r.left >= 0 && r.right <= window.innerWidth; }));
    check('Mobile 390: header controls fit on screen', headerFits);
    const overlap = await page.evaluate(() => {
      const r = (e) => e.getBoundingClientRect();
      const brand = [...document.querySelectorAll('header button[aria-label$="go to home"] span')].map(r);
      const login = r([...document.querySelectorAll('header button')].find((b) => b.innerText.trim() === 'Login'));
      return Math.max(...brand.map((b) => b.right)) - login.left;
    });
    check('Mobile 390: brand text does not run into the header buttons', overlap <= -4, `${Math.round(overlap)}px overlap`);

    const toggle = 'header button[aria-controls="mobile-menu"]';
    await page.tap(toggle);
    await page.waitForSelector('#mobile-menu');
    check('Mobile menu: opens, toggle reports expanded', (await page.$eval(toggle, (b) => b.getAttribute('aria-expanded'))) === 'true');
    await shot(page, 'mobile-menu');
    await page.tap(toggle);
    check('Mobile menu: toggle closes it', await waitGone(page, '#mobile-menu'));
    await page.tap(toggle);
    await page.waitForSelector('#mobile-menu');
    await page.keyboard.press('Escape');
    check('Mobile menu: Esc closes it', await waitGone(page, '#mobile-menu'));
    for (const [label, id] of [['Products', 'products'], ['Insights', 'insights'], ['Work', 'work']]) {
      await page.tap(toggle);
      await page.waitForSelector('#mobile-menu');
      await clickOn(page, '#mobile-menu button', label);
      await settle(page);
      const closed = await waitGone(page, '#mobile-menu', 1500);
      const top = await sectionTop(page, id);
      check(`Mobile menu: "${label}" closes the menu and goes to the section`, closed && Math.abs(top) <= 100, `closed=${closed} top=${top}`);
    }
    await clickOn(page, 'header button', "Let's Talk");
    await settle(page);
    check('Mobile: header "Let\'s Talk" goes to Contact', Math.abs(await sectionTop(page, 'contact')) <= 100);
    await shot(page, 'mobile-contact');
    await clickOn(page, 'header button', 'Login');
    check('Mobile: header "Login" opens the admin login form', Boolean(await page.waitForSelector('form input[name="password"]', { timeout: 4000 }).catch(() => null)));
    check('Mobile: WhatsApp button is not shown over the admin login dialog', !(await page.$('.whatsapp-widget')));
    const LF = 'form:has(input[name="password"])';
    await page.type(`${LF} input[name="email"]`, ADMIN.email);
    await page.type(`${LF} input[name="password"]`, ADMIN.password);
    await page.click(`${LF} button[type="submit"]`);
    await page.waitForFunction(() => localStorage.getItem('tattva_admin_token') && !document.getElementById('home'), { timeout: 8000 });
    await sleep(500);
    check('Mobile: admin panel opens after login and has NO WhatsApp button', !(await page.$('.whatsapp-widget')) && !(await page.$('#home')));
    await shot(page, 'mobile-admin-no-whatsapp');
    await page.evaluate(() => localStorage.clear());
    await page.goto('about:blank');
    await page.goto(WEB, { waitUntil: 'networkidle0' });
    check('Mobile: public site still has the WhatsApp button', Boolean(await page.$('.whatsapp-widget button[aria-label="Open WhatsApp chat"]')));

    // modals on a phone
    await page.$eval('#services', (e) => e.scrollIntoView());
    await clickOn(page, '#services .service-card');
    await page.waitForSelector(DIALOG);
    const fit = await page.$eval(DIALOG, (d) => { const r = d.getBoundingClientRect(); return r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight; });
    check('Mobile: service modal fits inside the screen', fit);
    check('Mobile: WhatsApp button does not cover an open modal', await page.evaluate(() => { const w = document.querySelector('.whatsapp-launcher'); return !w || w.getBoundingClientRect().width === 0 || getComputedStyle(w.closest('.whatsapp-widget')).display === 'none' || getComputedStyle(w.closest('.whatsapp-widget')).visibility === 'hidden'; }));
    await shot(page, 'mobile-service-modal');
    await page.click(`${DIALOG} button[aria-label="Close"]`);
    await waitGone(page, DIALOG);

    // WhatsApp panel on a phone
    await clickOn(page, 'button[aria-label="Open WhatsApp chat"]');
    await page.waitForSelector('#whatsapp-chat-panel');
    await sleep(300);
    const wfit = await page.$eval('#whatsapp-chat-panel', (d) => { const r = d.getBoundingClientRect(); return r.left >= 0 && r.right <= window.innerWidth && r.top >= 0; });
    check('Mobile: WhatsApp panel fits inside the screen', wfit);
    await shot(page, 'mobile-whatsapp');
    await page.click('#whatsapp-chat-panel button[aria-label="Close WhatsApp chat"]');

    // careers on a phone
    await page.tap(toggle);
    await page.waitForSelector('#mobile-menu');
    await clickOn(page, '#mobile-menu button', 'Careers');
    await waitText(page, 'QA Frontend Engineer');
    await sleep(300);
    check('Mobile 390: no horizontal overflow (careers)', (await overflow(page)) <= 0, `${await overflow(page)}px`);
    await shot(page, 'mobile-careers-full', true);
    await clickOn(page, '#open-positions button', 'Apply Now');
    await page.waitForSelector(DIALOG);
    const dims = await page.$eval(DIALOG, (d) => { const r = d.getBoundingClientRect(); return { ok: r.left >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight, scrollable: d.scrollHeight >= d.clientHeight }; });
    check('Mobile: apply form fits the screen and scrolls inside', dims.ok && dims.scrollable);
    const small = await page.$$eval(`${DIALOG} input:not([type="file"]), ${DIALOG} textarea`, (els) => els.map((e) => parseFloat(getComputedStyle(e).fontSize)).filter((s) => s < 16));
    check('Mobile: form fields use 16px text (no zoom-in jump on iPhone)', small.length === 0, `${small.length} field(s) below 16px`);
    const before = await appCount();
    await fillApply(page, { name: 'QA Mobile Candidate', email: 'qa.mobile@example.in' });
    await (await page.$(`${DIALOG} input[type="file"]`)).uploadFile(files.pdf);
    await shot(page, 'mobile-apply-form');
    await submitApply(page);
    check('Mobile: application submits and shows success', (await dialogHas(page, 'Application Submitted!', 10000)) && (await appCount()) === before + 1);
    await shot(page, 'mobile-apply-success');
    await clickOn(page, `${DIALOG} button`, 'Close Window');

    // contact field font size
    await page.goto(`${WEB}/#contact`, { waitUntil: 'networkidle0' });
    const smallC = await page.$$eval('#contact form input, #contact form textarea', (els) => els.filter((e) => e.offsetParent).map((e) => parseFloat(getComputedStyle(e).fontSize)).filter((s) => s < 16));
    check('Mobile: contact fields use 16px text', smallC.length === 0, `${smallC.length} below 16px`);
    check('Mobile 390: no console errors', page.errors.length === 0, page.errors.slice(0, 3).join(' | '));
  });

  // ================================================================ 6. API DOWN
  api.p.kill('SIGKILL');
  await sleep(800);
  await group('API down', async () => {
    page.errors.length = 0;
    await page.goto(WEB, { waitUntil: 'networkidle0' });
    await scrollThrough(page);
    await sleep(500);
    check('API down: page still renders all sections', await page.evaluate((ids) => ids.every((i) => document.getElementById(i)), ALL_SECTIONS));
    check('API down: Products falls back to the built-in catalogue', (await page.$$eval('#products .product-card', (e) => e.length)) === 4);
    check('API down: Insights falls back to the built-in articles', (await page.$$eval('#insights .insights-card', (e) => e.length)) === 3);
    const workText = await page.$eval('#work', (e) => e.innerText);
    check('API down: Work says it could not load (loading ended, retry offered)', /could not load/i.test(workText) && !/Fetching live portfolio/.test(workText) && /Try again/i.test(workText), workText.slice(-200));
    await shot(page, 'mobile-api-down-work');
    await page.$eval('#contact', (e) => e.scrollIntoView());
    await page.type('#contact input[name="name"]', 'Offline Test');
    await page.type('#contact input[name="email"]', 'offline@example.com');
    await page.type('#contact textarea[name="message"]', 'Is anyone there?');
    await clickOn(page, '#contact button[type="submit"]');
    check('API down: contact form shows the friendly message', await waitText(page, 'could not reach our server'));
    check('API down: contact form keeps what the visitor typed', (await page.$eval('#contact textarea[name="message"]', (e) => e.value)) === 'Is anyone there?');
    const wa = await page.$eval('#contact form', (f) => [...f.parentElement.querySelectorAll('a')].map((a) => a.href).find((h) => h.includes('wa.me')) || '');
    check('API down: the error offers a working WhatsApp link', wa.startsWith('https://wa.me/919131195754'), wa);
    await page.goto(`${WEB}/#careers`, { waitUntil: 'networkidle0' });
    const careersText = await page.$eval('main', (e) => e.innerText);
    check('API down: Careers says it could not load (not "no vacancies")', /could not load/i.test(careersText) && !/No active vacancies/.test(careersText) && !/Checking live vacancies/.test(careersText), careersText.slice(-300));
    await shot(page, 'mobile-api-down-careers');
    // API comes back: retry works without a reload
    api = await startApi();
    await clickOn(page, 'main button', 'Try again');
    check('API back: "Try again" loads the jobs without a page reload', await waitText(page, 'QA Frontend Engineer'));
    const realErrors = page.errors.filter((e) => !/ERR_CONNECTION_REFUSED|Failed to load resource|Failed to fetch/i.test(e));
    check('API down: no crashes (only the expected network errors in the console)', realErrors.length === 0, realErrors.slice(0, 3).join(' | '));
  });
  await page.close();

  check('0 CSP violations in the whole run (real _headers policy)', cspViolations.length === 0, [...new Set(cspViolations)].slice(0, 4).join(' | '));
  console.log(`INFO  external hosts the pages asked for (answered locally): ${[...externalRequests].join(', ') || 'none'}`);

  if (process.env.KEEP) {
    console.log(`\nKEEP=1: stack left running. Web ${WEB}  API ${API}  admin ${ADMIN.email} / ${ADMIN.password}. Ctrl+C to stop.`);
    await browser.close();
    await new Promise(() => {});
  }
  await browser.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(dist, { recursive: true, force: true });
}

const finish = () => {
  procs.forEach((p) => p.kill('SIGTERM'));
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) console.log(`FAILED:\n${failed.map((f) => ` - ${f.name}`).join('\n')}`);
  process.exitCode = failed.length ? 1 : 0;
  setTimeout(() => process.exit(process.exitCode), 1500);
};
process.on('SIGINT', finish);
process.on('SIGTERM', finish);

try {
  await main();
} catch (e) {
  check('Public E2E run completed', false, e.stack || e.message);
} finally {
  finish();
}
