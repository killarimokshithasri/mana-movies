import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

// Isolate storage before the server modules load.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtc-tus-'));
process.env.DATA_DIR = dataDir;
process.env.ADMIN_PASSWORD = 'TestAdminPass123';
process.env.SEED_SAMPLES = 'false';

const { createApp } = await import('../server/index.js');
const { sweepExpiredSessions } = await import('../server/uploads.js');
const { run } = await import('../server/db.js');

const TUS = '1.0.0';
const CHUNK = 256 * 1024;

let server;
let base;
let cookie = '';

function b64(value) {
  return Buffer.from(value, 'utf8').toString('base64');
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sha256Base64(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('base64');
}

function headers(extra = {}) {
  return {
    'Tus-Resumable': TUS,
    ...(cookie ? { Cookie: cookie } : {}),
    ...extra
  };
}

async function createUpload({ length, filename = 'clip.mp4', filetype = 'video/mp4', fingerprint = '' }) {
  const meta = [`filename ${b64(filename)}`, `filetype ${b64(filetype)}`];
  if (fingerprint) meta.push(`fingerprint ${b64(fingerprint)}`);
  const res = await fetch(`${base}/api/admin/uploads`, {
    method: 'POST',
    headers: headers({ 'Upload-Length': String(length), 'Upload-Metadata': meta.join(',') })
  });
  const location = res.headers.get('location');
  return { res, location, id: location ? location.split('/').filter(Boolean).pop() : null };
}

async function patchChunk(id, offset, buffer, { checksum = 'sha256', corrupt = false } = {}) {
  const extra = {
    'Upload-Offset': String(offset),
    'Content-Type': 'application/offset+octet-stream'
  };
  if (checksum) {
    const digest = corrupt
      ? crypto.createHash(checksum).update(Buffer.from('not-the-chunk')).digest('base64')
      : crypto.createHash(checksum).update(buffer).digest('base64');
    extra['Upload-Checksum'] = `${checksum} ${digest}`;
  }
  return fetch(`${base}/api/admin/uploads/${id}`, { method: 'PATCH', headers: headers(extra), body: buffer });
}

async function head(id) {
  return fetch(`${base}/api/admin/uploads/${id}`, { method: 'HEAD', headers: headers() });
}

function movieBody({ title, uploadId, status = 'published' }) {
  const form = new FormData();
  form.append('title', title);
  form.append('description', 'Resumable upload test entry.');
  form.append('year', '2024');
  form.append('language', 'Telugu');
  form.append('status', status);
  if (uploadId) form.append('uploadId', uploadId);
  return form;
}

async function saveMovie({ title, uploadId, status }) {
  return fetch(`${base}/api/admin/movies`, {
    method: 'POST',
    headers: cookie ? { Cookie: cookie } : {},
    body: movieBody({ title, uploadId, status })
  });
}

test.before(async () => {
  const app = createApp();
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;

  const login = await fetch(`${base}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'TestAdminPass123' })
  });
  assert.equal(login.status, 200);
  cookie = String(login.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(cookie.includes('mtc_admin='), 'admin session cookie is required for upload tests');
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('the dashboard upload summary exposes progress, stats and job counts', async () => {
  const res = await fetch(`${base}/api/admin/uploads`, { headers: { cookie } });
  assert.equal(res.status, 200);
  const body = await res.json();

  assert.ok(Array.isArray(body.uploads), 'uploads list is required by the dashboard');
  assert.ok(body.uploadStats && typeof body.uploadStats === 'object', 'uploadStats is required');
  for (const key of ['inProgress', 'completed', 'finalized']) {
    assert.equal(typeof body.uploadStats[key], 'number', `uploadStats.${key} must be a number`);
  }
  assert.ok(body.jobs && typeof body.jobs.pending === 'number', 'jobs.pending is required');
  assert.equal(typeof body.jobs.failed, 'number');
});

test('resumable endpoint rejects unauthenticated callers', async () => {
  const saved = cookie;
  cookie = '';
  const { res } = await createUpload({ length: 1024 });
  cookie = saved;
  assert.equal(res.status, 401);
});

test('chunked upload resumes from the server offset and verifies the checksum', async () => {
  const payload = crypto.randomBytes(CHUNK * 3 + 1024);
  const total = payload.length;
  const { res, id } = await createUpload({ length: total, fingerprint: 'fingerprint-a' });
  assert.equal(res.status, 201);
  assert.ok(id, 'creation returns a Location header with the session id');
  assert.equal(res.headers.get('upload-offset'), '0');

  // First chunk, then simulate a dropped connection: nothing else is sent.
  const first = payload.subarray(0, CHUNK);
  const firstRes = await patchChunk(id, 0, first);
  assert.equal(firstRes.status, 204);
  assert.equal(firstRes.headers.get('upload-offset'), String(CHUNK));

  // A fresh client asks the server where to continue.
  const resumed = await head(id);
  assert.equal(resumed.status, 200);
  const resumeOffset = Number(resumed.headers.get('upload-offset'));
  assert.equal(resumeOffset, CHUNK);

  const second = payload.subarray(resumeOffset, resumeOffset + CHUNK);
  const secondRes = await patchChunk(id, resumeOffset, second);
  assert.equal(secondRes.status, 204);

  const third = payload.subarray(CHUNK * 2);
  const thirdRes = await patchChunk(id, CHUNK * 2, third);
  assert.equal(thirdRes.status, 204);
  assert.equal(thirdRes.headers.get('x-upload-complete'), '1');
  assert.equal(thirdRes.headers.get('upload-offset'), String(total));
  assert.equal(thirdRes.headers.get('x-upload-sha256'), sha256Hex(payload));

  const finalHead = await head(id);
  assert.equal(finalHead.headers.get('x-upload-status'), 'completed');
  assert.equal(Number(finalHead.headers.get('upload-offset')), total);
});

test('a corrupted chunk is rejected and the offset does not advance', async () => {
  const payload = crypto.randomBytes(CHUNK * 2);
  const { id } = await createUpload({ length: payload.length });

  const good = payload.subarray(0, CHUNK);
  assert.equal((await patchChunk(id, 0, good)).status, 204);

  const bad = await patchChunk(id, CHUNK, payload.subarray(CHUNK), { corrupt: true });
  assert.equal(bad.status, 460);

  const after = await head(id);
  assert.equal(Number(after.headers.get('upload-offset')), CHUNK);

  // The same chunk is accepted once its checksum is correct.
  const retried = await patchChunk(id, CHUNK, payload.subarray(CHUNK));
  assert.equal(retried.status, 204);
  assert.equal(retried.headers.get('x-upload-complete'), '1');
});

test('a stale offset is answered with the authoritative offset', async () => {
  const payload = crypto.randomBytes(CHUNK * 2);
  const { id } = await createUpload({ length: payload.length });
  assert.equal((await patchChunk(id, 0, payload.subarray(0, CHUNK))).status, 204);

  const stale = await patchChunk(id, 0, payload.subarray(0, CHUNK));
  assert.equal(stale.status, 409);
  assert.equal(stale.headers.get('upload-offset'), String(CHUNK));
});

test('creating the same upload twice reuses the stored session instead of duplicating', async () => {
  const length = CHUNK;
  const first = await createUpload({ length, fingerprint: 'dedupe-fingerprint' });
  assert.equal(first.res.status, 201);

  const second = await createUpload({ length, fingerprint: 'dedupe-fingerprint' });
  assert.equal(second.res.status, 200);
  assert.equal(second.res.headers.get('x-upload-reused'), '1');
  assert.equal(second.id, first.id);
});

test('saving a movie attaches the verified upload and serves the exact bytes', async () => {
  const payload = crypto.randomBytes(CHUNK + 777);
  const { id } = await createUpload({ length: payload.length, filename: 'sample-clip.mp4' });
  assert.equal((await patchChunk(id, 0, payload.subarray(0, CHUNK))).status, 204);
  const done = await patchChunk(id, CHUNK, payload.subarray(CHUNK));
  assert.equal(done.status, 204);

  const saved = await saveMovie({ title: 'Resume Verified Movie', uploadId: id });
  assert.equal(saved.status, 201);
  const body = await saved.json();
  assert.equal(body.movie.title, 'Resume Verified Movie');
  assert.equal(body.movie.hasVideo, true);
  assert.equal(body.movie.videoSize, payload.length);

  const media = await fetch(`${base}/api/media/video/${body.movie.id}`);
  assert.equal(media.status, 200);
  const stored = Buffer.from(await media.arrayBuffer());
  assert.equal(stored.length, payload.length);
  assert.equal(sha256Base64(stored), sha256Base64(payload));

  // The same upload can never be attached twice.
  const again = await saveMovie({ title: 'Duplicate Attach', uploadId: id });
  assert.equal(again.status, 409);
});

test('a movie cannot be saved with a partially uploaded video', async () => {
  const payload = crypto.randomBytes(CHUNK * 2);
  const { id } = await createUpload({ length: payload.length });
  assert.equal((await patchChunk(id, 0, payload.subarray(0, CHUNK))).status, 204);

  const res = await saveMovie({ title: 'Half Uploaded Movie', uploadId: id });
  assert.equal(res.status, 400);

  const list = await fetch(`${base}/api/admin/movies?limit=100`, { headers: { Cookie: cookie } });
  const data = await list.json();
  assert.equal(
    data.movies.some((movie) => movie.title === 'Half Uploaded Movie'),
    false,
    'no orphan movie row is created for an unfinished upload'
  );
});

test('expired sessions are swept, answer 410 and lose their partial data', async () => {
  const payload = crypto.randomBytes(CHUNK);
  const { id } = await createUpload({ length: payload.length });
  assert.equal((await patchChunk(id, 0, payload.subarray(0, CHUNK / 2))).status, 204);

  run('UPDATE upload_sessions SET expires_at = ? WHERE id = ?', [Date.now() - 1000, id]);
  await sweepExpiredSessions();

  const expired = await head(id);
  assert.equal(expired.status, 410);

  const parts = fs.existsSync(path.join(dataDir, 'uploads'))
    ? fs.readdirSync(path.join(dataDir, 'uploads')).filter((name) => name.includes(id))
    : [];
  assert.deepEqual(parts, [], 'partial chunk files are removed after expiry');
});

test('a cancelled upload can no longer be resumed', async () => {
  const payload = crypto.randomBytes(CHUNK);
  const { id } = await createUpload({ length: payload.length });
  assert.equal((await patchChunk(id, 0, payload.subarray(0, CHUNK))).status, 204);

  const cancelled = await fetch(`${base}/api/admin/uploads/${id}`, { method: 'DELETE', headers: headers() });
  assert.equal(cancelled.status, 204);

  const after = await head(id);
  assert.ok([404, 410].includes(after.status), `cancelled session should be gone, got ${after.status}`);
});
