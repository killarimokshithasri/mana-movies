import express from 'express';
import { assignUploadId, deleteStored, removeTempList, storeUpload, UploadError } from '../storage.js';
import { uploadFields } from '../storage.js';
import {
  buildLogoutCookie,
  buildSessionCookie,
  checkPassword,
  clearLoginFailures,
  createSession,
  currentSession,
  destroyOtherSessions,
  destroySession,
  getAdminUsername,
  isDefaultPasswordActive,
  loginRateLimited,
  recordLoginFailure,
  requireAuth,
  SESSION_COOKIE,
  setAdminUsername,
  updatePassword
} from '../auth.js';
import {
  createMovie,
  deleteMovieRow,
  findById,
  isStatus,
  listAdmin,
  serialize,
  stats,
  STATUSES,
  updateMovie
} from '../movies.js';
import { consumeUpload, listSessions, uploadStats } from '../uploads.js';
import { listLogs } from '../logs.js';
import { enqueue, jobStats } from '../jobs.js';

const router = express.Router();

const MAX_YEAR = 2100;
const MIN_YEAR = 1900;

function cleanString(value, maxLength) {
  return String(value ?? '').trim().slice(0, maxLength);
}

function readFields(body) {
  const title = cleanString(body.title, 160);
  const description = cleanString(body.description, 4000);
  const language = cleanString(body.language, 60) || 'Telugu';
  const genre = cleanString(body.genre, 120);
  const director = cleanString(body.director, 160);
  const castList = cleanString(body.cast, 400);
  const duration = cleanString(body.duration, 40);
  const status = cleanString(body.status, 20) || 'draft';

  let releaseYear = null;
  const rawYear = cleanString(body.year, 8);
  if (rawYear) {
    const parsed = Number.parseInt(rawYear, 10);
    if (!Number.isFinite(parsed) || parsed < MIN_YEAR || parsed > MAX_YEAR) {
      throw new UploadError(`Release year must be a number between ${MIN_YEAR} and ${MAX_YEAR}.`);
    }
    releaseYear = parsed;
  }

  if (!title) throw new UploadError('Movie title is required.');
  if (!isStatus(status)) throw new UploadError(`Status must be one of: ${STATUSES.join(', ')}.`);

  return {
    title,
    description,
    release_year: releaseYear,
    language,
    genre,
    director,
    cast_list: castList,
    duration,
    status
  };
}

function pickFile(files, field) {
  return files && files[field] && files[field][0] ? files[field][0] : null;
}

function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || 'unknown';
}

/* ------------------------------- auth ------------------------------- */

router.post('/login', (req, res) => {
  const ip = clientIp(req);
  if (loginRateLimited(ip)) {
    return res.status(429).json({ error: 'Too many failed attempts. Please wait a few minutes and try again.' });
  }

  const username = cleanString(req.body?.username, 80);
  const password = String(req.body?.password ?? '');

  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required.' });
  }

  if (username !== getAdminUsername() || !checkPassword(password)) {
    recordLoginFailure(ip);
    return res.status(401).json({ error: 'Invalid username or password.' });
  }

  clearLoginFailures(ip);
  const session = createSession(username);
  res.setHeader('Set-Cookie', buildSessionCookie(session.token, req));
  return res.json({
    username,
    expiresAt: session.expiresAt,
    usingDefaultPassword: isDefaultPasswordActive()
  });
});

router.post('/logout', (req, res) => {
  const session = currentSession(req);
  if (session) destroySession(session.token);
  res.setHeader('Set-Cookie', buildLogoutCookie(req));
  res.json({ ok: true });
});

router.get('/session', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    username: req.admin.username,
    expiresAt: req.admin.expiresAt,
    usingDefaultPassword: isDefaultPasswordActive()
  });
});

router.post('/password', requireAuth, (req, res) => {
  const currentPassword = String(req.body?.currentPassword ?? '');
  const newPassword = String(req.body?.newPassword ?? '');

  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: 'Current and new password are required.' });
  }
  if (!checkPassword(currentPassword)) {
    return res.status(401).json({ error: 'Current password is incorrect.' });
  }
  if (newPassword.length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters.' });
  }
  if (newPassword.length > 200) {
    return res.status(400).json({ error: 'New password is too long.' });
  }

  updatePassword(newPassword);
  destroyOtherSessions(req.admin.token);
  return res.json({ ok: true, usingDefaultPassword: isDefaultPasswordActive() });
});

router.post('/username', requireAuth, (req, res) => {
  const currentPassword = String(req.body?.currentPassword ?? '');
  const username = cleanString(req.body?.username, 80);

  if (!currentPassword || !username) {
    return res.status(400).json({ error: 'Current password and a new username are required.' });
  }
  if (!checkPassword(currentPassword)) {
    return res.status(401).json({ error: 'Current password is incorrect.' });
  }

  try {
    const saved = setAdminUsername(username);
    return res.json({ ok: true, username: saved });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
});

/* ------------------------------- movies ------------------------------- */

router.get('/stats', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ stats: stats() });
});

router.get('/movies', requireAuth, (req, res) => {
  const search = cleanString(req.query.search, 120);
  const status = cleanString(req.query.status, 20) || 'all';
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 24));
  const result = listAdmin({ search, status, page, limit });
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    movies: result.rows.map((row) => serialize(row)),
    total: result.total,
    page: result.page,
    limit: result.limit,
    totalPages: result.totalPages
  });
});

router.get('/movies/:id', requireAuth, (req, res) => {
  const row = findById(req.params.id);
  if (!row) return res.status(404).json({ error: 'Movie not found.' });
  return res.json({ movie: serialize(row) });
});

router.post('/movies', requireAuth, assignUploadId, uploadFields, async (req, res, next) => {
  const files = req.files || {};
  try {
    const fields = readFields(req.body || {});
    // The id is chosen before the upload starts, so the files are already named
    // after the movie and finalising them is a single instant rename.
    const row = createMovie(fields, req.uploadId);

    const poster = pickFile(files, 'poster');
    const video = pickFile(files, 'video');
    const uploadId = cleanString(req.body?.uploadId, 64);
    const patch = {};

    try {
      if (poster) {
        patch.poster_file = await storeUpload(poster, row.id, 'poster');
        patch.poster_mime = poster.mimetype;
      }

      if (uploadId && video) {
        throw new UploadError('Send the video either as a resumable upload or as a direct file, not both.');
      }

      if (uploadId) {
        // Only a fully uploaded, checksum-verified session can be attached, so a
        // half-uploaded video can never be saved as if it were complete.
        const consumed = await consumeUpload(uploadId, row.id);
        patch.video_file = consumed.fileName;
        patch.video_mime = consumed.mime;
        patch.video_size = consumed.size;
        patch.video_sha256 = consumed.sha256;
        patch.video_verified = 1;
      } else if (video) {
        patch.video_file = await storeUpload(video, row.id, 'video');
        patch.video_mime = video.mimetype;
        patch.video_size = video.size;
        patch.video_verified = 0;
      }
    } catch (err) {
      // No orphan draft row when the video could not be attached.
      deleteMovieRow(row.id);
      throw err;
    }

    const saved = Object.keys(patch).length ? updateMovie(row.id, patch) : row;
    if (patch.video_file) {
      enqueue('verify-video', {
        movieId: row.id,
        fileName: patch.video_file,
        expectedSha256: patch.video_sha256 || null,
        size: patch.video_size
      });
    }
    await removeTempList(files);
    return res.status(201).json({ movie: serialize(saved) });
  } catch (err) {
    await removeTempList(files);
    return next(err);
  }
});

router.put('/movies/:id', requireAuth, assignUploadId, uploadFields, async (req, res, next) => {
  const files = req.files || {};
  try {
    const existing = findById(req.params.id);
    if (!existing) {
      await removeTempList(files);
      return res.status(404).json({ error: 'Movie not found.' });
    }

    const fields = readFields({ ...existing, ...(req.body || {}) });
    const poster = pickFile(files, 'poster');
    const video = pickFile(files, 'video');
    const patch = { ...fields };

    if (poster) {
      patch.poster_file = await storeUpload(poster, existing.id, 'poster');
      patch.poster_mime = poster.mimetype;
      if (existing.poster_file) await deleteStored(existing.poster_file);
    } else if (String(req.body?.removePoster || '') === '1' && existing.poster_file) {
      patch.poster_file = null;
      patch.poster_mime = null;
      await deleteStored(existing.poster_file);
    }

    const uploadId = cleanString(req.body?.uploadId, 64);

    if (uploadId && video) {
      await removeTempList(files);
      return res.status(400).json({ error: 'Send the video either as a resumable upload or as a direct file, not both.' });
    }

    if (uploadId) {
      const consumed = await consumeUpload(uploadId, existing.id);
      patch.video_file = consumed.fileName;
      patch.video_mime = consumed.mime;
      patch.video_size = consumed.size;
      patch.video_sha256 = consumed.sha256;
      patch.video_verified = 1;
      if (existing.video_file) await deleteStored(existing.video_file);
    } else if (video) {
      patch.video_file = await storeUpload(video, existing.id, 'video');
      patch.video_mime = video.mimetype;
      patch.video_size = video.size;
      patch.video_verified = 0;
      patch.video_sha256 = null;
      if (existing.video_file) await deleteStored(existing.video_file);
    } else if (String(req.body?.removeVideo || '') === '1' && existing.video_file) {
      patch.video_file = null;
      patch.video_mime = null;
      patch.video_size = null;
      patch.video_sha256 = null;
      patch.video_verified = 0;
      await deleteStored(existing.video_file);
    }

    const saved = updateMovie(existing.id, patch);
    if (patch.video_file && (uploadId || video)) {
      enqueue('verify-video', {
        movieId: existing.id,
        fileName: patch.video_file,
        expectedSha256: patch.video_sha256 || null,
        size: patch.video_size
      });
    }
    await removeTempList(files);
    return res.json({ movie: serialize(saved) });
  } catch (err) {
    await removeTempList(files);
    return next(err);
  }
});

router.patch('/movies/:id/status', requireAuth, (req, res) => {
  const status = cleanString(req.body?.status, 20);
  if (!isStatus(status)) {
    return res.status(400).json({ error: `Status must be one of: ${STATUSES.join(', ')}.` });
  }
  const existing = findById(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Movie not found.' });
  const saved = updateMovie(existing.id, { status });
  return res.json({ movie: serialize(saved) });
});

router.delete('/movies/:id', requireAuth, async (req, res) => {
  const removed = deleteMovieRow(req.params.id);
  if (!removed) return res.status(404).json({ error: 'Movie not found.' });
  if (removed.poster_file) await deleteStored(removed.poster_file);
  if (removed.video_file) await deleteStored(removed.video_file);
  return res.json({ ok: true, id: removed.id, title: removed.title });
});

router.get('/uploads', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ uploads: listSessions({ limit: 20 }), uploadStats: uploadStats(), jobs: jobStats() });
});

router.get('/logs', requireAuth, (req, res) => {
  const limit = Math.min(200, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
  const level = cleanString(req.query.level, 10) || null;
  const uploadId = cleanString(req.query.uploadId, 64) || null;
  res.setHeader('Cache-Control', 'no-store');
  res.json({ logs: listLogs({ limit, level, uploadId }) });
});

export { SESSION_COOKIE };
export default router;
