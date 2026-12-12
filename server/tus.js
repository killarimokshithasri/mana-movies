import express from 'express';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import { requireAuth } from './auth.js';
import { sameOriginGuard } from './csrf.js';
import { logEvent } from './logs.js';
import {
  TUS_VERSION,
  MAX_VIDEO_BYTES,
  MAX_CHUNK_BYTES,
  SESSION_TTL_MS,
  findSession,
  findReusableSession,
  createSession,
  reconcileSession,
  recordOffset,
  completeSession,
  markStatus,
  discardSession,
  partPath,
  isAllowedVideoMime,
  sanitizeFilename,
  recordPart,
  listParts,
  contiguousOffset
} from './uploads.js';
import { PARALLEL_CHUNKS } from './config.js';

/**
 * TUS 1.0.0 resumable upload endpoint for movie videos.
 *
 * Design notes that matter for reliability:
 * - Each PATCH body is buffered, checksum-verified, then written and fsynced
 *   before the new offset is acknowledged. A connection that dies mid-chunk
 *   therefore loses only that chunk; the acknowledged offset is never a lie.
 * - A stale/duplicate offset gets 409 plus the true offset, so a client that
 *   reconnects learns exactly where to continue.
 * - Concurrent PATCHes for one upload get 423 Locked instead of corrupting the
 *   file, and completed uploads answer idempotently.
 * - Duplicate creates for the same file reuse the live session (no second copy).
 */

const router = express.Router();
router.use(sameOriginGuard);

const CHECKSUM_ALGORITHMS = new Set(['sha256', 'sha1', 'md5']);
const activeUploads = new Set();

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function tusHeaders(res) {
  res.setHeader('Tus-Resumable', TUS_VERSION);
  res.setHeader('Tus-Version', TUS_VERSION);
  res.setHeader('Tus-Extension', 'creation,creation-with-upload,termination,checksum,expiration,parallel');
  res.setHeader('Tus-Checksum-Algorithm', 'sha256,sha1,md5');
  res.setHeader('Tus-Max-Size', String(MAX_VIDEO_BYTES));
  // Parallel chunk support: chunks carry absolute offsets and may arrive in any order.
  res.setHeader('X-Upload-Parallel', String(PARALLEL_CHUNKS));
  res.setHeader('X-Upload-Max-Chunk', String(MAX_CHUNK_BYTES));
  res.setHeader('X-Upload-Max-Size', String(MAX_VIDEO_BYTES));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Upload-Offset,Upload-Length,Upload-Expires,Upload-Metadata,Tus-Resumable,Tus-Version,Location,' +
      'X-Upload-Parallel,X-Upload-Max-Chunk,X-Upload-Max-Size,X-Upload-Parts,X-Upload-Received,X-Upload-Complete,X-Part-Duplicate'
  );
}

function expiryHeader(ms) {
  return new Date(ms).toUTCString();
}

function sessionHeaders(res, session) {
  res.setHeader('Upload-Offset', String(session.offset));
  res.setHeader('Upload-Length', String(session.length));
  res.setHeader('Upload-Expires', expiryHeader(session.expiresAt));
  res.setHeader('X-Upload-Status', session.status);
  if (session.sha256) res.setHeader('X-Upload-Sha256', session.sha256);
}

function parseMetadata(header) {
  const out = {};
  if (!header) return out;
  for (const pair of String(header).split(',')) {
    const [rawKey, rawValue] = pair.trim().split(/\s+/);
    const key = String(rawKey || '').trim().toLowerCase();
    if (!key) continue;
    let value = '';
    if (rawValue) {
      try {
        value = Buffer.from(rawValue, 'base64').toString('utf8');
      } catch {
        value = '';
      }
    }
    out[key] = value;
  }
  return out;
}

function parseChecksum(header) {
  if (!header) return null;
  const [rawAlgorithm, rawDigest] = String(header).trim().split(/\s+/);
  const algorithm = String(rawAlgorithm || '').toLowerCase();
  if (!CHECKSUM_ALGORITHMS.has(algorithm) || !rawDigest) {
    throw httpError(400, 'Upload-Checksum must be "<algorithm> <base64 digest>" using sha256, sha1 or md5.');
  }
  let digest;
  try {
    digest = Buffer.from(rawDigest, 'base64');
  } catch {
    throw httpError(400, 'Upload-Checksum digest is not valid base64.');
  }
  if (!digest.length) throw httpError(400, 'Upload-Checksum digest is empty.');
  return { algorithm, digest };
}

/**
 * Read one chunk from the request, verify its checksum, then append it.
 * Returns the number of bytes accepted and the new offset.
 */
async function receiveChunk(req, session, remaining) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > 0) {
    if (declared > remaining) throw httpError(413, 'Chunk is larger than the remaining upload length.');
    if (declared > MAX_CHUNK_BYTES) throw httpError(413, 'Chunk is too large. Send at most 64 MB per request.');
  }

  const parts = [];
  let received = 0;
  for await (const piece of req) {
    received += piece.length;
    if (received > remaining) throw httpError(413, 'Chunk is larger than the remaining upload length.');
    if (received > MAX_CHUNK_BYTES) throw httpError(413, 'Chunk is too large. Send at most 64 MB per request.');
    parts.push(piece);
  }

  const before = session.offset;
  if (received === 0) return { bytes: 0, offset: before };

  const buffer = Buffer.concat(parts, received);
  const checksum = parseChecksum(req.headers['upload-checksum']);

  if (checksum) {
    const actual = crypto.createHash(checksum.algorithm).update(buffer).digest();
    const matches = actual.length === checksum.digest.length && crypto.timingSafeEqual(actual, checksum.digest);
    if (!matches) {
      logEvent('warn', 'chunk.checksum_mismatch', 'A chunk failed checksum verification; it was rejected and the offset kept.', {
        uploadId: session.id,
        detail: { offset: before, bytes: received, algorithm: checksum.algorithm }
      });
      throw httpError(460, 'Chunk checksum mismatch. The chunk was rejected; please retry it.');
    }
  }

  // Nothing is acknowledged until the bytes are durably on disk.
  try {
    const handle = await fsp.open(partPath(session.id), 'a');
    try {
      await handle.writeFile(buffer);
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (err) {
    await fsp.truncate(partPath(session.id), before).catch(() => {});
    logEvent('error', 'chunk.write_failed', `Could not store the chunk: ${err.message}`, {
      uploadId: session.id,
      detail: { offset: before, bytes: received }
    });
    throw httpError(503, 'Temporary storage error. The upload can resume from the last saved chunk.');
  }

  return { bytes: received, offset: before + received };
}

/** Advertise capabilities. */
router.use((req, res, next) => {
  if (req.method !== 'OPTIONS') return next();
  tusHeaders(res);
  res.setHeader('Allow', 'GET, POST, HEAD, PATCH, DELETE, OPTIONS');
  return res.status(204).end();
});

/** Create a resumable upload session. */
router.post('/', requireAuth, async (req, res) => {
  tusHeaders(res);

  if (String(req.headers['tus-resumable'] || '') !== TUS_VERSION) {
    return res.status(412).json({ error: 'Tus-Resumable: 1.0.0 is required.' });
  }

  const length = Number(req.headers['upload-length']);
  if (!Number.isFinite(length) || length <= 0) {
    return res.status(400).json({ error: 'Upload-Length header with the total byte size is required.' });
  }
  if (length > MAX_VIDEO_BYTES) {
    const gb = Math.round((MAX_VIDEO_BYTES / 1024 ** 3) * 10) / 10;
    return res.status(413).json({ error: `Video is larger than the ${gb} GB limit.` });
  }

  const meta = parseMetadata(req.headers['upload-metadata']);
  const kind = (meta.kind || 'video').toLowerCase();
  if (kind !== 'video') {
    return res.status(400).json({ error: 'Only movie videos use the resumable endpoint.' });
  }

  const filename = sanitizeFilename(meta.filename || 'video.mp4');
  const mime = String(meta.filetype || '').toLowerCase();
  if (mime && !isAllowedVideoMime(mime)) {
    return res.status(415).json({ error: 'That file type is not an allowed video format.' });
  }

  const fingerprint = meta.fingerprint ? String(meta.fingerprint).slice(0, 200) : null;
  const expectedSha256 = /^[a-f0-9]{64}$/i.test(meta.checksum || '') ? String(meta.checksum).toLowerCase() : null;

  // Duplicate protection: reuse a live session for the same file.
  const existing = findReusableSession(fingerprint, length);
  if (existing) {
    res.setHeader('Location', `${req.baseUrl}/${existing.id}`);
    sessionHeaders(res, existing);
    res.setHeader('X-Upload-Reused', '1');
    return res.status(200).end();
  }

  const session = await createSession({
    kind,
    filename,
    mime,
    length,
    fingerprint,
    expectedSha256,
    partSize: Number(meta.partsize) || undefined
  });
  res.setHeader('Location', `${req.baseUrl}/${session.id}`);
  sessionHeaders(res, session);

  // creation-with-upload: accept the first bytes in the same request.
  if (String(req.headers['content-type'] || '').toLowerCase().startsWith('application/offset+octet-stream')) {
    activeUploads.add(session.id);
    try {
      const { bytes, offset } = await receiveChunk(req, session, session.length);
      if (bytes > 0) {
        recordOffset(session.id, offset, 1);
        res.setHeader('Upload-Offset', String(offset));
      }
    } finally {
      activeUploads.delete(session.id);
    }
  }

  return res.status(201).end();
});

/** Current offset, so a resumed upload continues instead of restarting. */
router.head('/:id', requireAuth, async (req, res) => {
  tusHeaders(res);
  const session = findSession(req.params.id);
  if (!session) return res.status(404).json({ error: 'Upload session not found.' });

  if (session.status === 'expired' || session.status === 'cancelled' || session.status === 'corrupt') {
    sessionHeaders(res, session);
    return res.status(410).json({ error: 'This upload session has expired. Please start the upload again.' });
  }

  const reconciled = session.status === 'in_progress' ? await reconcileSession(session) : session;
  sessionHeaders(res, reconciled);
  const storedParts = listParts(session.id);
  res.setHeader('X-Upload-Parts', String(storedParts.length));
  res.setHeader('X-Upload-Received', String(storedParts.reduce((total, part) => total + part.bytes, 0)));
  return res.status(200).end();
});

/**
 * Parallel chunk append. Chunks carry an absolute Upload-Offset and a part
 * number, so several can be in flight at once. The handler is deliberately
 * separate from the sequential one above so that path is untouched, and it is
 * idempotent: re-sending a stored part is acknowledged without rewriting it.
 */
router.patch('/:id', requireAuth, async (req, res, next) => {
  const rawPart = req.headers['x-part-number'];
  if (rawPart === undefined) return next();

  tusHeaders(res);
  if (String(req.headers['tus-resumable'] || '') !== TUS_VERSION) {
    return res.status(412).json({ error: 'Tus-Resumable: 1.0.0 is required.' });
  }

  const session = findSession(req.params.id);
  if (!session) return res.status(404).json({ error: 'Upload session not found.' });
  if (session.status === 'expired' || session.status === 'cancelled' || session.status === 'corrupt') {
    return res.status(410).json({ error: 'This upload session has expired. Please start the upload again.' });
  }
  if (session.status === 'finalized') {
    return res.status(409).json({ error: 'This upload is already attached to a movie.' });
  }
  if (session.status === 'completed') {
    sessionHeaders(res, session);
    res.setHeader('X-Upload-Complete', '1');
    return res.status(204).end();
  }

  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.startsWith('application/offset+octet-stream')) {
    return res.status(415).json({ error: 'Content-Type must be application/offset+octet-stream.' });
  }

  const requested = Number(req.headers['upload-offset']);
  const partNumber = Number(rawPart);
  if (!Number.isFinite(requested) || requested < 0) {
    return res.status(400).json({ error: 'Upload-Offset header is required.' });
  }
  if (!Number.isInteger(partNumber) || partNumber < 0) {
    return res.status(400).json({ error: 'X-Part-Number must be a non-negative integer.' });
  }
  if (requested >= session.length) {
    return res.status(409).json({ error: 'Upload-Offset is beyond the end of the file.' });
  }

  const stored = listParts(session.id);
  const duplicate = stored.find((part) => part.partNumber === partNumber && part.start === requested);
  if (duplicate) {
    sessionHeaders(res, { ...session, offset: contiguousOffset(session.id) });
    res.setHeader('X-Part-Duplicate', '1');
    return res.status(204).end();
  }
  if (stored.some((part) => part.start === requested)) {
    return res.status(409).json({ error: 'Another chunk already occupies that byte range.' });
  }

  const limit = Math.min(MAX_CHUNK_BYTES, session.length - requested);
  const chunks = [];
  let received = 0;
  try {
    for await (const piece of req) {
      received += piece.length;
      if (received > limit) throw httpError(413, `Chunk is too large. Send at most ${Math.round(limit / 1048576)} MB for this offset.`);
      chunks.push(piece);
    }
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }

  if (received === 0) {
    sessionHeaders(res, { ...session, offset: contiguousOffset(session.id) });
    return res.status(204).end();
  }

  const buffer = Buffer.concat(chunks, received);
  let checksum = null;
  try {
    checksum = parseChecksum(req.headers['upload-checksum']);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
  if (checksum) {
    const actual = crypto.createHash(checksum.algorithm).update(buffer).digest();
    const matches = actual.length === checksum.digest.length && crypto.timingSafeEqual(actual, checksum.digest);
    if (!matches) {
      logEvent('warn', 'chunk.checksum_mismatch', 'A parallel chunk failed checksum verification and was rejected.', {
        uploadId: session.id,
        detail: { offset: requested, bytes: received }
      });
      return res.status(460).json({ error: 'Chunk checksum mismatch. The chunk was rejected; please retry it.' });
    }
  }

  try {
    const handle = await fsp.open(partPath(session.id), 'r+');
    try {
      await handle.write(buffer, 0, received, requested);
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (err) {
    logEvent('error', 'chunk.write_failed', `Could not store the chunk: ${err.message}`, {
      uploadId: session.id,
      detail: { offset: requested, bytes: received }
    });
    return res.status(503).json({ error: 'Temporary storage error. The upload can resume from the last saved chunk.' });
  }

  recordPart(session.id, partNumber, requested, received, checksum ? checksum.digest.toString('base64') : null);
  const offset = contiguousOffset(session.id);
  recordOffset(session.id, offset, listParts(session.id).length);

  if (offset >= session.length) {
    try {
      const done = await completeSession(findSession(session.id));
      sessionHeaders(res, done);
      res.setHeader('X-Upload-Complete', '1');
      if (done.sha256) res.setHeader('X-Upload-Sha256', done.sha256);
      return res.status(204).end();
    } catch (err) {
      if (Number(err.status) === 460) {
        markStatus(session.id, 'corrupt', { error: err.message });
        await fsp.rm(partPath(session.id), { force: true }).catch(() => {});
        return res.status(460).json({ error: err.message });
      }
      throw err;
    }
  }

  sessionHeaders(res, { ...session, offset });
  return res.status(204).end();
});

/** Append one chunk. */
router.patch('/:id', requireAuth, async (req, res) => {
  tusHeaders(res);

  if (String(req.headers['tus-resumable'] || '') !== TUS_VERSION) {
    return res.status(412).json({ error: 'Tus-Resumable: 1.0.0 is required.' });
  }

  let session = findSession(req.params.id);
  if (!session) return res.status(404).json({ error: 'Upload session not found.' });

  if (session.status === 'expired' || session.status === 'cancelled' || session.status === 'corrupt') {
    sessionHeaders(res, session);
    return res.status(410).json({ error: 'This upload session has expired. Please start the upload again.' });
  }
  if (session.status === 'finalized') {
    return res.status(409).json({ error: 'This upload is already attached to a movie.' });
  }
  if (session.status === 'completed') {
    sessionHeaders(res, session);
    res.setHeader('X-Upload-Complete', '1');
    return res.status(204).end();
  }

  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.startsWith('application/offset+octet-stream')) {
    return res.status(415).json({ error: 'Content-Type must be application/offset+octet-stream.' });
  }

  const requested = Number(req.headers['upload-offset']);
  if (!Number.isFinite(requested) || requested < 0) {
    return res.status(400).json({ error: 'Upload-Offset header is required.' });
  }

  if (activeUploads.has(session.id)) {
    sessionHeaders(res, session);
    res.setHeader('Retry-After', '2');
    return res.status(423).end();
  }

  activeUploads.add(session.id);
  try {
    session = await reconcileSession(session);

    if (requested !== session.offset) {
      // Tell the client exactly where to continue; nothing is lost.
      sessionHeaders(res, session);
      return res.status(409).end();
    }

    const remaining = session.length - session.offset;
    const { bytes, offset } = await receiveChunk(req, session, remaining);

    if (bytes === 0) {
      sessionHeaders(res, session);
      return res.status(204).end();
    }

    recordOffset(session.id, offset, session.chunkCount + 1);
    const updated = { ...session, offset, chunkCount: session.chunkCount + 1 };

    if (offset >= session.length) {
      try {
        const done = await completeSession(updated);
        res.setHeader('Upload-Offset', String(done.length));
        res.setHeader('Upload-Expires', expiryHeader(done.expiresAt));
        res.setHeader('X-Upload-Status', 'completed');
        res.setHeader('X-Upload-Complete', '1');
        if (done.sha256) res.setHeader('X-Upload-Sha256', done.sha256);
        return res.status(204).end();
      } catch (err) {
        if (Number(err.status) === 460) {
          markStatus(session.id, 'corrupt', { error: err.message });
          await fsp.rm(partPath(session.id), { force: true }).catch(() => {});
          return res.status(460).json({ error: err.message });
        }
        throw err;
      }
    }

    sessionHeaders(res, { ...updated, expiresAt: Date.now() + SESSION_TTL_MS });
    return res.status(204).end();
  } finally {
    activeUploads.delete(session.id);
  }
});

/** Extend a live session so a long pause does not force a restart. */
router.post('/:id/refresh', requireAuth, async (req, res) => {
  const session = findSession(req.params.id);
  if (!session) return res.status(404).json({ error: 'Upload session not found.' });

  if (session.status === 'expired' || session.status === 'cancelled' || session.status === 'corrupt') {
    return res.status(410).json({ error: 'This upload session has expired. Please start the upload again.' });
  }
  if (session.status === 'finalized') {
    return res.status(409).json({ error: 'This upload is already attached to a movie.' });
  }

  const expiresAt = Date.now() + SESSION_TTL_MS;
  const { run } = await import('./db.js');
  run('UPDATE upload_sessions SET expires_at = ?, updated_at = ? WHERE id = ?', [expiresAt, Date.now(), session.id]);

  res.setHeader('Cache-Control', 'no-store');
  return res.json({
    id: session.id,
    location: `${req.baseUrl}/${session.id}`,
    offset: session.offset,
    length: session.length,
    status: session.status,
    expiresAt
  });
});

/** Cancel an upload and remove its partial data. */
router.delete('/:id', requireAuth, async (req, res) => {
  const session = findSession(req.params.id);
  if (!session) return res.status(404).json({ error: 'Upload session not found.' });
  if (session.status === 'finalized') {
    return res.status(409).json({ error: 'This upload belongs to a movie. Delete the movie instead.' });
  }
  await discardSession(session, 'cancelled');
  return res.status(204).end();
});

export default router;
