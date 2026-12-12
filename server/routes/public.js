import express from 'express';
import fs from 'node:fs';
import { storedPath } from '../storage.js';
import { listPublished, serialize, findById } from '../movies.js';
import { optionalAuth } from '../auth.js';
import { isCloudStorageConfigured } from '../config.js';
import { objectUrl } from '../s3.js';

const router = express.Router();

router.get('/movies', (req, res) => {
  const search = String(req.query.search || '').trim().slice(0, 120);
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(48, Math.max(1, Number.parseInt(req.query.limit, 10) || 12));

  const result = listPublished({ search, page, limit });
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    movies: result.rows.map((row) => serialize(row, { includeStatus: false })),
    total: result.total,
    page: result.page,
    limit: result.limit,
    totalPages: result.totalPages,
    search
  });
});

router.get('/movies/:id', (req, res) => {
  const row = findById(req.params.id);
  if (!row || row.status !== 'published') {
    return res.status(404).json({ error: 'Movie not found.' });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json({ movie: serialize(row, { includeStatus: false }) });
});

/** Stream stored media with byte-range support so the video player can seek. */
function sendMedia(req, res, { fileName, mime, sizeHint }) {
  const filePath = storedPath(fileName);
  if (!filePath) return res.status(404).json({ error: 'Media file not found.' });

  let size = Number(sizeHint) || 0;
  try {
    size = fs.statSync(filePath).size;
  } catch {
    return res.status(404).json({ error: 'Media file not found.' });
  }

  const headers = {
    'Content-Type': mime || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Content-Disposition': 'inline',
    'X-Content-Type-Options': 'nosniff'
  };

  const range = req.headers.range;
  if (!range) {
    res.writeHead(200, { ...headers, 'Content-Length': size });
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(filePath).pipe(res);
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
  if (!match) {
    res.writeHead(416, { 'Content-Range': `bytes */${size}` });
    return res.end();
  }

  let start = match[1] === '' ? null : Number(match[1]);
  let end = match[2] === '' ? null : Number(match[2]);

  if (start === null && end === null) {
    res.writeHead(416, { 'Content-Range': `bytes */${size}` });
    return res.end();
  }
  if (start === null) {
    start = Math.max(0, size - end);
    end = size - 1;
  } else if (end === null || end >= size) {
    end = size - 1;
  }

  if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= size) {
    res.writeHead(416, { 'Content-Range': `bytes */${size}` });
    return res.end();
  }

  res.writeHead(206, {
    ...headers,
    'Content-Range': `bytes ${start}-${end}/${size}`,
    'Content-Length': end - start + 1
  });
  if (req.method === 'HEAD') return res.end();
  return fs.createReadStream(filePath, { start, end }).pipe(res);
}

router.get('/media/poster/:id', optionalAuth, (req, res) => {
  const row = findById(req.params.id);
  if (!row || !row.poster_file) return res.status(404).json({ error: 'Poster not found.' });
  if (row.status !== 'published' && !req.admin) return res.status(404).json({ error: 'Poster not found.' });
  return sendMedia(req, res, { fileName: row.poster_file, mime: row.poster_mime });
});

router.get('/media/video/:id', optionalAuth, (req, res) => {
  const row = findById(req.params.id);
  if (!row || !row.video_file) return res.status(404).json({ error: 'Video not found.' });
  if (row.status !== 'published' && !req.admin) return res.status(404).json({ error: 'Video not found.' });

  // Cloud-backed video: hand the player a signed/CDN URL so the bytes stream
  // from object storage (which answers Range requests itself) and never pass
  // through this container.
  if (row.video_provider === 's3' && row.video_key && isCloudStorageConfigured()) {
    res.setHeader('Cache-Control', 'private, max-age=60');
    return res.redirect(302, objectUrl(row.video_key, 21600));
  }

  return sendMedia(req, res, { fileName: row.video_file, mime: row.video_mime, sizeHint: row.video_size });
});

router.get('/health', (req, res) => {
  res.json({ ok: true, status: 'ok', service: 'mana-telugu-cinema' });
});

export default router;
