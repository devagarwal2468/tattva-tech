// Integration tests: the real Express app against a real MongoDB (in-memory server).
// Run: npm test
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';

let mongod;
let app;
let User;

const ADMIN = { name: 'Owner', email: 'owner@tattvatechsolutions.in', password: 'correct-horse-battery-9' };
const ORIGIN = 'https://tattvatechsolutions.in';
let token;

before(async () => {
  mongod = await MongoMemoryServer.create();
  process.env.NODE_ENV = 'test';
  process.env.MONGODB_URI = mongod.getUri('tattva_test');
  process.env.JWT_SECRET = 'test-secret-for-node-test-only-0123456789abcdef';
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASS;
  delete process.env.CORS_ORIGINS;
  ({ default: app } = await import('../app.js'));
  ({ default: User } = await import('../models/User.js'));
  const { connectDB } = await import('../config/db.js');
  await connectDB();
  await User.create(ADMIN);
});

after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

const auth = () => ({ Authorization: `Bearer ${token}` });

describe('health, headers, CORS', () => {
  test('GET /api/health reports the database', async () => {
    const res = await request(app).get('/api/health');
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'healthy');
    assert.equal(res.body.db, 'connected');
  });

  test('security headers are set and x-powered-by is hidden', async () => {
    const res = await request(app).get('/api/health');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.ok(res.headers['strict-transport-security']);
    assert.equal(res.headers['x-powered-by'], undefined);
  });

  test('CORS allows the company site and blocks unknown sites', async () => {
    const ok = await request(app).get('/api/jobs').set('Origin', ORIGIN);
    assert.equal(ok.headers['access-control-allow-origin'], ORIGIN);
    const bad = await request(app).get('/api/jobs').set('Origin', 'https://evil.example');
    assert.equal(bad.status, 403);
    assert.equal(bad.headers['access-control-allow-origin'], undefined);
  });

  test('unknown route -> JSON 404', async () => {
    const res = await request(app).get('/api/nope');
    assert.equal(res.status, 404);
    assert.equal(res.body.success, false);
  });

  test('broken JSON -> 400, not 500', async () => {
    const res = await request(app).post('/api/contact').set('Content-Type', 'application/json').send('{"name":');
    assert.equal(res.status, 400);
  });

  test('oversized JSON body -> 413', async () => {
    const res = await request(app).post('/api/contact').send({ name: 'x', email: 'a@b.co', message: 'y'.repeat(300 * 1024) });
    assert.equal(res.status, 413);
  });
});

describe('auth', () => {
  test('public registration endpoint no longer exists', async () => {
    const res = await request(app).post('/api/auth/register').send({ name: 'Eve', email: 'eve@evil.example', password: 'whatever-123' });
    assert.equal(res.status, 404);
    assert.equal(await User.countDocuments({ email: 'eve@evil.example' }), 0);
  });

  test('old default admin123 login does not create an account', async () => {
    for (const email of ['admin@tattvaatech.com', 'admin@tattvatech.com']) {
      const res = await request(app).post('/api/auth/login').send({ email, password: 'admin123' });
      assert.equal(res.status, 401);
    }
    assert.equal(await User.countDocuments(), 1);
  });

  test('NoSQL operator injection in login is rejected', async () => {
    const res = await request(app).post('/api/auth/login').send({ email: { $ne: '' }, password: { $ne: '' } });
    assert.equal(res.status, 400);
  });

  test('wrong password -> 401', async () => {
    const res = await request(app).post('/api/auth/login').send({ email: ADMIN.email, password: 'wrong-password-1' });
    assert.equal(res.status, 401);
  });

  test('correct login returns a token and never the password hash', async () => {
    const res = await request(app).post('/api/auth/login').send({ email: ADMIN.email.toUpperCase(), password: ADMIN.password });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(res.body.token);
    token = res.body.token;
    assert.equal(JSON.stringify(res.body).includes('$2'), false);
  });

  test('GET /api/auth/me works with token, never leaks hash', async () => {
    const res = await request(app).get('/api/auth/me').set(auth());
    assert.equal(res.status, 200);
    assert.equal(res.body.user.email, ADMIN.email);
    assert.equal(res.body.user.password, undefined);
  });

  test('token signed with the old public fallback secret is rejected', async () => {
    const jwt = (await import('jsonwebtoken')).default;
    const user = await User.findOne({ email: ADMIN.email });
    const forged = jwt.sign({ id: String(user._id) }, 'tattva_tech_ultra_secure_jwt_secret_key_2026');
    const res = await request(app).get('/api/admin/stats').set('Authorization', `Bearer ${forged}`);
    assert.equal(res.status, 401);
  });

  test('"alg: none" token is rejected', async () => {
    const user = await User.findOne({ email: ADMIN.email });
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const none = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ id: String(user._id) })}.`;
    const res = await request(app).get('/api/admin/stats').set('Authorization', `Bearer ${none}`);
    assert.equal(res.status, 401);
  });
});

describe('contact form', () => {
  test('valid enquiry is stored; response does not echo the record', async () => {
    const res = await request(app).post('/api/contact').send({
      name: 'Ravi Kumar',
      email: 'ravi@company.solutions',
      company: 'ACME',
      message: 'We need a website.\nBudget 1L.',
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.data.email, undefined);
  });

  test('long TLDs like .solutions and .technology are accepted', async () => {
    const res = await request(app).post('/api/contact').send({ name: 'Asha', email: 'asha@studio.technology', message: 'Hello there team' });
    assert.equal(res.status, 201);
  });

  test('missing fields / bad email -> 400', async () => {
    assert.equal((await request(app).post('/api/contact').send({ name: 'A' })).status, 400);
    assert.equal((await request(app).post('/api/contact').send({ name: 'Ab', email: 'not-an-email', message: 'hello world' })).status, 400);
  });

  test('object values (NoSQL injection) are not accepted as text', async () => {
    const res = await request(app).post('/api/contact').send({ name: { $gt: '' }, email: 'a@b.co', message: 'hello world' });
    assert.equal(res.status, 400);
  });

  test('ReDoS email payload is answered fast (old regex hung for seconds)', async () => {
    const t0 = Date.now();
    const res = await request(app).post('/api/contact').send({ name: 'Bot', email: `${'a'.repeat(60)}!`, message: 'hello world' });
    assert.equal(res.status, 400);
    assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms`);
  });

  test('honeypot field silently drops bot submissions', async () => {
    const before = await mongoose.connection.db.collection('contacts').countDocuments();
    const res = await request(app).post('/api/contact').send({ name: 'Bot', email: 'bot@spam.io', message: 'buy now!!', website: 'http://spam' });
    assert.equal(res.status, 201);
    assert.equal(await mongoose.connection.db.collection('contacts').countDocuments(), before);
  });

  test('listing enquiries needs admin login (was public before)', async () => {
    const anon = await request(app).get('/api/contact');
    assert.equal(anon.status, 401);
    const res = await request(app).get('/api/contact').set(auth());
    assert.equal(res.status, 200);
    assert.ok(res.body.data.length >= 2);
  });

  test('admin search treats regex characters literally', async () => {
    const res = await request(app).get('/api/contact').query({ search: '(a+)+$' }).set(auth());
    assert.equal(res.status, 200);
    assert.equal(res.body.data.length, 0);
    const found = await request(app).get('/api/contact').query({ search: 'ravi' }).set(auth());
    assert.equal(found.body.data.length, 1);
  });

  test('status update validates values and ids', async () => {
    const list = await request(app).get('/api/contact').set(auth());
    const id = list.body.data[0]._id;
    assert.equal((await request(app).patch(`/api/contact/${id}`).set(auth()).send({ status: 'Hacked' })).status, 400);
    const ok = await request(app).patch(`/api/contact/${id}`).set(auth()).send({ status: 'Contacted', notes: 'Called' });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.status, 'Contacted');
    assert.equal((await request(app).patch('/api/contact/not-an-id').set(auth()).send({ status: 'Closed' })).status, 400);
    assert.equal((await request(app).delete(`/api/contact/${new mongoose.Types.ObjectId()}`).set(auth())).status, 404);
  });
});

describe('jobs and applications', () => {
  let jobId;
  let closedJobId;
  let appId;

  test('empty database -> no invented job openings are published', async () => {
    const res = await request(app).get('/api/jobs');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data, []);
  });

  test('admin creates jobs; anonymous cannot', async () => {
    const job = { title: 'React Intern', location: 'Gwalior', description: 'Build UI', requirements: ['React'], employmentType: 'Internship' };
    assert.equal((await request(app).post('/api/jobs').send(job)).status, 401);
    const res = await request(app).post('/api/jobs').set(auth()).send({ ...job, _id: '64b000000000000000000000', createdAt: '2000-01-01' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.notEqual(res.body.data._id, '64b000000000000000000000'); // no mass assignment
    jobId = res.body.data._id;
    const closed = await request(app).post('/api/jobs').set(auth()).send({ ...job, title: 'Old role', status: 'Closed' });
    closedJobId = closed.body.data._id;
    assert.equal((await request(app).post('/api/jobs').set(auth()).send({ ...job, status: 'Bogus' })).status, 400);
  });

  test('public list shows only published jobs', async () => {
    const res = await request(app).get('/api/jobs');
    assert.deepEqual(res.body.data.map((j) => j.title), ['React Intern']);
  });

  test('update job ignores unknown fields and validates', async () => {
    const res = await request(app).put(`/api/jobs/${jobId}`).set(auth()).send({ salary: '₹15k / month', requirements: 'A\nB', hacker: 1 });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data.requirements, ['A', 'B']);
    assert.equal(res.body.data.hacker, undefined);
    assert.equal((await request(app).put(`/api/jobs/${jobId}`).set(auth()).send({ title: '' })).status, 400);
  });

  const apply = (fields, file = { buf: Buffer.from('%PDF-1.4 test'), name: 'cv.pdf', type: 'application/pdf' }) => {
    let r = request(app).post('/api/applications');
    for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
    if (file) r = r.attach('resume', file.buf, { filename: file.name, contentType: file.type });
    return r;
  };
  const candidate = { applicantName: 'Neha Singh', email: 'neha@example.in', phone: '+91 98765 43210', portfolioUrl: 'https://github.com/neha', coverLetter: 'Hi' };

  test('application with resume is accepted; job title comes from the database', async () => {
    const res = await apply({ jobId, jobTitle: 'CEO (forged)', ...candidate });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.data.jobTitle, 'React Intern');
    assert.equal(res.body.data.resumeUrl, undefined);
    appId = res.body.data.id;
  });

  test('application validation: closed job, bad id, no resume, bad email, javascript: link, wrong file type', async () => {
    assert.equal((await apply({ jobId: closedJobId, ...candidate })).status, 400);
    assert.equal((await apply({ jobId: 'abc', ...candidate })).status, 400);
    assert.equal((await apply({ jobId, ...candidate }, null)).status, 400);
    assert.equal((await apply({ jobId, ...candidate, email: 'nope' })).status, 400);
    assert.equal((await apply({ jobId, ...candidate, portfolioUrl: 'javascript:alert(1)' })).status, 400);
    const exe = await apply({ jobId, ...candidate }, { buf: Buffer.from('MZ'), name: 'cv.exe', type: 'application/x-msdownload' });
    assert.equal(exe.status, 400);
    assert.match(exe.body.message, /PDF, DOC or DOCX/);
  });

  test('resume larger than the limit -> 400 with a clear message', async () => {
    const big = Buffer.alloc(4 * 1024 * 1024 + 10, 1);
    const res = await apply({ jobId, ...candidate }, { buf: big, name: 'cv.pdf', type: 'application/pdf' });
    assert.equal(res.status, 400);
    assert.match(res.body.message, /too large/i);
  });

  test('admin lists, updates and filters applications', async () => {
    assert.equal((await request(app).get('/api/applications/admin/all')).status, 401);
    const list = await request(app).get('/api/applications/admin/all').set(auth());
    assert.equal(list.status, 200);
    assert.equal(list.body.data.length, 1);
    const upd = await request(app).patch(`/api/applications/${appId}/status`).set(auth()).send({ status: 'Shortlisted', adminNotes: 'Good' });
    assert.equal(upd.status, 200);
    assert.equal(upd.body.data.status, 'Shortlisted');
    assert.equal((await request(app).patch(`/api/applications/${appId}/status`).set(auth()).send({ status: 'CEO' })).status, 400);
  });

  test('resume download needs admin', async () => {
    assert.equal((await request(app).get(`/api/applications/${appId}/resume`)).status, 401);
  });

  test('admin deletes application', async () => {
    assert.equal((await request(app).delete(`/api/applications/${appId}`).set(auth())).status, 200);
  });
});

describe('CMS: projects, products, insights', () => {
  test('empty database -> no invented projects/products/insights are inserted', async () => {
    for (const path of ['/api/projects', '/api/products', '/api/insights']) {
      const res = await request(app).get(path);
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.data, [], path);
    }
  });

  test('project create (with image), publish toggle, update, delete', async () => {
    const res = await request(app)
      .post('/api/projects')
      .set(auth())
      .field('title', 'Clinic site')
      .field('clientName', 'Local clinic')
      .field('category', 'Web Apps')
      .field('description', 'Booking website')
      .field('technologies', 'React, Node')
      .field('isPublished', 'false')
      .attach('coverImage', Buffer.from([0x89, 0x50, 0x4e, 0x47]), { filename: 'c.png', contentType: 'image/png' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.deepEqual(res.body.data.technologies, ['React', 'Node']);
    assert.equal(res.body.data.isPublished, false);
    assert.match(res.body.data.coverImage, /^https:\/\/res\.cloudinary\.com\//);
    const id = res.body.data._id;
    assert.equal((await request(app).get('/api/projects')).body.data.length, 0);
    await request(app).patch(`/api/projects/${id}/publish`).set(auth());
    assert.equal((await request(app).get('/api/projects')).body.data.length, 1);
    const upd = await request(app).put(`/api/projects/${id}`).set(auth()).send({ projectUrl: 'javascript:alert(1)' });
    assert.equal(upd.status, 400);
    const upd2 = await request(app).put(`/api/projects/${id}`).set(auth()).send({ projectUrl: 'https://clinic.example', category: 'AI Solutions' });
    assert.equal(upd2.status, 200);
    assert.equal(upd2.body.data.category, 'AI Solutions');
    assert.equal((await request(app).delete(`/api/projects/${id}`).set(auth())).status, 200);
  });

  test('image upload rejects non-images', async () => {
    const res = await request(app)
      .post('/api/projects')
      .set(auth())
      .field('title', 'X')
      .attach('coverImage', Buffer.from('<svg onload=alert(1)>'), { filename: 'x.svg', contentType: 'image/svg+xml' });
    assert.equal(res.status, 400);
  });

  test('product create/update with metrics JSON, delete', async () => {
    const res = await request(app)
      .post('/api/products')
      .set(auth())
      .send({ name: 'MailPilot', tagline: 'Email tool', category: 'Marketing', features: 'A, B', metrics: '{"activeUsers":"120"}', order: '2' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.data.metrics.activeUsers, '120');
    assert.equal(res.body.data.metrics.deliveryRate, '');
    const id = res.body.data._id;
    const upd = await request(app).put(`/api/products/${id}`).set(auth()).send({ isFeatured: 'true', name: '' });
    assert.equal(upd.status, 400);
    const upd2 = await request(app).put(`/api/products/${id}`).set(auth()).send({ isFeatured: 'true' });
    assert.equal(upd2.body.data.isFeatured, true);
    assert.equal((await request(app).get('/api/products')).body.data.length, 1);
    assert.equal((await request(app).delete(`/api/products/${id}`).set(auth())).status, 200);
  });

  test('insight create, toggle, delete; anonymous blocked', async () => {
    assert.equal((await request(app).post('/api/insights').send({ title: 'x' })).status, 401);
    const res = await request(app).post('/api/insights').set(auth()).send({ title: 'Post', tag: 'AI', summary: 'Sum', content: 'Body' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const id = res.body.data._id;
    await request(app).patch(`/api/insights/${id}/publish`).set(auth());
    assert.equal((await request(app).get('/api/insights')).body.data.length, 0);
    assert.equal((await request(app).delete(`/api/insights/${id}`).set(auth())).status, 200);
  });

  test('dashboard stats need admin and return counts', async () => {
    assert.equal((await request(app).get('/api/admin/stats')).status, 401);
    const res = await request(app).get('/api/admin/stats').set(auth());
    assert.equal(res.status, 200);
    assert.equal(typeof res.body.data.summary.totalEnquiries, 'number');
  });
});

describe('review fixes', () => {
  test('long article (60 KB, Hindi) can be saved through multipart like the admin editor does', async () => {
    const content = 'नमस्ते दुनिया '.repeat(1500).slice(0, 20000); // ~55 KB UTF-8
    const res = await request(app)
      .post('/api/insights')
      .set(auth())
      .field('title', 'Long article')
      .field('tag', 'AI')
      .field('summary', 'Long')
      .field('content', content);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.data.content.length, content.trim().length);
    await request(app).delete(`/api/insights/${res.body.data._id}`).set(auth());
  });

  test('over-long text is rejected with 400, not silently cut', async () => {
    const res = await request(app).post('/api/contact').send({ name: 'Long', email: 'l@x.co', message: 'x'.repeat(2001) });
    assert.equal(res.status, 400);
    assert.match(res.body.message, /Message is too long/);
    const many = await request(app).post('/api/jobs').set(auth()).send({ title: 'T', location: 'L', description: 'D', requirements: Array.from({ length: 31 }, (_, i) => `r${i}`) });
    assert.equal(many.status, 400);
  });

  test('applications after the job deadline are refused', async () => {
    const job = await request(app).post('/api/jobs').set(auth()).send({ title: 'Expired', location: 'L', description: 'D', deadline: '2020-01-01' });
    const res = await request(app)
      .post('/api/applications')
      .field('jobId', job.body.data._id)
      .field('applicantName', 'Late')
      .field('email', 'late@example.in')
      .field('phone', '9876543210')
      .attach('resume', Buffer.from('%PDF'), { filename: 'cv.pdf', contentType: 'application/pdf' });
    assert.equal(res.status, 400);
    await request(app).delete(`/api/jobs/${job.body.data._id}`).set(auth());
  });

  test('CORS allows Cloudflare preview subdomains only', async () => {
    const ok = await request(app).get('/api/jobs').set('Origin', 'https://3f2a1b.tattva-tech.pages.dev');
    assert.equal(ok.status, 200);
    for (const bad of ['https://evil-tattva-tech.pages.dev', 'https://a.b.tattva-tech.pages.dev', 'http://x.tattva-tech.pages.dev', 'https://tattva-tech.pages.dev.evil.com']) {
      assert.equal((await request(app).get('/api/jobs').set('Origin', bad)).status, 403, bad);
    }
  });

  test('errors carrying a status (e.g. rejected upload) keep it', async () => {
    const { errorHandler } = await import('../middleware/errorHandler.js');
    let sent;
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { sent = b; } };
    errorHandler(Object.assign(new Error('Upload failed: Invalid image file'), { status: 400 }), { method: 'POST', originalUrl: '/x' }, res, () => {});
    assert.equal(res.statusCode, 400);
    assert.equal(sent.message, 'Upload failed: Invalid image file');
  });
});

describe('password change', () => {
  test('rejects short passwords and wrong current password', async () => {
    assert.equal((await request(app).post('/api/auth/change-password').set(auth()).send({ currentPassword: ADMIN.password, newPassword: 'short' })).status, 400);
    assert.equal((await request(app).post('/api/auth/change-password').set(auth()).send({ currentPassword: 'wrong-pass-123', newPassword: 'another-long-pass-1' })).status, 400);
  });

  test('changing the password logs out old tokens and returns a new one', async () => {
    const old = token;
    const res = await request(app).post('/api/auth/change-password').set(auth()).send({ currentPassword: ADMIN.password, newPassword: 'brand-new-password-42' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await request(app).get('/api/auth/me').set('Authorization', `Bearer ${old}`)).status, 401);
    token = res.body.token;
    assert.equal((await request(app).get('/api/auth/me').set(auth())).status, 200);
    const login = await request(app).post('/api/auth/login').send({ email: ADMIN.email, password: 'brand-new-password-42' });
    assert.equal(login.status, 200);
  });
});

describe('rate limits', () => {
  test('contact limit counts only accepted messages', async () => {
    process.env.RATE_LIMIT_IN_TESTS = '1';
    try {
      for (let i = 0; i < 25; i++) {
        const r = await request(app).post('/api/contact').send({ name: 'T', email: 'bad' });
        assert.equal(r.status, 400); // typos never lead to 429
      }
    } finally {
      delete process.env.RATE_LIMIT_IN_TESTS;
    }
  });

  test('login is limited after 10 failed attempts', async () => {
    process.env.RATE_LIMIT_IN_TESTS = '1';
    try {
      const codes = [];
      for (let i = 0; i < 12; i++) {
        codes.push((await request(app).post('/api/auth/login').send({ email: 'x@y.co', password: 'nope-nope-nope' })).status);
      }
      assert.ok(codes.includes(429), codes.join(','));
    } finally {
      delete process.env.RATE_LIMIT_IN_TESTS;
    }
  });
});
