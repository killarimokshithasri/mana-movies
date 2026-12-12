import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, run, get, getSetting, setSetting } from './db.js';

export const SESSION_COOKIE = 'mtc_admin';
const SESSION_TTL_MS = 1000 * 60 * 60 * 12;
const PASSWORD_KEY = 'admin_password_hash';
const USERNAME_KEY = 'admin_username';
const ENV_FINGERPRINT_KEY = 'admin_env_password_fingerprint';
const GENERATED_KEY = 'admin_password_generated';
const PASSWORD_FILE = path.join(DATA_DIR, 'admin-password.txt');

export const ENV_USERNAME = (process.env.ADMIN_USERNAME || '').trim();
const ENV_PASSWORD = process.env.ADMIN_PASSWORD || '';

/**
 * The admin login name. Stored in settings so it can be changed from the
 * dashboard; ADMIN_USERNAME (Settings env var) seeds/overrides it when set.
 */
export function getAdminUsername() {
  return getSetting(USERNAME_KEY) || ENV_USERNAME || 'admin';
}

export function setAdminUsername(next) {
  const value = String(next ?? '').trim();
  if (!/^[A-Za-z0-9._-]{3,80}$/.test(value)) {
    throw new HttpError(
      400,
      'Username must be 3-80 characters using letters, numbers, dot, dash or underscore.'
    );
  }
  setSetting(USERNAME_KEY, value);
  // Keep existing sessions consistent with the new login name.
  run('UPDATE sessions SET username = ?', [value]);
  return value;
}

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored) return false;
  const [scheme, salt, hash] = String(stored).split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'hex');
  if (!expected.length) return false;
  const candidate = crypto.scryptSync(String(password), salt, 64);
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

function generatePassword() {
  // 24 URL-safe characters from 18 random bytes: high entropy, easy to copy.
  return crypto.randomBytes(18).toString('base64url');
}

/**
 * Seed the admin password.
 * - ADMIN_PASSWORD (Settings env var) wins, and is re-applied when its value changes.
 * - Otherwise a strong random password is generated once and written to
 *   DATA_DIR/admin-password.txt + the server log. No password ships in source.
 */
export function ensureAdminSeed() {
  const stored = getSetting(PASSWORD_KEY);

  if (ENV_USERNAME && getSetting(USERNAME_KEY) !== ENV_USERNAME) {
    setSetting(USERNAME_KEY, ENV_USERNAME);
  }

  if (ENV_PASSWORD) {
    const fingerprint = crypto.createHash('sha256').update(ENV_PASSWORD).digest('hex');
    if (!stored || getSetting(ENV_FINGERPRINT_KEY) !== fingerprint) {
      setSetting(PASSWORD_KEY, hashPassword(ENV_PASSWORD));
      setSetting(ENV_FINGERPRINT_KEY, fingerprint);
      setSetting(GENERATED_KEY, '0');
      console.log('[auth] admin password loaded from ADMIN_PASSWORD.');
    }
    return;
  }

  if (stored) return;

  const password = generatePassword();
  setSetting(PASSWORD_KEY, hashPassword(password));
  setSetting(GENERATED_KEY, '1');
  try {
    fs.writeFileSync(PASSWORD_FILE, `${password}\n`, { mode: 0o600 });
  } catch (err) {
    console.error('[auth] could not write the generated password file', err);
  }
  console.log(`[auth] generated admin password for user "${getAdminUsername()}": ${password}`);
  console.log('[auth] set ADMIN_PASSWORD in Settings to choose your own password.');
}

export function checkPassword(password) {
  return verifyPassword(password, getSetting(PASSWORD_KEY));
}

/** True while the password is still the auto-generated starter (not owner-chosen). */
export function isDefaultPasswordActive() {
  return getSetting(GENERATED_KEY) === '1';
}

export function updatePassword(newPassword) {
  setSetting(PASSWORD_KEY, hashPassword(newPassword));
  setSetting(GENERATED_KEY, '0');
  try {
    fs.rmSync(PASSWORD_FILE, { force: true });
  } catch {
    /* ignore */
  }
}

export function parseCookies(header = '') {
  const out = {};
  String(header || '')
    .split(';')
    .forEach((part) => {
      const idx = part.indexOf('=');
      if (idx < 0) return;
      const key = part.slice(0, idx).trim();
      const value = part.slice(idx + 1).trim();
      if (!key) return;
      try {
        out[key] = decodeURIComponent(value);
      } catch {
        out[key] = value;
      }
    });
  return out;
}

export function createSession(username) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  run('INSERT INTO sessions (token, username, created_at, expires_at) VALUES (?, ?, ?, ?)', [
    token,
    username,
    now,
    expiresAt
  ]);
  return { token, expiresAt };
}

export function getSession(token) {
  if (!token) return null;
  const row = get('SELECT token, username, expires_at FROM sessions WHERE token = ?', [token]);
  if (!row) return null;
  if (Number(row.expires_at) <= Date.now()) {
    run('DELETE FROM sessions WHERE token = ?', [token]);
    return null;
  }
  return { token: row.token, username: row.username, expiresAt: Number(row.expires_at) };
}

export function destroySession(token) {
  if (!token) return;
  run('DELETE FROM sessions WHERE token = ?', [token]);
}

export function destroyOtherSessions(keepToken) {
  if (keepToken) run('DELETE FROM sessions WHERE token <> ?', [keepToken]);
  else run('DELETE FROM sessions');
}

export function isSecureRequest(req) {
  return Boolean(req.secure) || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

export function buildSessionCookie(token, req) {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
  ];
  if (isSecureRequest(req)) parts.push('Secure');
  return parts.join('; ');
}

export function buildLogoutCookie(req) {
  const parts = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (isSecureRequest(req)) parts.push('Secure');
  return parts.join('; ');
}

export function currentSession(req) {
  const cookies = parseCookies(req.headers.cookie);
  return getSession(cookies[SESSION_COOKIE]);
}

export function requireAuth(req, res, next) {
  const session = currentSession(req);
  if (!session) return res.status(401).json({ error: 'Not authenticated' });
  req.admin = session;
  return next();
}

export function optionalAuth(req, res, next) {
  req.admin = currentSession(req);
  return next();
}

/* --- Simple in-memory brute-force protection for the login endpoint --- */
const attempts = new Map();
const WINDOW_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 8;

export function loginRateLimited(ip) {
  const entry = attempts.get(ip);
  if (!entry) return false;
  if (Date.now() - entry.firstAt > WINDOW_MS) {
    attempts.delete(ip);
    return false;
  }
  return entry.count >= MAX_ATTEMPTS;
}

export function recordLoginFailure(ip) {
  const entry = attempts.get(ip);
  if (!entry || Date.now() - entry.firstAt > WINDOW_MS) {
    attempts.set(ip, { count: 1, firstAt: Date.now() });
    return;
  }
  entry.count += 1;
}

export function clearLoginFailures(ip) {
  attempts.delete(ip);
}
