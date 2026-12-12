import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import multer from 'multer';
import { TMP_DIR, UPLOAD_DIR } from './db.js';

export const MAX_POSTER_BYTES = 20 * 1024 * 1024; // 20 MB
export const MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB

/** Suffix for an upload that is still being written to disk. */
export const PART_SUFFIX = '.part';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const IMAGE_TYPES = new Map([
  ['image/jpeg', '.jpg'],
  ['image/jpg', '.jpg'],
  ['image/png', '.png'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
  ['image/avif', '.avif']
]);

const VIDEO_TYPES = new Map([
  ['video/mp4', '.mp4'],
  ['video/webm', '.webm'],
  ['video/ogg', '.ogg'],
  ['video/quicktime', '.mov'],
  ['video/x-m4v', '.m4v'],
  ['video/mpeg', '.mpeg'],
  ['video/x-matroska', '.mkv']
]);

export class UploadError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/**
 * Uploads are written straight into the permanent uploads directory (as
 * "<id>-<field>-<random>.part") instead of a separate temp directory. That
 * makes finalising a save a single same-directory rename, which is atomic and
 * instant even for a multi-gigabyte video, and it removes the cross-device copy
 * that used to block the server while a video was being saved.
 */
const diskStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    try {
      fs.mkdirSync(UPLOAD_DIR, { recursive: true });
      cb(null, UPLOAD_DIR);
    } catch (err) {
      cb(err);
    }
  },
  filename: (req, file, cb) => {
    const base = UUID_RE.test(String(req.uploadId || '')) ? String(req.uploadId) : crypto.randomUUID();
    cb(null, `${base}-${file.fieldname}-${crypto.randomBytes(6).toString('hex')}${PART_SUFFIX}`);
  }
});

export const upload = multer({
  storage: diskStorage,
  limits: { fileSize: MAX_VIDEO_BYTES, files: 2, fields: 40, fieldSize: 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.fieldname === 'poster') {
      if (!IMAGE_TYPES.has(file.mimetype)) {
        return cb(new UploadError('Poster must be a JPG, PNG, WEBP, GIF or AVIF image.'));
      }
      return cb(null, true);
    }
    if (file.fieldname === 'video') {
      if (!VIDEO_TYPES.has(file.mimetype)) {
        return cb(new UploadError('Video must be MP4, WEBM, OGG, MOV, M4V or MKV.'));
      }
      return cb(null, true);
    }
    return cb(new UploadError(`Unexpected upload field "${file.fieldname}".`));
  }
});

export const uploadFields = upload.fields([
  { name: 'poster', maxCount: 1 },
  { name: 'video', maxCount: 1 }
]);

/**
 * Pick the id that the uploaded file names are built from, before multer runs,
 * so a new movie's files are already named after its final id.
 */
export function assignUploadId(req, res, next) {
  const paramId = typeof req.params?.id === 'string' ? req.params.id : '';
  req.uploadId = UUID_RE.test(paramId) ? paramId : crypto.randomUUID();
  next();
}

function extFor(file, map) {
  return map.get(file.mimetype) || path.extname(file.originalname || '').toLowerCase() || '.bin';
}

/**
 * Move a finished upload into permanent storage and return its stored filename.
 * All filesystem work is asynchronous, so a large video never freezes the
 * server while it is being saved.
 */
export async function storeUpload(file, movieId, kind) {
  if (kind === 'poster' && file.size > MAX_POSTER_BYTES) {
    await removeTemp(file);
    throw new UploadError('Poster image is too large. Please use an image under 20 MB.');
  }
  const ext = extFor(file, kind === 'poster' ? IMAGE_TYPES : VIDEO_TYPES);
  const safeId = UUID_RE.test(String(movieId || '')) ? String(movieId) : crypto.randomUUID();
  const name = `${safeId}-${kind}-${crypto.randomBytes(6).toString('hex')}${ext}`;
  const target = path.join(UPLOAD_DIR, name);

  try {
    await fsp.mkdir(UPLOAD_DIR, { recursive: true });
    // Same directory: a single atomic rename, no data is copied.
    await fsp.rename(file.path, target);
  } catch (err) {
    if (err && err.code === 'EXDEV') {
      // Different filesystem (e.g. a mounted data volume): copy asynchronously
      // on the libuv threadpool instead of blocking the request thread.
      await fsp.copyFile(file.path, target);
      await removeTemp(file);
    } else {
      await removeTemp(file);
      throw err;
    }
  }
  return name;
}

export async function removeTemp(file) {
  if (!file || !file.path) return;
  try {
    await fsp.rm(file.path, { force: true });
  } catch {
    /* ignore */
  }
}

export async function removeTempList(files) {
  if (!files) return;
  await Promise.all(Object.values(files).flat().map((file) => removeTemp(file)));
}

/** Delete a stored upload by filename (guards against path traversal). */
export async function deleteStored(fileName) {
  if (!fileName) return;
  const safe = path.basename(String(fileName));
  if (!safe || safe !== String(fileName)) return;
  try {
    await fsp.rm(path.join(UPLOAD_DIR, safe), { force: true });
  } catch {
    /* ignore */
  }
}

export function storedPath(fileName) {
  const safe = path.basename(String(fileName || ''));
  if (!safe) return null;
  const full = path.join(UPLOAD_DIR, safe);
  return fs.existsSync(full) ? full : null;
}

/** Remove half-written uploads left behind by an interrupted save. */
export async function cleanupStaleParts({ olderThanMs = 6 * 60 * 60 * 1000 } = {}) {
  try {
    const entries = await fsp.readdir(UPLOAD_DIR);
    const now = Date.now();
    await Promise.all(
      entries
        .filter((name) => name.endsWith(PART_SUFFIX))
        .map(async (name) => {
          const full = path.join(UPLOAD_DIR, name);
          try {
            const stat = await fsp.stat(full);
            if (now - stat.mtimeMs > olderThanMs) await fsp.rm(full, { force: true });
          } catch {
            /* ignore */
          }
        })
    );
  } catch {
    /* uploads directory may not exist yet */
  }
}

/** Remove leftover temp files from the previous temp-upload directory. */
export async function cleanupTempDir() {
  try {
    const entries = await fsp.readdir(TMP_DIR);
    await Promise.all(
      entries.map((name) => fsp.rm(path.join(TMP_DIR, name), { force: true }).catch(() => {}))
    );
  } catch {
    /* ignore */
  }
}
