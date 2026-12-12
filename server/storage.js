import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import multer from 'multer';
import { TMP_DIR, UPLOAD_DIR } from './db.js';

export const MAX_POSTER_BYTES = 20 * 1024 * 1024; // 20 MB
export const MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB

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

const diskStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, TMP_DIR),
  filename: (req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(8).toString('hex')}.part`)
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

function extFor(file, map) {
  return map.get(file.mimetype) || path.extname(file.originalname || '').toLowerCase() || '.bin';
}

/** Move a temp upload into permanent storage and return its stored filename. */
export function storeUpload(file, movieId, kind) {
  if (kind === 'poster' && file.size > MAX_POSTER_BYTES) {
    removeTemp(file);
    throw new UploadError('Poster image is too large. Please use an image under 20 MB.');
  }
  const ext = extFor(file, kind === 'poster' ? IMAGE_TYPES : VIDEO_TYPES);
  const name = `${movieId}-${kind}-${crypto.randomBytes(6).toString('hex')}${ext}`;
  const target = path.join(UPLOAD_DIR, name);
  try {
    fs.renameSync(file.path, target);
  } catch {
    fs.copyFileSync(file.path, target);
    removeTemp(file);
  }
  return name;
}

export function removeTemp(file) {
  if (!file || !file.path) return;
  try {
    fs.rmSync(file.path, { force: true });
  } catch {
    /* ignore */
  }
}

export function removeTempList(files) {
  if (!files) return;
  Object.values(files).flat().forEach(removeTemp);
}

/** Delete a stored upload by filename (guards against path traversal). */
export function deleteStored(fileName) {
  if (!fileName) return;
  const safe = path.basename(String(fileName));
  if (!safe || safe !== String(fileName)) return;
  try {
    fs.rmSync(path.join(UPLOAD_DIR, safe), { force: true });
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
