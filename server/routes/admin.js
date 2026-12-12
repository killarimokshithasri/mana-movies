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
import { consumeUpload, listSessions, uploadStats, attachRemoteUpload, completeRemoteSession, findSession, discardSession, isAllowedVideoMime, createSession as createUploadSession } from '../uploads.js';
import { listLogs, logEvent } from '../logs.js';
import { enqueue, jobStats } from '../jobs.js';
import { PARALLEL_CHUNKS, S3_PART_BYTES, isCloudStorageConfigured, storageInfo } from '../config.js';
import * as cloud from '../s3.js';

const router = express.Router();

/**
 * Delete a movie's video wherever it actually lives: a cloud object when the
 * movie is cloud-backed, otherwise the local file. Failures are logged but never
 * block removing the row.
 */
async function removeVideoObject(row) {
  if (!row) return;
  if (row.video_provider === 's3' && row.video_key) {
    if (cloud.isConfigured()) await cloud.deleteObject(row.video_key).catch(() => {});
    return;
  }
  if (row.video_file) await deleteStored(row.video_file);
}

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
      if (existing.video_file || existing.video_key) await removeVideoObject(existing);
    } else if (video) {
      patch.video_file = await storeUpload(video, existing.id, 'video');
      patch.video_mime = video.mimetype;
      patch.video_size = video.size;
      patch.video_verified = 0;
      patch.video_sha256 = null;
      if (existing.video_file || existing.video_key) await removeVideoObject(existing);
    } else if (String(req.body?.removeVideo || '') === '1' && existing.video_file) {
      patch.video_file = null;
      patch.video_mime = null;
      patch.video_size = null;
      patch.video_sha256 = null;
      patch.video_verified = 0;
      await removeVideoObject(existing);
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
  await removeVideoObject(removed);
  return res.json({ ok: true, id: removed.id, title: removed.title });
});

/** Real limits for the dashboard: 30 GB ceiling, chunk size, parallel slots. */
router.get('/storage', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ storage: storageInfo() });
});

/**
 * Start a cloud (S3-compatible) multipart upload. The browser then PUTs each
 * part straight to the bucket with a presigned URL, so no video byte passes
 * through this container and files far larger than the container disk work.
 */
router.post('/storage/sessions', requireAuth, async (req, res, next) => {
  try {
    if (!isCloudStorageConfigured()) {
      return res.status(400).json({
        error:
          'Cloud storage is not configured yet. Add S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY in Settings, then retry.'
      });
    }
    const filename = cleanString(req.body?.filename, 200) || 'video.mp4';
    const mime = String(req.body?.filetype || '').toLowerCase().slice(0, 120);
    const length = Number(req.body?.length);
    if (!Number.isFinite(length) || length <= 0) {
      return res.status(400).json({ error: 'A positive file length is required.' });
    }
    if (mime && !isAllowedVideoMime(mime)) {
      return res.status(415).json({ error: 'That file type is not an allowed video format.' });
    }
    if (length > storageInfo().maxVideoBytes) {
      return res.status(413).json({ error: `Video is larger than the ${Math.round(storageInfo().maxVideoBytes / 1024 ** 3)} GB limit.` });
    }

    const session = await createUploadSession({
      kind: 'video',
      filename,
      mime,
      length,
      fingerprint: cleanString(req.body?.fingerprint, 200) || null,
      expectedSha256: null,
      partSize: S3_PART_BYTES
    });
    const key = cloud.objectKey(session.id, filename);
    const remoteUploadId = await cloud.createMultipartUpload(key, mime || 'application/octet-stream');
    attachRemoteUpload(session.id, { provider: 's3', key, uploadId: remoteUploadId, partSize: S3_PART_BYTES });

    logEvent('info', 'upload.cloud_started', `Cloud multipart upload started for ${filename}`, {
      uploadId: session.id,
      detail: { key, length }
    });

    return res.status(201).json({
      mode: 's3',
      uploadId: session.id,
      key,
      length,
      partSize: S3_PART_BYTES,
      parallelChunks: PARALLEL_CHUNKS,
      parts: []
    });
  } catch (err) {
    return next(err);
  }
});

/** Which parts the bucket already holds, so a reload resumes instead of restarting. */
router.get('/storage/sessions/:id', requireAuth, async (req, res, next) => {
  try {
    const session = findSession(req.params.id);
    if (!session || session.provider !== 's3') return res.status(404).json({ error: 'Cloud upload session not found.' });
    const parts = session.remoteUploadId ? await cloud.listParts(session.remoteKey, session.remoteUploadId) : [];
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      mode: 's3',
      uploadId: session.id,
      status: session.status,
      length: session.length,
      partSize: session.partSize || S3_PART_BYTES,
      parts: parts.map((part) => ({ partNumber: part.partNumber, bytes: part.size }))
    });
  } catch (err) {
    return next(err);
  }
});

/** Presigned PUT URL for one part, valid for six hours. */
router.post('/storage/sessions/:id/parts', requireAuth, (req, res) => {
  const session = findSession(req.params.id);
  if (!session || session.provider !== 's3') return res.status(404).json({ error: 'Cloud upload session not found.' });
  if (session.status !== 'in_progress') return res.status(409).json({ error: 'This upload is no longer accepting chunks.' });

  const partNumber = Number(req.body?.partNumber);
  if (!Number.isInteger(partNumber) || partNumber < 0) {
    return res.status(400).json({ error: 'partNumber must be a non-negative integer.' });
  }
  const partSize = session.partSize || S3_PART_BYTES;
  const start = partNumber * partSize;
  const bytes = Math.min(partSize, session.length - start);
  if (bytes <= 0) return res.status(400).json({ error: 'partNumber is beyond the end of the file.' });

  return res.json({
    url: cloud.presignPart(session.remoteKey, session.remoteUploadId, partNumber),
    partNumber,
    start,
    bytes
  });
});

/** Complete the multipart upload and prove the object really landed. */
router.post('/storage/sessions/:id/complete', requireAuth, async (req, res, next) => {
  try {
    const session = findSession(req.params.id);
    if (!session || session.provider !== 's3') return res.status(404).json({ error: 'Cloud upload session not found.' });
    if (session.status === 'completed' || session.status === 'finalized') {
      return res.json({ ok: true, uploadId: session.id, key: session.remoteKey, size: session.length, status: session.status });
    }

    const parts = await cloud.listParts(session.remoteKey, session.remoteUploadId);
    const partSize = session.partSize || S3_PART_BYTES;
    const expectedParts = Math.ceil(session.length / partSize);
    const received = parts.reduce((total, part) => total + part.size, 0);
    if (parts.length < expectedParts || received !== session.length) {
      return res.status(400).json({
        error: `The upload is incomplete: ${received} of ${session.length} bytes are stored. Resume the upload before saving.`,
        received,
        expected: session.length
      });
    }

    await cloud.completeMultipartUpload(
      session.remoteKey,
      session.remoteUploadId,
      parts.map((part) => ({ partNumber: part.partNumber, etag: part.etag }))
    );
    const head = await cloud.headObject(session.remoteKey);
    if (head.size !== session.length) {
      return res.status(502).json({ error: `Stored object is ${head.size} bytes but ${session.length} were expected.` });
    }

    completeRemoteSession(session.id, { size: session.length, integrity: 'multipart+etag' });
    logEvent('info', 'upload.cloud_completed', `Cloud upload verified (${head.size} bytes)`, {
      uploadId: session.id,
      detail: { key: session.remoteKey, etag: head.etag }
    });
    return res.json({ ok: true, uploadId: session.id, key: session.remoteKey, size: head.size, etag: head.etag });
  } catch (err) {
    return next(err);
  }
});

router.delete('/storage/sessions/:id', requireAuth, async (req, res) => {
  const session = findSession(req.params.id);
  if (!session || session.provider !== 's3') return res.status(404).json({ error: 'Cloud upload session not found.' });
  if (session.remoteUploadId) await cloud.abortMultipartUpload(session.remoteKey, session.remoteUploadId).catch(() => {});
  discardSession(session.id);
  return res.json({ ok: true });
});

router.get('/uploads', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ uploads: listSessions({ limit: 20 }), uploadStats: uploadStats(), jobs: jobStats(), storage: storageInfo() });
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
