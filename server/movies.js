import crypto from 'node:crypto';
import { all, get, run } from './db.js';

export const STATUSES = ['draft', 'published', 'unpublished'];

export const COLUMNS =
  'id, title, description, release_year, language, genre, director, cast_list, duration, ' +
  'poster_file, poster_mime, video_file, video_mime, video_size, video_sha256, video_verified, ' +
  'video_duration, status, created_at, updated_at';

export function isStatus(value) {
  return STATUSES.includes(String(value));
}

export function serialize(row, { includeStatus = true } = {}) {
  if (!row) return null;
  const version = encodeURIComponent(row.updated_at || row.created_at || '');
  const movie = {
    id: row.id,
    title: row.title,
    description: row.description || '',
    year: row.release_year === null || row.release_year === undefined ? null : Number(row.release_year),
    language: row.language || '',
    genre: row.genre || '',
    director: row.director || '',
    cast: row.cast_list || '',
    duration: row.duration || '',
    hasPoster: Boolean(row.poster_file),
    hasVideo: Boolean(row.video_file),
    videoSize: Number(row.video_size || 0),
    videoVerified: Boolean(row.video_verified),
    videoSha256: row.video_sha256 || null,
    durationSeconds: row.video_duration ? Number(row.video_duration) : null,
    posterUrl: row.poster_file ? `/api/media/poster/${row.id}?v=${version}` : null,
    videoUrl: row.video_file ? `/api/media/video/${row.id}?v=${version}` : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
  if (includeStatus) movie.status = row.status;
  return movie;
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, (char) => `\\${char}`);
}

function searchClause(search) {
  const term = String(search || '').trim();
  if (!term) return { sql: '', params: [] };
  const like = `%${escapeLike(term)}%`;
  return {
    sql:
      " AND (title LIKE ? ESCAPE '\\' OR cast_list LIKE ? ESCAPE '\\' OR director LIKE ? ESCAPE '\\'" +
      " OR genre LIKE ? ESCAPE '\\' OR language LIKE ? ESCAPE '\\')",
    params: [like, like, like, like, like]
  };
}

export function listPublished({ search = '', page = 1, limit = 12 } = {}) {
  const where = "WHERE status = 'published'";
  const s = searchClause(search);
  const countRow = get(`SELECT COUNT(*) AS total FROM movies ${where}${s.sql}`, s.params);
  const total = Number(countRow ? countRow.total : 0);
  const safeLimit = Math.min(48, Math.max(1, Number(limit) || 12));
  const safePage = Math.max(1, Number(page) || 1);
  const offset = (safePage - 1) * safeLimit;
  const rows = all(
    `SELECT ${COLUMNS} FROM movies ${where}${s.sql} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
    [...s.params, safeLimit, offset]
  );
  return { rows, total, page: safePage, limit: safeLimit, totalPages: Math.max(1, Math.ceil(total / safeLimit)) };
}

export function listAdmin({ search = '', status = 'all', page = 1, limit = 24 } = {}) {
  const conditions = [];
  const params = [];
  if (isStatus(status)) {
    conditions.push('status = ?');
    params.push(status);
  }
  const s = searchClause(search);
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : 'WHERE 1 = 1';
  const countRow = get(`SELECT COUNT(*) AS total FROM movies ${where}${s.sql}`, [...params, ...s.params]);
  const total = Number(countRow ? countRow.total : 0);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 24));
  const safePage = Math.max(1, Number(page) || 1);
  const offset = (safePage - 1) * safeLimit;
  const rows = all(
    `SELECT ${COLUMNS} FROM movies ${where}${s.sql} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
    [...params, ...s.params, safeLimit, offset]
  );
  return { rows, total, page: safePage, limit: safeLimit, totalPages: Math.max(1, Math.ceil(total / safeLimit)) };
}

export function findById(id) {
  return get(`SELECT ${COLUMNS} FROM movies WHERE id = ?`, [id]);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createMovie(data, presetId) {
  const now = new Date().toISOString();
  const id = UUID_RE.test(String(presetId || '')) ? String(presetId) : crypto.randomUUID();
  run(
    `INSERT INTO movies (id, title, description, release_year, language, genre, director, cast_list, duration,
      poster_file, poster_mime, video_file, video_mime, video_size, video_sha256, video_verified,
      video_duration, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      data.title,
      data.description || '',
      data.release_year ?? null,
      data.language || 'Telugu',
      data.genre || '',
      data.director || '',
      data.cast_list || '',
      data.duration || '',
      data.poster_file || null,
      data.poster_mime || null,
      data.video_file || null,
      data.video_mime || null,
      data.video_size || null,
      data.video_sha256 || null,
      data.video_verified ? 1 : 0,
      data.video_duration || null,
      data.status || 'draft',
      now,
      now
    ]
  );
  return findById(id);
}

export function updateMovie(id, data) {
  const current = findById(id);
  if (!current) return null;
  const merged = {
    title: data.title !== undefined ? data.title : current.title,
    description: data.description !== undefined ? data.description : current.description,
    release_year: data.release_year !== undefined ? data.release_year : current.release_year,
    language: data.language !== undefined ? data.language : current.language,
    genre: data.genre !== undefined ? data.genre : current.genre,
    director: data.director !== undefined ? data.director : current.director,
    cast_list: data.cast_list !== undefined ? data.cast_list : current.cast_list,
    duration: data.duration !== undefined ? data.duration : current.duration,
    poster_file: data.poster_file !== undefined ? data.poster_file : current.poster_file,
    poster_mime: data.poster_mime !== undefined ? data.poster_mime : current.poster_mime,
    video_file: data.video_file !== undefined ? data.video_file : current.video_file,
    video_mime: data.video_mime !== undefined ? data.video_mime : current.video_mime,
    video_size: data.video_size !== undefined ? data.video_size : current.video_size,
    video_sha256: data.video_sha256 !== undefined ? data.video_sha256 : current.video_sha256,
    video_verified: data.video_verified !== undefined ? data.video_verified : current.video_verified,
    video_duration: data.video_duration !== undefined ? data.video_duration : current.video_duration,
    status: data.status !== undefined ? data.status : current.status
  };
  run(
    `UPDATE movies SET title = ?, description = ?, release_year = ?, language = ?, genre = ?, director = ?,
      cast_list = ?, duration = ?, poster_file = ?, poster_mime = ?, video_file = ?, video_mime = ?,
      video_size = ?, video_sha256 = ?, video_verified = ?, video_duration = ?, status = ?, updated_at = ? WHERE id = ?`,
    [
      merged.title,
      merged.description || '',
      merged.release_year ?? null,
      merged.language || '',
      merged.genre || '',
      merged.director || '',
      merged.cast_list || '',
      merged.duration || '',
      merged.poster_file || null,
      merged.poster_mime || null,
      merged.video_file || null,
      merged.video_mime || null,
      merged.video_size || null,
      merged.video_sha256 || null,
      merged.video_verified ? 1 : 0,
      merged.video_duration || null,
      merged.status || 'draft',
      new Date().toISOString(),
      id
    ]
  );
  return findById(id);
}

export function deleteMovieRow(id) {
  const current = findById(id);
  if (!current) return null;
  run('DELETE FROM movies WHERE id = ?', [id]);
  return current;
}

export function stats() {
  const row =
    get(
      `SELECT COUNT(*) AS total,
        SUM(CASE WHEN status = 'published' THEN 1 ELSE 0 END) AS published,
        SUM(CASE WHEN status = 'draft' THEN 1 ELSE 0 END) AS draft,
        SUM(CASE WHEN status = 'unpublished' THEN 1 ELSE 0 END) AS unpublished,
        SUM(CASE WHEN video_file IS NOT NULL THEN 1 ELSE 0 END) AS withVideo,
        COALESCE(SUM(video_size), 0) AS videoBytes
      FROM movies`
    ) || {};
  return {
    total: Number(row.total || 0),
    published: Number(row.published || 0),
    draft: Number(row.draft || 0),
    unpublished: Number(row.unpublished || 0),
    withVideo: Number(row.withVideo || 0),
    videoBytes: Number(row.videoBytes || 0)
  };
}
