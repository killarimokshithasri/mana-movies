import crypto from 'node:crypto';
import { run, get, getSetting, setSetting } from './db.js';

export const SESSION_COOKIE = 'mtc_admin';
const SESSION_TTL_MS = 1000 * 60 * 60 * 12;
const PASSWORD_KEY = 'admin_password_hash';

export const DEFAULT_PASSWORD = 'ManaTelugu@2026';
export const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || 'admin').trim() || 'admin';
const ENV_PASSWORD = process.env.ADMIN_PASSWORD || '';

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

/** Seed (or refresh) the admin password hash. ADMIN_PASSWORD env wins when set. */
export function ensureAdminSeed() {
  const stored = getSetting(PASSWORD_KEY);
  if (ENV_PASSWORD) {
    if (!stored || !verifyPassword(ENV_PASSWORD, stored)) {
      setSetting(PASSWORD_KEY, hashPassword(ENV_PASSWORD));
    }
    return;
  }
  if (!stored) {
    setSetting(PASSWORD_KEY, hashPassword(DEFAULT_PASSWORD));
  }
}

export function checkPassword(password) {
  return verifyPassword(password, getSetting(PASSWORD_KEY));
}

export function isDefaultPasswordActive() {
  if (ENV_PASSWORD) return ENV_PASSWORD === DEFAULT_PASSWORD;
  const stored = getSetting(PASSWORD_KEY);
  return Boolean(stored) && verifyPassword(DEFAULT_PASSWORD, stored);
}

export function updatePassword(newPassword) {
  setSetting(PASSWORD_KEY, hashPassword(newPassword));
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
