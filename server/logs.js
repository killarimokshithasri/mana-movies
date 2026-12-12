import { all, get, run } from './db.js';

/**
 * Detailed upload / processing log.
 *
 * Every event is written to the upload_logs table (readable from the admin
 * dashboard) and mirrored to stdout so hosting logs keep the full history.
 * The table is trimmed so it can never grow without bound.
 */

const LEVELS = new Set(['info', 'warn', 'error']);
const MAX_ROWS = 3000;

let writes = 0;

export function logEvent(level, event, message = '', meta = {}) {
  const safeLevel = LEVELS.has(level) ? level : 'info';
  const uploadId = meta.uploadId || null;
  const movieId = meta.movieId || null;
  let detail = null;
  if (meta.detail !== undefined && meta.detail !== null) {
    try {
      detail = JSON.stringify(meta.detail).slice(0, 4000);
    } catch {
      detail = null;
    }
  }

  try {
    run(
      `INSERT INTO upload_logs (at, level, event, upload_id, movie_id, message, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [Date.now(), safeLevel, String(event).slice(0, 120), uploadId, movieId, String(message).slice(0, 600), detail]
    );
    writes += 1;
    if (writes % 50 === 0) pruneLogs();
  } catch (err) {
    console.error('[log] could not store log entry:', err.message);
  }

  const suffix = [uploadId ? `upload=${uploadId}` : '', movieId ? `movie=${movieId}` : '']
    .filter(Boolean)
    .join(' ');
  const line = `[${safeLevel}] ${event}${suffix ? ` ${suffix}` : ''}${message ? ` — ${message}` : ''}`;
  if (safeLevel === 'error') console.error(line);
  else if (safeLevel === 'warn') console.warn(line);
  else console.log(line);
}

export function pruneLogs(keep = MAX_ROWS) {
  try {
    const row = get('SELECT MAX(id) AS maxId FROM upload_logs');
    const maxId = Number(row?.maxId) || 0;
    if (maxId > keep) run('DELETE FROM upload_logs WHERE id <= ?', [maxId - keep]);
  } catch (err) {
    console.error('[log] prune failed:', err.message);
  }
}

export function listLogs({ limit = 100, level = null, uploadId = null } = {}) {
  const size = Math.min(500, Math.max(1, Number(limit) || 100));
  const where = [];
  const params = [];
  if (level && LEVELS.has(level)) {
    where.push('level = ?');
    params.push(level);
  }
  if (uploadId) {
    where.push('upload_id = ?');
    params.push(uploadId);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = all(`SELECT * FROM upload_logs ${clause} ORDER BY id DESC LIMIT ${size}`, params);
  return rows.map((row) => ({
    id: Number(row.id),
    at: Number(row.at),
    level: row.level,
    event: row.event,
    uploadId: row.upload_id,
    movieId: row.movie_id,
    message: row.message,
    detail: row.detail ? safeParse(row.detail) : null
  }));
}

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
