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

await persist();

export default db;
