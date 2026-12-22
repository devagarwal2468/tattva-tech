// Admin-panel behaviour tests (added in the admin QA pass): resume download, image
// replace/remove, notes, deadline validation, dashboard numbers.
// Run: npm test
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';

let mongod;
let app;
let Application;
let uploads;
let token;

const ADMIN = { name: 'Owner', email: 'owner@tattvatechsolutions.in', password: 'correct-horse-battery-9' };
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const auth = () => ({ Authorization: `Bearer ${token}` });

before(async () => {
  mongod = await MongoMemoryServer.create();
  process.env.NODE_ENV = 'test';
  process.env.MONGODB_URI = mongod.getUri('tattva_admin_test');
  process.env.JWT_SECRET = 'test-secret-for-node-test-only-0123456789abcdef';
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASS;
  ({ default: app } = await import('../app.js'));
  const { default: User } = await import('../models/User.js');
  ({ default: Application } = await import('../models/Application.js'));
  uploads = await import('../utils/fileUpload.js');
  const { connectDB } = await import('../config/db.js');
  await connectDB();
  await User.create(ADMIN);
  token = (await request(app).post('/api/auth/login').send({ email: ADMIN.email, password: ADMIN.password })).body.token;
});

after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

describe('resume download', () => {
  let jobId;
  let appId;
  const resume = Buffer.from('%PDF-1.4\n% resume bytes for the download test\n');

  test('admin downloads exactly the uploaded file with a safe filename', async () => {
    jobId = (await request(app).post('/api/jobs').set(auth()).send({ title: 'Dev', location: 'Gwalior', description: 'Build things' })).body.data._id;
    const sub = await request(app)
      .post('/api/applications')
      .field('applicantName', 'Asha "Rao"; \r\n<x>')
      .field('email', 'asha@example.in')
      .field('phone', '+91 98765 43210')
      .field('jobId', jobId)
      .attach('resume', resume, { filename: 'cv.pdf', contentType: 'application/pdf' });
    assert.equal(sub.status, 201, JSON.stringify(sub.body));
    appId = sub.body.data.id;

    const res = await request(app).get(`/api/applications/${appId}/resume`).set(auth()).buffer(true).parse((r, cb) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'application/pdf');
    assert.equal(res.headers['content-disposition'], 'attachment; filename="Asha_Rao_x_resume.pdf"');
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.ok(Buffer.compare(res.body, resume) === 0, 'downloaded bytes differ from the uploaded resume');
  });

  test('Content-Disposition is readable by the browser app (CORS expose header)', async () => {
    const res = await request(app).get(`/api/applications/${appId}/resume`).set(auth()).set('Origin', 'https://tattvatechsolutions.in');
    assert.match(res.headers['access-control-expose-headers'] || '', /Content-Disposition/i);
  });

  test('unknown / invalid application id and missing token', async () => {
    assert.equal((await request(app).get(`/api/applications/${new mongoose.Types.ObjectId()}/resume`).set(auth())).status, 404);
    assert.equal((await request(app).get('/api/applications/not-an-id/resume').set(auth())).status, 400);
    assert.equal((await request(app).get(`/api/applications/${appId}/resume`)).status, 401);
  });

  test('file missing in storage -> 502 with a clear message (not a 500)', async () => {
    const ghost = await Application.create({
      jobTitle: 'Dev', applicantName: 'Ghost', email: 'g@example.in', phone: '9876543210',
      resumeUrl: 'https://res.cloudinary.com/test-cloud/raw/upload/v1/tattvaa-tech/test/missing.pdf',
    });
    const res = await request(app).get(`/api/applications/${ghost._id}/resume`).set(auth());
    assert.equal(res.status, 502);
    assert.match(res.body.message, /Could not retrieve the resume/);
    await Application.deleteOne({ _id: ghost._id });
  });

  test('a stored URL that is not our Cloudinary is never fetched (no SSRF)', async () => {
    const legacy = await Application.create({
      jobTitle: 'Dev', applicantName: 'Legacy', email: 'l@example.in', phone: '9876543210',
      resumeUrl: 'http://169.254.169.254/latest/meta-data/',
    });
    const res = await request(app).get(`/api/applications/${legacy._id}/resume`).set(auth());
    assert.equal(res.status, 404);
    await Application.deleteOne({ _id: legacy._id });
  });

  test('notes: saved, cleared, too long -> 400; status and notes are independent', async () => {
    const a = await request(app).patch(`/api/applications/${appId}/status`).set(auth()).send({ adminNotes: 'Call on Monday' });
    assert.equal(a.status, 200);
    assert.equal(a.body.data.adminNotes, 'Call on Monday');
    assert.equal(a.body.data.status, 'New');
    const b = await request(app).patch(`/api/applications/${appId}/status`).set(auth()).send({ status: 'Shortlisted' });
    assert.equal(b.body.data.adminNotes, 'Call on Monday');
    assert.equal(b.body.data.status, 'Shortlisted');
    const c = await request(app).patch(`/api/applications/${appId}/status`).set(auth()).send({ adminNotes: '' });
    assert.equal(c.body.data.adminNotes, '');
    const d = await request(app).patch(`/api/applications/${appId}/status`).set(auth()).send({ adminNotes: 'x'.repeat(5001) });
    assert.equal(d.status, 400);
  });

  test('deleting the application also removes the stored resume', async () => {
    const before = uploads.testUploadCount();
    assert.equal((await request(app).delete(`/api/applications/${appId}`).set(auth())).status, 200);
    assert.equal(uploads.testUploadCount(), before - 1);
    assert.equal((await request(app).get(`/api/applications/${appId}/resume`).set(auth())).status, 404);
    await request(app).delete(`/api/jobs/${jobId}`).set(auth());
  });
});

describe('enquiry notes', () => {
  test('notes are saved and cleared without touching the status', async () => {
    await request(app).post('/api/contact').send({ name: 'Ravi', email: 'ravi@example.in', message: 'Need a website' });
    const id = (await request(app).get('/api/contact').set(auth())).body.data[0]._id;
    const a = await request(app).patch(`/api/contact/${id}`).set(auth()).send({ notes: 'Sent quote' });
    assert.equal(a.body.data.notes, 'Sent quote');
    assert.equal(a.body.data.status, 'New');
    const b = await request(app).patch(`/api/contact/${id}`).set(auth()).send({ status: 'Contacted' });
    assert.equal(b.body.data.notes, 'Sent quote');
    const c = await request(app).patch(`/api/contact/${id}`).set(auth()).send({ notes: '' });
    assert.equal(c.body.data.notes, '');
    assert.equal(c.body.data.status, 'Contacted');
    assert.equal((await request(app).patch(`/api/contact/${id}`).set(auth()).send({ notes: { $gt: '' } })).body.data.notes, '');
    await request(app).delete(`/api/contact/${id}`).set(auth());
  });
});

describe('cover images: replace and remove', () => {
  const cases = [
    { path: 'products', kindField: 'previewType', fallback: 'mail', base: { name: 'P', tagline: 'T', category: 'CRM' } },
    { path: 'insights', kindField: 'previewVisual', fallback: 'robot', base: { title: 'I', tag: 'AI', summary: 'S', content: 'C' } },
    { path: 'projects', kindField: 'previewType', fallback: 'crm_dark', base: { title: 'W', clientName: 'C', category: 'Web Apps', description: 'D' } },
  ];

  for (const c of cases) {
    test(`${c.path}: replacing deletes the old file; removing clears it and falls back to a mockup`, async () => {
      const start = uploads.testUploadCount();
      let req = request(app).post(`/api/${c.path}`).set(auth());
      for (const [k, v] of Object.entries(c.base)) req = req.field(k, v);
      const created = await req.attach('coverImage', PNG, { filename: 'a.png', contentType: 'image/png' });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const id = created.body.data._id;
      const first = created.body.data.coverImage;
      assert.ok(uploads.readTestUpload(first));
      assert.equal(uploads.testUploadCount(), start + 1);

      const replaced = await request(app).put(`/api/${c.path}/${id}`).set(auth()).attach('coverImage', PNG, { filename: 'b.png', contentType: 'image/png' });
      assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
      assert.notEqual(replaced.body.data.coverImage, first);
      assert.equal(uploads.readTestUpload(first), null, 'old image should be deleted from storage');
      assert.equal(uploads.testUploadCount(), start + 1);

      // A rejected update must not lose the current image and must not keep the new upload.
      const emptyKey = Object.keys(c.base)[0];
      const rejected = await request(app).put(`/api/${c.path}/${id}`).set(auth()).field(emptyKey, '').attach('coverImage', PNG, { filename: 'c.png', contentType: 'image/png' });
      assert.equal(rejected.status, 400);
      assert.equal(uploads.testUploadCount(), start + 1);
      assert.ok(uploads.readTestUpload(replaced.body.data.coverImage));

      const removed = await request(app).put(`/api/${c.path}/${id}`).set(auth()).field('removeCoverImage', 'true').field(c.kindField, 'custom_image');
      assert.equal(removed.status, 200, JSON.stringify(removed.body));
      assert.equal(removed.body.data.coverImage, '');
      assert.equal(removed.body.data[c.kindField], c.fallback);
      assert.equal(uploads.testUploadCount(), start);

      assert.equal((await request(app).delete(`/api/${c.path}/${id}`).set(auth())).status, 200);
    });

    test(`${c.path}: "uploaded image" style without an image is stored as the default mockup`, async () => {
      const created = await request(app).post(`/api/${c.path}`).set(auth()).send({ ...c.base, [c.kindField]: 'custom_image' });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal(created.body.data[c.kindField], c.fallback);
      await request(app).delete(`/api/${c.path}/${created.body.data._id}`).set(auth());
    });
  }

  test('image over the size limit -> 400 with the limit in the message', async () => {
    const res = await request(app)
      .post('/api/products').set(auth())
      .field('name', 'Big').field('tagline', 'T').field('category', 'CRM')
      .attach('coverImage', Buffer.alloc(4 * 1024 * 1024 + 10, 1), { filename: 'big.png', contentType: 'image/png' });
    assert.equal(res.status, 400);
    assert.match(res.body.message, /Maximum size is 4 MB/);
    assert.equal((await request(app).get('/api/products/admin/all').set(auth())).body.data.length, 0);
  });
});

describe('line breaks', () => {
  test('multipart text (CRLF line breaks, as browsers send it) is stored with plain \\n', async () => {
    const res = await request(app)
      .post('/api/insights').set(auth())
      .field('title', 'Lines').field('tag', 'AI').field('summary', 'S')
      .field('content', 'line 1\r\nline 2\r\n\r\nline 4');
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.data.content, 'line 1\nline 2\n\nline 4');
    const upd = await request(app).put(`/api/insights/${res.body.data._id}`).set(auth()).field('summary', 'a\r\nb');
    assert.equal(upd.body.data.summary, 'a\nb');
    await request(app).delete(`/api/insights/${res.body.data._id}`).set(auth());
    // 2,000 characters with line breaks must not be refused because CRLF doubled the count
    const msg = ('x'.repeat(99) + '\r\n').repeat(20).trimEnd();
    const c = await request(app).post('/api/contact').send({ name: 'Lines', email: 'lines@example.in', message: msg });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    const saved = (await request(app).get('/api/contact?search=lines@example.in').set(auth())).body.data[0];
    assert.ok(!saved.message.includes('\r'));
    await request(app).delete(`/api/contact/${saved._id}`).set(auth());
  });
});

describe('jobs: deadline', () => {
  test('invalid deadline -> 400; valid is stored; empty string clears it', async () => {
    const base = { title: 'QA', location: 'Remote', description: 'Test' };
    assert.equal((await request(app).post('/api/jobs').set(auth()).send({ ...base, deadline: 'next friday' })).status, 400);
    assert.equal((await request(app).post('/api/jobs').set(auth()).send({ ...base, deadline: { $gt: 1 } })).status, 400);
    const created = await request(app).post('/api/jobs').set(auth()).send({ ...base, deadline: '2030-05-20', salary: '' });
    assert.equal(created.status, 201);
    assert.equal(created.body.data.deadline.slice(0, 10), '2030-05-20');
    assert.equal(created.body.data.salary, '', 'an empty salary stays empty (hidden publicly), no invented value');
    const cleared = await request(app).put(`/api/jobs/${created.body.data._id}`).set(auth()).send({ deadline: '' });
    assert.equal(cleared.body.data.deadline, null);
    await request(app).delete(`/api/jobs/${created.body.data._id}`).set(auth());
  });
});

describe('jobs: deadline day', () => {
  test('applications are accepted on the deadline day itself (IST) and refused after it', async () => {
    const base = { location: 'Remote', description: 'Test' };
    const today = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10); // today's date in IST
    const expired = (await request(app).post('/api/jobs').set(auth()).send({ ...base, title: 'Expired role', deadline: '2020-01-01' })).body.data;
    const lastDay = (await request(app).post('/api/jobs').set(auth()).send({ ...base, title: 'Last day role', deadline: today })).body.data;
    const apply = (jobId) =>
      request(app)
        .post('/api/applications')
        .field('applicantName', 'Deadline Tester').field('email', 'dt@example.in').field('phone', '9876543210').field('jobId', jobId)
        .attach('resume', Buffer.from('%PDF-1.4'), { filename: 'cv.pdf', contentType: 'application/pdf' });
    const start = uploads.testUploadCount();
    assert.equal((await apply(lastDay._id)).status, 201);
    const refused = await apply(expired._id);
    assert.equal(refused.status, 400);
    assert.match(refused.body.message, /no longer accepting applications/);
    assert.equal(uploads.testUploadCount(), start + 1, 'the resume of the refused application must not stay in storage');
    const list = (await request(app).get('/api/applications/admin/all?search=dt@example.in').set(auth())).body.data;
    assert.equal(list.length, 1);
    await request(app).delete(`/api/applications/${list[0]._id}`).set(auth());
    for (const j of [expired, lastDay]) await request(app).delete(`/api/jobs/${j._id}`).set(auth());
  });
});

describe('dashboard numbers', () => {
  test('summary counts match what is in the database', async () => {
    const mk = (path, body) => request(app).post(`/api/${path}`).set(auth()).send(body);
    await mk('products', { name: 'A', tagline: 'T', category: 'CRM' });
    await mk('products', { name: 'B', tagline: 'T', category: 'CRM', isPublished: false });
    await mk('projects', { title: 'W', clientName: 'C', category: 'Web Apps', description: 'D' });
    await mk('insights', { title: 'I', tag: 'AI', summary: 'S', content: 'C', isPublished: false });
    await mk('jobs', { title: 'J1', location: 'L', description: 'D' });
    await mk('jobs', { title: 'J2', location: 'L', description: 'D', status: 'Draft' });
    for (let i = 0; i < 6; i += 1) await request(app).post('/api/contact').send({ name: `Visitor ${i}`, email: `v${i}@example.in`, message: 'Hello there' });
    const list = (await request(app).get('/api/contact').set(auth())).body.data;
    await request(app).patch(`/api/contact/${list[0]._id}`).set(auth()).send({ status: 'Closed' });

    const { summary, recentEnquiries, recentApplications } = (await request(app).get('/api/admin/stats').set(auth())).body.data;
    assert.deepEqual(summary, {
      totalEnquiries: 6, newEnquiries: 5,
      publishedProjects: 1, totalProjects: 1,
      activeJobs: 1,
      totalApplications: 0, newApplications: 0,
      totalProducts: 2, publishedProducts: 1,
      totalInsights: 1, publishedInsights: 0,
    });
    assert.equal(recentEnquiries.length, 5);
    assert.equal(recentEnquiries[0].name, 'Visitor 5');
    assert.deepEqual(recentApplications, []);
  });
});
