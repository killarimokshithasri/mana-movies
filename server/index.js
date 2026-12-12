import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import publicRoutes from './routes/public.js';
import adminRoutes from './routes/admin.js';
import tusRoutes from './tus.js';
import { ensureAdminSeed } from './auth.js';
import { flush } from './db.js';
import { cleanupStaleParts, cleanupTempDir } from './storage.js';
import { sweepExpiredSessions } from './uploads.js';
import { startJobs } from './jobs.js';
import { seedSampleMovies } from './seed.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const indexFile = path.join(distDir, 'index.html');

export function createApp() {
  ensureAdminSeed();

  // First boot only: add the bundled sample movies so the public library and
  // the player can be tried immediately. Real uploads always take priority.
  try {
    seedSampleMovies();
  } catch (err) {
    console.error('[seed] could not add sample movies', err);
  }

  // Recover space from uploads that were interrupted by a previous restart.
  void cleanupStaleParts();
  void cleanupTempDir();
  // Drop upload sessions whose window has passed; their partial bytes go too.
  void sweepExpiredSessions();

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // Resumable (TUS) uploads are mounted BEFORE the JSON body parsers: each
  // chunk arrives as a raw octet stream and must reach the handler unparsed.
  app.use('/api/admin/uploads', tusRoutes);

  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false, limit: '1mb' }));

  // Same-origin guard for state-changing admin requests (CSRF hardening).
  app.use('/api/admin', (req, res, next) => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      const origin = req.headers.origin;
      if (origin) {
        try {
          const originHost = new URL(origin).host;
          const requestHost = req.headers['x-forwarded-host'] || req.headers.host;
          if (originHost !== requestHost) {
            return res.status(403).json({ error: 'Cross-origin request blocked.' });
          }
        } catch {
          return res.status(403).json({ error: 'Cross-origin request blocked.' });
        }
      }
    }
    return next();
  });

  app.use('/api/admin', adminRoutes);
  app.use('/api', publicRoutes);

  if (fs.existsSync(distDir)) {
    app.use(
      express.static(distDir, {
        index: false,
        maxAge: '1y',
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
        }
      })
    );
  }

  // SPA fallback for client-side routes (never for API or media requests).
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path.startsWith('/api/')) return next();
    if (!fs.existsSync(indexFile)) return next();
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(indexFile);
  });

  app.use((req, res) => {
    res.status(404).json({ error: 'Not found.' });
  });

  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);

    if (err && err.name === 'MulterError') {
      const message =
        err.code === 'LIMIT_FILE_SIZE'
          ? 'File is too large. Videos can be up to 2 GB and posters up to 20 MB.'
          : err.code === 'LIMIT_UNEXPECTED_FILE'
            ? 'Unexpected file field in the upload.'
            : `Upload failed: ${err.message}`;
      return res.status(400).json({ error: message });
    }

    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Invalid request body.' });
    }

    const status = Number(err?.status);
    if (status >= 400 && status < 600) {
      return res.status(status).json({ error: err.message });
    }

    console.error('[server]', err);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  });

  return app;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const port = Number(process.env.PORT) || 3000;
  const app = createApp();
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`MANA TELUGU CINEMA listening on http://0.0.0.0:${port}`);
  });

  // A chunk of a large video can legitimately take minutes on a slow uplink, so
  // the request timeout must not cut an in-flight chunk short. Headers still
  // have a short limit, and idle keep-alive connections are recycled.
  server.requestTimeout = 15 * 60 * 1000;
  server.headersTimeout = 65 * 1000;
  server.keepAliveTimeout = 75 * 1000;

  // Background verification/probing so the dashboard never waits on disk work.
  const stopJobs = startJobs();
  const sweep = setInterval(() => void sweepExpiredSessions(), 30 * 60 * 1000);
  if (typeof sweep.unref === 'function') sweep.unref();

  // Write any pending database change before the container stops.
  const shutdown = (signal) => {
    console.log(`[server] ${signal} received, flushing database`);
    stopJobs();
    clearInterval(sweep);
    server.close(() => {
      void flush().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

export default createApp;
