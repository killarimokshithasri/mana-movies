import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

// Isolate test storage before the server modules load.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtc-test-'));
process.env.DATA_DIR = dataDir;
process.env.ADMIN_PASSWORD = 'TestAdminPass123';
// Keep the suite deterministic: the bundled sample movies are a first-boot feature.
process.env.SEED_SAMPLES = 'false';

const { createApp } = await import('../server/index.js');

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64'
);
const MP4 = Buffer.alloc(4096, 7);

let server;
let base;
let cookie = '';

test.before(async () => {
  const app = createApp();
  await new Promise((resolve) => {
    // Ephemeral port; the app server itself listens on 0.0.0.0 in production.
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function jsonRequest(pathname, options = {}) {
  return fetch(`${base}${pathname}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {}),
      ...(options.headers || {})
    }
  });
}

test('health endpoint reports ok', async () => {
  const res = await fetch(`${base}/api/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'ok');
  assert.equal(body.ok, true);
  assert.equal(body.service, 'mana-telugu-cinema');
});

test('admin API rejects unauthenticated requests', async () => {
  const res = await fetch(`${base}/api/admin/movies`);
  assert.equal(res.status, 401);
  const post = await fetch(`${base}/api/admin/movies`, { method: 'POST' });
  assert.equal(post.status, 401);
});

test('login rejects a wrong password and accepts the configured one', async () => {
  const bad = await jsonRequest('/api/admin/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'admin', password: 'wrong-password' })
  });
  assert.equal(bad.status, 401);

  const ok = await jsonRequest('/api/admin/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'admin', password: 'TestAdminPass123' })
  });
  assert.equal(ok.status, 200);
  const setCookie = ok.headers.get('set-cookie');
  assert.ok(setCookie && setCookie.includes('mtc_admin='));
  assert.ok(setCookie.includes('HttpOnly'));
  cookie = setCookie.split(';')[0];
});

test('full movie lifecycle: upload, publish, search, stream, edit, delete', async () => {
  // 1. Create a draft with real poster + video uploads.
  const form = new FormData();
  form.append('title', 'Vaataariki Veedu');
  form.append('description', 'A village drama about a young man and his family.');
  form.append('year', '2024');
  form.append('language', 'Telugu');
  form.append('genre', 'Drama');
  form.append('duration', '2h 12m');
  form.append('status', 'draft');
  form.append('poster', new Blob([PNG], { type: 'image/png' }), 'poster.png');
  form.append('video', new Blob([MP4], { type: 'video/mp4' }), 'movie.mp4');

  const created = await fetch(`${base}/api/admin/movies`, {
    method: 'POST',
    headers: { Cookie: cookie },
    body: form
  });
  assert.equal(created.status, 201);
  const createdBody = await created.json();
  const movie = createdBody.movie;
  assert.equal(movie.title, 'Vaataariki Veedu');
  assert.equal(movie.status, 'draft');
  assert.equal(movie.hasPoster, true);
  assert.equal(movie.hasVideo, true);
  assert.ok(movie.posterUrl && movie.videoUrl);

  // 2. Drafts must not appear publicly.
  const publicDrafts = await (await fetch(`${base}/api/movies`)).json();
  assert.equal(publicDrafts.total, 0);
  assert.equal((await fetch(`${base}/api/movies/${movie.id}`)).status, 404);

  // 3. Publish it, then it must be publicly visible and searchable.
  const published = await jsonRequest(`/api/admin/movies/${movie.id}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'published' })
  });
  assert.equal(published.status, 200);
  assert.equal((await published.json()).movie.status, 'published');

  const publicList = await (await fetch(`${base}/api/movies`)).json();
  assert.equal(publicList.total, 1);
  assert.equal(publicList.movies[0].title, 'Vaataariki Veedu');

  const searchHit = await (await fetch(`${base}/api/movies?search=vaataariki`)).json();
  assert.equal(searchHit.total, 1);
  const searchMiss = await (await fetch(`${base}/api/movies?search=zzzznotfound`)).json();
  assert.equal(searchMiss.total, 0);

  // 4. Poster and video are served, and the video supports byte ranges.
  const poster = await fetch(`${base}${movie.posterUrl}`);
  assert.equal(poster.status, 200);
  assert.match(poster.headers.get('content-type'), /image\/png/);
  assert.equal((await poster.arrayBuffer()).byteLength, PNG.length);

  const ranged = await fetch(`${base}${movie.videoUrl}`, { headers: { Range: 'bytes=0-99' } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('content-range'), `bytes 0-99/${MP4.length}`);
  assert.equal((await ranged.arrayBuffer()).byteLength, 100);

  // 5. Editing replaces the title and keeps media.
  const editForm = new FormData();
  editForm.append('title', 'Vaataariki Veedu (Remastered)');
  editForm.append('description', 'Updated description.');
  editForm.append('year', '2025');
  editForm.append('language', 'Telugu');
  editForm.append('status', 'published');
  const edited = await fetch(`${base}/api/admin/movies/${movie.id}`, {
    method: 'PUT',
    headers: { Cookie: cookie },
    body: editForm
  });
  assert.equal(edited.status, 200);
  const editedMovie = (await edited.json()).movie;
  assert.equal(editedMovie.title, 'Vaataariki Veedu (Remastered)');
  assert.equal(editedMovie.year, 2025);
  assert.equal(editedMovie.hasVideo, true);

  // 6. Unpublishing hides it from the public site again.
  await jsonRequest(`/api/admin/movies/${movie.id}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'unpublished' })
  });
  assert.equal((await (await fetch(`${base}/api/movies`)).json()).total, 0);

  // 7. Deleting removes it from admin list, public list and search.
  await jsonRequest(`/api/admin/movies/${movie.id}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'published' })
  });
  const removed = await fetch(`${base}/api/admin/movies/${movie.id}`, {
    method: 'DELETE',
    headers: { Cookie: cookie }
  });
  assert.equal(removed.status, 200);

  const adminList = await (await jsonRequest('/api/admin/movies')).json();
  assert.equal(adminList.total, 0);
  assert.equal((await (await fetch(`${base}/api/movies`)).json()).total, 0);
  assert.equal((await (await fetch(`${base}/api/movies?search=vaataariki`)).json()).total, 0);
  assert.equal((await fetch(`${base}${movie.posterUrl}`)).status, 404);
});

test('saving a video finishes quickly and streams back intact', async () => {
  // A 12 MB video: large enough that a blocking copy or a synchronous database
  // write would be measurable, small enough to keep the test fast.
  const VIDEO = crypto.randomBytes(12 * 1024 * 1024);
  const form = new FormData();
  form.append('title', 'Fast Save Test');
  form.append('status', 'published');
  form.append('video', new Blob([VIDEO], { type: 'video/mp4' }), 'fast.mp4');

  const started = Date.now();
  const created = await fetch(`${base}/api/admin/movies`, {
    method: 'POST',
    headers: { Cookie: cookie },
    body: form
  });
  const elapsed = Date.now() - started;

  assert.equal(created.status, 201);
  const movie = (await created.json()).movie;
  assert.equal(movie.hasVideo, true);
  assert.equal(movie.videoSize, VIDEO.length);
  assert.ok(elapsed < 2000, `saving a 12 MB video took ${elapsed}ms`);

  // The saved file must be complete, seekable and byte-identical.
  const ranged = await fetch(`${base}${movie.videoUrl}`, { headers: { Range: 'bytes=1048576-1048675' } });
  assert.equal(ranged.status, 206);
  assert.equal((await ranged.arrayBuffer()).byteLength, 100);

  const full = Buffer.from(await (await fetch(`${base}${movie.videoUrl}`)).arrayBuffer());
  assert.equal(full.length, VIDEO.length);
  assert.equal(crypto.createHash('sha256').update(full).digest('hex'), crypto.createHash('sha256').update(VIDEO).digest('hex'));

  // No half-written upload parts may be left behind.
  const leftovers = fs.readdirSync(path.join(dataDir, 'uploads')).filter((name) => name.endsWith('.part'));
  assert.deepEqual(leftovers, []);

  await fetch(`${base}/api/admin/movies/${movie.id}`, { method: 'DELETE', headers: { Cookie: cookie } });
});

test('upload validation rejects a disallowed file type', async () => {
  const form = new FormData();
  form.append('title', 'Bad Upload');
  form.append('poster', new Blob([Buffer.from('not an image')], { type: 'application/x-msdownload' }), 'evil.exe');
  const res = await fetch(`${base}/api/admin/movies`, {
    method: 'POST',
    headers: { Cookie: cookie },
    body: form
  });
  assert.equal(res.status, 400);
});

test('logout invalidates the session cookie', async () => {
  const res = await jsonRequest('/api/admin/logout', { method: 'POST' });
  assert.equal(res.status, 200);
  const after = await fetch(`${base}/api/admin/session`, { headers: { Cookie: cookie } });
  assert.equal(after.status, 401);
});

test('unrelated id is not a valid movie', async () => {
  const res = await fetch(`${base}/api/movies/${crypto.randomUUID()}`);
  assert.equal(res.status, 404);
});

test('admin username can be changed and used to sign in', async () => {
  const login = await fetch(`${base}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'TestAdminPass123' })
  });
  assert.equal(login.status, 200);
  const sessionCookie = login.headers.get('set-cookie').split(';')[0];

  const change = await fetch(`${base}/api/admin/username`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
    body: JSON.stringify({ currentPassword: 'TestAdminPass123', username: 'mana-movies' })
  });
  assert.equal(change.status, 200);
  assert.equal((await change.json()).username, 'mana-movies');

  const oldName = await fetch(`${base}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'TestAdminPass123' })
  });
  assert.equal(oldName.status, 401);

  const newName = await fetch(`${base}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'mana-movies', password: 'TestAdminPass123' })
  });
  assert.equal(newName.status, 200);

  const wrongPassword = await fetch(`${base}/api/admin/username`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
    body: JSON.stringify({ currentPassword: 'not-the-password', username: 'other-name' })
  });
  assert.equal(wrongPassword.status, 401);
});
