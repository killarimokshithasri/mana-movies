import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import initSqlJs from 'sql.js';

const require = createRequire(import.meta.url);

export const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(process.cwd(), 'data');

export const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
export const TMP_DIR = path.join(DATA_DIR, 'tmp');
export const DB_FILE = path.join(DATA_DIR, 'mana-telugu-cinema.sqlite');

for (const dir of [DATA_DIR, UPLOAD_DIR, TMP_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

function resolveWasmDir() {
  try {
    return path.dirname(require.resolve('sql.js/dist/sql-wasm.wasm'));
  } catch {
    return path.join(process.cwd(), 'node_modules', 'sql.js', 'dist');
  }
}

const SQL = await initSqlJs({ locateFile: (file) => path.join(resolveWasmDir(), file) });

const db = fs.existsSync(DB_FILE)
  ? new SQL.Database(fs.readFileSync(DB_FILE))
  : new SQL.Database();

db.exec(`
  CREATE TABLE IF NOT EXISTS movies (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    release_year INTEGER,
    language TEXT NOT NULL DEFAULT 'Telugu',
    genre TEXT NOT NULL DEFAULT '',
    director TEXT NOT NULL DEFAULT '',
    cast_list TEXT NOT NULL DEFAULT '',
    duration TEXT NOT NULL DEFAULT '',
    poster_file TEXT,
    poster_mime TEXT,
    video_file TEXT,
    video_mime TEXT,
    video_size INTEGER,
    status TEXT NOT NULL DEFAULT 'draft',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_movies_status ON movies(status);
  CREATE INDEX IF NOT EXISTS idx_movies_created ON movies(created_at);

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- Resumable (TUS) upload sessions. One row per upload, kept until the
  -- session expires or is finalised into a movie, so a dropped connection,
  -- a browser refresh or a server restart can resume from the last byte.
  CREATE TABLE IF NOT EXISTS upload_sessions (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'video',
    filename TEXT NOT NULL DEFAULT '',
    mime TEXT NOT NULL DEFAULT '',
    length INTEGER NOT NULL,
    offset INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'in_progress',
    fingerprint TEXT,
    sha256 TEXT,
    expected_sha256 TEXT,
    chunk_count INTEGER NOT NULL DEFAULT 0,
    movie_id TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_uploads_status ON upload_sessions(status);
  CREATE INDEX IF NOT EXISTS idx_uploads_fingerprint ON upload_sessions(fingerprint);

  -- Bytes of a parallel (multi-chunk-at-once) upload, keyed by absolute start
  -- offset so a gap can never be mistaken for finished data.
  CREATE TABLE IF NOT EXISTS upload_parts (
    session_id TEXT NOT NULL,
    part_number INTEGER NOT NULL,
    start INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    etag TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, part_number)
  );
  CREATE INDEX IF NOT EXISTS idx_upload_parts_start ON upload_parts(session_id, start);

  -- Background jobs (post-upload verification, metadata probing).
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 4,
    run_after INTEGER NOT NULL,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_jobs_pending ON jobs(status, run_after);

  -- Detailed upload/processing log, readable from the admin dashboard.
  CREATE TABLE IF NOT EXISTS upload_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    level TEXT NOT NULL DEFAULT 'info',
    event TEXT NOT NULL,
    upload_id TEXT,
    movie_id TEXT,
    message TEXT NOT NULL DEFAULT '',
    detail TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_upload_logs_at ON upload_logs(at);
`);

const PERSIST_DEBOUNCE_MS = 120;

let persistTimer = null;
let persistChain = Promise.resolve();

/**
 * Flush the in-memory SQLite database to disk atomically.
 * Writes are serialized and fully asynchronous, so saving a movie (or any other
 * write) never blocks the server while the database is being written.
 */
export function persist() {
  persistChain = persistChain
    .catch(() => {})
    .then(async () => {
      const data = Buffer.from(db.export());
      const tmp = `${DB_FILE}.tmp`;
      await fsp.writeFile(tmp, data);
      await fsp.rename(tmp, DB_FILE);
    })
    .catch((err) => {
      console.error('[db] failed to persist database', err);
    });
  return persistChain;
}

/** Coalesce bursts of writes into one asynchronous flush. */
function schedulePersist() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void persist();
  }, PERSIST_DEBOUNCE_MS);
  if (typeof persistTimer.unref === 'function') persistTimer.unref();
}

/** Write any pending change now and wait for it to reach disk. */
export async function flush() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
    await persist();
    return;
  }
  await persistChain;
}

export function all(sql, params = []) {
  const stmt = db.prepare(sql);
  try {
    if (params.length) stmt.bind(params);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    return rows;
  } finally {
    stmt.free();
  }
}

export function get(sql, params = []) {
  const rows = all(sql, params);
  return rows.length ? rows[0] : null;
}

export function run(sql, params = []) {
  db.run(sql, params);
  schedulePersist();
}

export function getSetting(key) {
  const row = get('SELECT value FROM settings WHERE key = ?', [key]);
  return row ? row.value : null;
}

export function setSetting(key, value) {
  run(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [key, value]
  );
}

/** Add a column to an existing table when an older database lacks it. */
function ensureColumn(table, column, definition) {
  const columns = all(`PRAGMA table_info(${table})`);
  if (columns.some((row) => row.name === column)) return;
  db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

// Integrity columns for uploaded videos: a movie is only trusted as having a
// complete video once the background verification job confirms the checksum.
ensureColumn('movies', 'video_sha256', 'TEXT');
ensureColumn('movies', 'video_verified', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('movies', 'video_duration', 'REAL');
ensureColumn('movies', 'upload_id', 'TEXT');

// Parallel chunk uploads and cloud storage: per-part tracking, the storage
// provider that holds the bytes, and the object key for cloud-hosted video.
ensureColumn('upload_sessions', 'provider', "TEXT NOT NULL DEFAULT 'local'");
ensureColumn('upload_sessions', 'part_size', 'INTEGER');
ensureColumn('upload_sessions', 'remote_key', 'TEXT');
ensureColumn('upload_sessions', 'remote_upload_id', 'TEXT');
ensureColumn('upload_sessions', 'integrity', 'TEXT');
ensureColumn('movies', 'video_provider', "TEXT NOT NULL DEFAULT 'local'");
ensureColumn('movies', 'video_key', 'TEXT');
ensureColumn('movies', 'video_qualities', 'TEXT');

await persist();

export default db;
