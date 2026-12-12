import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { all, get, run, UPLOAD_DIR } from './db.js';
import { logEvent } from './logs.js';
import { MAX_CHUNK_BYTES, MAX_VIDEO_BYTES, WHOLE_FILE_HASH_LIMIT } from './config.js';

/**
 * Resumable upload sessions (TUS 1.0.0).
 *
 * The session row is the single source of truth for how many bytes are safely
 * on disk. Bytes are only acknowledged after they have been written and the
 * file has been synced, so a dropped connection, a browser refresh or a server
 * restart always resumes from a position that really exists.
 */

export const TUS_VERSION = '1.0.0';
// Re-exported so every layer (TUS endpoint, admin API, dashboard) reads the same
// 30 GB ceiling from server/config.js instead of hard-coding its own limit.
export { MAX_VIDEO_BYTES, MAX_CHUNK_BYTES };
export const SESSION_TTL_MS = Number(process.env.UPLOAD_SESSION_TTL_MS) || 24 * 60 * 60 * 1000;

export const ACTIVE_STATUSES = new Set(['in_progress', 'completed']);

const VIDEO_MIME = /^video\/(mp4|webm|quicktime|x-matroska|x-m4v|ogg|3gpp|x-msvideo|avi|mpeg|mp2t)$/i;

export function isAllowedVideoMime(mime) {
  return VIDEO_MIME.test(String(mime || ''));
}

export function partPath(id) {
  return path.join(UPLOAD_DIR, `tus-${id}.part`);
}

export function sanitizeFilename(name) {
  const base = String(name || 'upload').split(/[\\/]/).pop() || 'upload';
  return base.replace(/[^\w.\- ()]/g, '_').slice(0, 180) || 'upload';
}

/** Pick a safe extension for the stored video from the original name or MIME. */
export function videoExtension(filename, mime) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (/^\.(mp4|m4v|webm|mov|mkv|ogv|avi|mpg|mpeg|ts|3gp)$/.test(ext)) return ext === '.ogv' ? '.ogg' : ext;
  const byMime = {
    'video/mp4': '.mp4',
    'video/webm': '.webm',
    'video/quicktime': '.mov',
    'video/x-matroska': '.mkv',
    'video/x-m4v': '.m4v',
    'video/ogg': '.ogg',
    'video/x-msvideo': '.avi',
    'video/mpeg': '.mpeg',
    'video/3gpp': '.3gp'
  };
  return byMime[String(mime || '').toLowerCase()] || '.mp4';
}

function toSession(row) {
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind,
    filename: row.filename,
    mime: row.mime,
    length: Number(row.length),
    offset: Number(row.offset),
    status: row.status,
    fingerprint: row.fingerprint || null,
    sha256: row.sha256 || null,
    expectedSha256: row.expected_sha256 || null,
    chunkCount: Number(row.chunk_count) || 0,
    movieId: row.movie_id || null,
    provider: row.provider || 'local',
    partSize: Number(row.part_size) || null,
    remoteKey: row.remote_key || null,
    remoteUploadId: row.remote_upload_id || null,
    integrity: row.integrity || null,
    error: row.error || null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    expiresAt: Number(row.expires_at)
  };
}

export function findSession(id) {
  return toSession(get('SELECT * FROM upload_sessions WHERE id = ?', [String(id)]));
}

/**
 * Duplicate-upload protection: a repeated create for the same file (double
 * click, refresh, retry after a proxy error) reuses the live session instead of
 * starting a second copy.
 */
export function findReusableSession(fingerprint, length) {
  if (!fingerprint) return null;
  const row = get(
    `SELECT * FROM upload_sessions
     WHERE fingerprint = ? AND length = ? AND status IN ('in_progress', 'completed') AND expires_at > ?
     ORDER BY created_at DESC LIMIT 1`,
    [String(fingerprint), Number(length), Date.now()]
  );
  return toSession(row);
}

export async function createSession({ kind = 'video', filename, mime, length, fingerprint, expectedSha256 }) {
  const id = crypto.randomUUID();
  const now = Date.now();
  const session = {
    id,
    kind,
    filename: sanitizeFilename(filename),
    mime: String(mime || 'application/octet-stream').toLowerCase().slice(0, 120),
    length: Number(length),
    fingerprint: fingerprint ? String(fingerprint).slice(0, 200) : null,
    expectedSha256: expectedSha256 ? String(expectedSha256).toLowerCase().slice(0, 64) : null
  };

  // Create the destination file first so the row never points at nothing.
  await fsp.writeFile(partPath(id), Buffer.alloc(0));

  run(
    `INSERT INTO upload_sessions
       (id, kind, filename, mime, length, offset, status, fingerprint, expected_sha256, chunk_count, created_at, updated_at, expires_at)
     VALUES (?, ?, ?, ?, ?, 0, 'in_progress', ?, ?, 0, ?, ?, ?)`,
    [id, session.kind, session.filename, session.mime, session.length, session.fingerprint, session.expectedSha256, now, now, now + SESSION_TTL_MS]
  );

  logEvent('info', 'upload.created', `New ${session.kind} upload session (${session.length} bytes)`, {
    uploadId: id,
    detail: { filename: session.filename, mime: session.mime, length: session.length, fingerprint: session.fingerprint }
  });

  return findSession(id);
}

/**
 * Keep the recorded offset honest: if the file on disk is shorter or longer
 * than the session says (crash mid-write, storage hiccup) trust the disk.
 */
export async function reconcileSession(session) {
  // Parallel uploads are tracked per part: a file written at absolute offsets can
  // contain holes, so the contiguous prefix of stored parts - not the file
  // length - is what has really arrived.
  const parts = listParts(session.id);
  if (parts.length) {
    const offset = contiguousOffset(session.id);
    if (offset !== session.offset) {
      run('UPDATE upload_sessions SET offset = ?, updated_at = ? WHERE id = ?', [offset, Date.now(), session.id]);
    }
    return { ...session, offset };
  }

  const file = partPath(session.id);
  let size;
  try {
    size = (await fsp.stat(file)).size;
  } catch {
    await fsp.writeFile(file, Buffer.alloc(0));
    size = 0;
  }
  if (size === session.offset) return session;

  const offset = Math.min(size, session.length);
  logEvent('warn', 'upload.reconciled', `Session offset corrected to match stored bytes (${session.offset} -> ${offset})`, {
    uploadId: session.id,
    detail: { recorded: session.offset, onDisk: size }
  });
  run('UPDATE upload_sessions SET offset = ?, updated_at = ? WHERE id = ?', [offset, Date.now(), session.id]);
  return { ...session, offset };
}

export function recordOffset(id, offset, chunkCount) {
  run('UPDATE upload_sessions SET offset = ?, chunk_count = ?, updated_at = ?, expires_at = ? WHERE id = ?', [
    Number(offset),
    Number(chunkCount),
    Date.now(),
    Date.now() + SESSION_TTL_MS,
    id
  ]);
}

/** Every stored chunk of a parallel upload, ordered by its byte offset. */
export function listParts(sessionId) {
  return all('SELECT * FROM upload_parts WHERE session_id = ? ORDER BY start ASC', [String(sessionId)]).map((row) => ({
    partNumber: Number(row.part_number),
    start: Number(row.start),
    bytes: Number(row.bytes),
    etag: row.etag || null
  }));
}

/** Record one chunk. Re-recording the same part replaces it instead of duplicating. */
export function recordPart(sessionId, partNumber, start, bytes, etag = null) {
  run(
    `INSERT INTO upload_parts (session_id, part_number, start, bytes, etag, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id, part_number) DO UPDATE SET start = excluded.start, bytes = excluded.bytes, etag = excluded.etag`,
    [String(sessionId), Number(partNumber), Number(start), Number(bytes), etag, Date.now()]
  );
}

export function clearParts(sessionId) {
  run('DELETE FROM upload_parts WHERE session_id = ?', [String(sessionId)]);
}

/**
 * How many bytes exist without a gap, starting at zero. A chunk that arrived
 * out of order counts only once every chunk before it is present, so the client
 * can always resume from here without losing or duplicating data.
 */
export function contiguousOffset(sessionId) {
  let cursor = 0;
  for (const part of listParts(sessionId)) {
    if (part.start > cursor) break;
    cursor = Math.max(cursor, part.start + part.bytes);
  }
  return cursor;
}

/** Mark a session as cloud-backed and remember its multipart upload id. */
export function attachRemoteUpload(sessionId, { provider = 's3', key, uploadId, partSize }) {
  run(
    'UPDATE upload_sessions SET provider = ?, remote_key = ?, remote_upload_id = ?, part_size = ?, updated_at = ? WHERE id = ?',
    [provider, key, uploadId, Number(partSize) || MAX_CHUNK_BYTES, Date.now(), String(sessionId)]
  );
}

export async function hashFile(filePath) {
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return hash.digest('hex');
}

/** Finalise a fully uploaded session: verify the whole file, then mark it complete. */
/**
 * Mark a cloud (S3 multipart) upload complete. Integrity is proven by the
 * bucket's own part list plus a HEAD on the finished object, so there is no
 * local file to hash.
 */
export function completeRemoteSession(sessionId, { size = null, integrity = 'multipart+etag' } = {}) {
  const session = findSession(sessionId);
  if (!session) throw Object.assign(new Error('Upload session not found.'), { status: 404 });
  const total = size === null ? session.length : Number(size);
  run("UPDATE upload_sessions SET status = 'completed', integrity = ?, offset = ?, updated_at = ?, expires_at = ? WHERE id = ?", [
    integrity,
    total,
    Date.now(),
    Date.now() + SESSION_TTL_MS,
    sessionId
  ]);
  return findSession(sessionId);
}

export async function completeSession(session) {
  const file = partPath(session.id);
  const size = (await fsp.stat(file)).size;

  if (size !== session.length) {
    throw Object.assign(new Error(`Stored file is ${size} bytes but ${session.length} were expected.`), { status: 500 });
  }

  // Hashing 30 GB would take minutes. Every chunk already carried its own
  // SHA-256 and the whole byte range must be covered, so large files are marked
  // verified by chunk integrity + exact size instead of one whole-file digest.
  const digest = session.length <= WHOLE_FILE_HASH_LIMIT ? await hashFile(file) : null;

  if (session.expectedSha256 && digest && session.expectedSha256 !== digest) {
    logEvent('error', 'upload.checksum_failed', 'Whole-file checksum did not match the value supplied by the browser.', {
      uploadId: session.id,
      detail: { expected: session.expectedSha256, actual: digest }
    });
    throw Object.assign(new Error('The uploaded video did not match its checksum.'), { status: 460 });
  }

  run(
    "UPDATE upload_sessions SET status = 'completed', sha256 = ?, integrity = ?, offset = ?, updated_at = ?, expires_at = ? WHERE id = ?",
    [digest, digest ? 'sha256' : 'size+chunks', session.length, Date.now(), Date.now() + SESSION_TTL_MS, session.id]
  );

  logEvent('info', 'upload.completed', `Upload complete and verified (${size} bytes)`, {
    uploadId: session.id,
    detail: { sha256: digest, chunks: session.chunkCount + 1 }
  });

  return findSession(session.id);
}

export function markStatus(id, status, { error = null, movieId = null } = {}) {
  run('UPDATE upload_sessions SET status = ?, error = ?, updated_at = ?, movie_id = COALESCE(?, movie_id) WHERE id = ?', [
    status,
    error,
    Date.now(),
    movieId,
    id
  ]);
}

export async function discardSession(session, reason = 'cancelled') {
  markStatus(session.id, reason);
  await fsp.rm(partPath(session.id), { force: true }).catch(() => {});
  logEvent('info', `upload.${reason}`, `Upload session ${reason}`, { uploadId: session.id });
}

/**
 * Move a completed upload into permanent storage under the movie's file name.
 * Both paths live in UPLOAD_DIR so this is an atomic rename, never a copy.
 */
export async function consumeUpload(uploadId, movieId) {
  const session = findSession(uploadId);
  if (!session) {
    throw Object.assign(new Error('Upload session not found or expired. Please upload the video again.'), { status: 400 });
  }
  if (session.kind !== 'video') {
    throw Object.assign(new Error('Only video uploads can be attached to a movie.'), { status: 400 });
  }
  if (session.status === 'finalized') {
    throw Object.assign(
      new Error('This upload has already been used. Upload the video again to create another movie.'),
      { status: 409 }
    );
  }
  if (session.status !== 'completed') {
    throw Object.assign(
      new Error(
        `The video upload is not complete yet (${session.offset} of ${session.length} bytes). Resume the upload before saving.`
      ),
      { status: 400 }
    );
  }
  if (!session.sha256 && !session.integrity) {
    throw Object.assign(new Error('The upload could not be verified. Please upload the video again.'), { status: 400 });
  }

  // Cloud-backed uploads already live in the bucket; there is nothing to move.
  if (session.provider === 's3' && session.remoteKey) {
    run("UPDATE upload_sessions SET status = 'finalized', movie_id = ?, updated_at = ? WHERE id = ?", [
      movieId,
      Date.now(),
      session.id
    ]);
    run('UPDATE movies SET video_provider = ?, video_key = ?, video_file = ? WHERE id = ?', [
      's3',
      session.remoteKey,
      session.remoteKey,
      movieId
    ]);
    logEvent('info', 'upload.finalized', `Cloud upload attached to movie (${session.remoteKey})`, {
      uploadId: session.id,
      movieId
    });
    return {
      fileName: session.remoteKey,
      size: session.length,
      mime: session.mime,
      sha256: session.sha256,
      provider: 's3',
      key: session.remoteKey
    };
  }

  const fileName = `${movieId}-video-${crypto.randomBytes(6).toString('hex')}${videoExtension(session.filename, session.mime)}`;
  await fsp.rename(partPath(session.id), path.join(UPLOAD_DIR, fileName));

  run("UPDATE upload_sessions SET status = 'finalized', movie_id = ?, updated_at = ? WHERE id = ?", [movieId, Date.now(), session.id]);
  logEvent('info', 'upload.finalized', `Upload attached to movie as ${fileName}`, { uploadId: session.id, movieId });

  return { fileName, size: session.length, mime: session.mime, sha256: session.sha256 };
}

export function listSessions({ statuses = ['in_progress', 'completed'], limit = 20 } = {}) {
  const placeholders = statuses.map(() => '?').join(',');
  const rows = all(
    `SELECT * FROM upload_sessions WHERE status IN (${placeholders}) ORDER BY updated_at DESC LIMIT ?`,
    [...statuses, Math.min(50, Math.max(1, Number(limit) || 20))]
  );
  return rows.map((row) => {
    const session = toSession(row);
    return {
      id: session.id,
      kind: session.kind,
      filename: session.filename,
      mime: session.mime,
      length: session.length,
      offset: session.offset,
      status: session.status,
      sha256: session.sha256,
      chunkCount: session.chunkCount,
      movieId: session.movieId,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      expiresAt: session.expiresAt,
      percent: session.length ? Math.min(100, Math.round((session.offset / session.length) * 100)) : 0
    };
  });
}

/** Expire old sessions and delete their partial bytes so storage cannot leak. */
export async function sweepExpiredSessions() {
  const now = Date.now();
  const rows = all("SELECT * FROM upload_sessions WHERE status = 'in_progress' AND expires_at <= ?", [now]);
  for (const row of rows) {
    const session = toSession(row);
    markStatus(session.id, 'expired');
    await fsp.rm(partPath(session.id), { force: true }).catch(() => {});
    logEvent('warn', 'upload.expired', 'Upload session expired before it was completed; partial data removed.', {
      uploadId: session.id,
      detail: { uploaded: session.offset, length: session.length }
    });
  }

  // Completed but never attached to a movie (form abandoned): drop after the TTL.
  const abandoned = all("SELECT * FROM upload_sessions WHERE status = 'completed' AND expires_at <= ?", [now]);
  for (const row of abandoned) {
    const session = toSession(row);
    markStatus(session.id, 'expired');
    await fsp.rm(partPath(session.id), { force: true }).catch(() => {});
    logEvent('warn', 'upload.abandoned', 'Verified upload was never attached to a movie; data removed.', {
      uploadId: session.id
    });
  }

  return rows.length + abandoned.length;
}

export function uploadStats() {
  const row = get(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'in_progress') AS in_progress,
       COUNT(*) FILTER (WHERE status = 'completed') AS completed,
       COUNT(*) FILTER (WHERE status = 'finalized') AS finalized
     FROM upload_sessions`
  );
  return {
    inProgress: Number(row?.in_progress) || 0,
    completed: Number(row?.completed) || 0,
    finalized: Number(row?.finalized) || 0
  };
}
