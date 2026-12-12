import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtc-parallel-'));
process.env.DATA_DIR = dataDir;
process.env.ADMIN_PASSWORD = 'TestAdminPass123';
process.env.SEED_SAMPLES = 'false';

const { createApp } = await import('../server/index.js');
const { MAX_VIDEO_BYTES } = await import('../server/config.js');

const TUS = '1.0.0';
const CHUNK = 128 * 1024;
const GB = 1024 ** 3;

let server;
let base;
let cookie = '';

function b64(value) {
  return Buffer.from(value, 'utf8').toString('base64');
}

function headers(extra = {}) {
  return { 'Tus-Resumable': TUS, ...(cookie ? { Cookie: cookie } : {}), ...extra };
}

async function createUpload({ length, filename = 'feature.mp4', filetype = 'video/mp4' }) {
  const metadata = [`kind ${b64('video')}`, `filename ${b64(filename)}`, `filetype ${b64(filetype)}`].join(',');
  const res = await fetch(`${base}/api/admin/uploads`, {
    method: 'POST',
    headers: headers({ 'Upload-Length': String(length), 'Upload-Metadata': metadata })
  });
  const location = res.headers.get('location');
  return { res, id: location ? location.split('/').filter(Boolean).pop() : null };
}

function sendPart(id, { partNumber, offset, buffer }) {
  const digest = crypto.createHash('sha256').update(buffer).digest('base64');
  return fetch(`${base}/api/admin/uploads/${id}`, {
    method: 'PATCH',
    headers: headers({
      'Upload-Offset': String(offset),
      'X-Part-Number': String(partNumber),
      'Upload-Checksum': `sha256 ${digest}`,
      'Content-Type': 'application/offset+octet-stream'
    }),
    body: buffer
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
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('a 30 GB video is accepted and anything larger is rejected', async () => {
  assert.equal(MAX_VIDEO_BYTES, 30 * GB, 'server limit must stay at 30 GB');

  const accepted = await createUpload({ length: 30 * GB });
  assert.equal(accepted.res.status, 201, 'a 30 GB upload session must be allowed');
  assert.ok(accepted.id, 'the session id is returned');

  const rejected = await createUpload({ length: 30 * GB + 1 });
  assert.equal(rejected.res.status, 413, 'files above 30 GB must be refused');
});

test('out-of-order parallel chunks assemble into the exact file', async () => {
  const total = CHUNK * 3;
  const payload = crypto.randomBytes(total);
  const { res, id } = await createUpload({ length: total });
  assert.equal(res.status, 201);
  assert.ok(id);

  const parts = [
    { partNumber: 1, offset: 0, buffer: payload.subarray(0, CHUNK) },
    { partNumber: 2, offset: CHUNK, buffer: payload.subarray(CHUNK, CHUNK * 2) },
    { partNumber: 3, offset: CHUNK * 2, buffer: payload.subarray(CHUNK * 2, total) }
  ];

  // Finish the last part first: a parallel uploader does not send in order.
  const last = await sendPart(id, parts[2]);
  assert.equal(last.status, 204);
  assert.notEqual(last.headers.get('upload-offset'), String(total), 'a gap keeps the contiguous offset behind');

  // A repeated part must be de-duplicated instead of written twice.
  const duplicate = await sendPart(id, parts[2]);
  assert.equal(duplicate.status, 204);
  assert.equal(duplicate.headers.get('x-part-duplicate'), '1');

  const first = await sendPart(id, parts[0]);
  assert.equal(first.status, 204);
  const middle = await sendPart(id, parts[1]);
  assert.equal(middle.status, 204);
  assert.equal(middle.headers.get('x-upload-complete'), '1', 'the final chunk seals the upload');
  assert.equal(middle.headers.get('upload-offset'), String(total));

  const head = await fetch(`${base}/api/admin/uploads/${id}`, { method: 'HEAD', headers: headers() });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('upload-offset'), String(total));
  assert.equal(head.headers.get('x-upload-parts'), '3');

  const form = new FormData();
  form.append('title', 'Parallel Chunk Movie');
  form.append('status', 'published');
  form.append('uploadId', id);
  const saved = await fetch(`${base}/api/admin/movies`, {
    method: 'POST',
    headers: { Cookie: cookie },
    body: form
  });
  assert.equal(saved.status, 201);
  const movie = (await saved.json()).movie;
  assert.ok(movie.videoUrl, 'the stored video is attached to the movie');

  const stream = await fetch(`${base}${movie.videoUrl}`);
  assert.equal(stream.status, 200);
  const stored = Buffer.from(await stream.arrayBuffer());
  assert.equal(stored.length, total);
  assert.equal(crypto.createHash('sha256').update(stored).digest('hex'), crypto.createHash('sha256').update(payload).digest('hex'));

  // Range requests must serve a partial body so playback starts immediately.
  const ranged = await fetch(`${base}${movie.videoUrl}`, { headers: { Range: 'bytes=1000-1999' } });
  assert.equal(ranged.status, 206, 'Range requests must answer 206 Partial Content');
  assert.match(String(ranged.headers.get('content-range')), /^bytes 1000-1999\//);
  const slice = Buffer.from(await ranged.arrayBuffer());
  assert.equal(slice.length, 1000);
  assert.deepEqual(slice, payload.subarray(1000, 2000));
});

test('a disallowed container is refused before any bytes are stored', async () => {
  const { res } = await createUpload({ length: CHUNK, filename: 'clip.exe', filetype: 'application/x-msdownload' });
  assert.equal(res.status, 415);
});
