import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { all, get, run, UPLOAD_DIR } from './db.js';
import { logEvent } from './logs.js';
import { hashFile } from './uploads.js';

/**
 * Background job queue for post-upload work.
 *
 * Video verification and metadata probing run here, never inside the upload or
 * save request, so the admin dashboard stays responsive on large files. Jobs
 * retry with backoff and keep a detailed last_error for the log view.
 */

const BACKOFF_MS = [0, 2000, 5000, 15000, 45000];
const MAX_JOBS_PER_TICK = 2;

function toJob(row) {
  if (!row) return null;
  let payload = {};
  try {
    payload = JSON.parse(row.payload || '{}');
  } catch {
    payload = {};
  }
  return {
    id: row.id,
    type: row.type,
    payload,
    status: row.status,
    attempts: Number(row.attempts) || 0,
    maxAttempts: Number(row.max_attempts) || 4,
    lastError: row.last_error || null
  };
}

export function enqueue(type, payload = {}, { maxAttempts = 4, delayMs = 0 } = {}) {
  const id = crypto.randomUUID();
  const now = Date.now();
  run(
    `INSERT INTO jobs (id, type, payload, status, attempts, max_attempts, run_after, created_at, updated_at)
     VALUES (?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
    [id, type, JSON.stringify(payload), maxAttempts, now + delayMs, now, now]
  );
  logEvent('info', 'job.enqueued', `Queued background job ${type}`, {
    movieId: payload.movieId || null,
    uploadId: payload.uploadId || null,
    detail: payload
  });
  return id;
}

/** A restart must not leave jobs stuck in "running". */
export function recoverJobs() {
  run("UPDATE jobs SET status = 'pending', updated_at = ? WHERE status = 'running'", [Date.now()]);
}

function storedVideoPath(fileName) {
  const base = path.basename(String(fileName || ''));
  if (!base || base !== String(fileName)) throw new Error('Refusing to read outside the upload directory.');
  return path.join(UPLOAD_DIR, base);
}

/** Read the video duration with ffprobe when it is available. */
function probeDuration(filePath) {
  const bin = process.env.FFPROBE_PATH || 'ffprobe';
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', filePath], {
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (err) {
      reject(err);
      return;
    }
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.stdout.on('data', (data) => {
      out += data;
    });
    child.stderr.on('data', (data) => {
      err += data;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(err.trim() || `ffprobe exited with code ${code}`));
        return;
      }
      const value = Number.parseFloat(out.trim());
      resolve(Number.isFinite(value) ? value : null);
    });
  });
}

const handlers = {
  /**
   * Re-hash the stored video and confirm it matches what the browser uploaded.
   * Only a verified video is flagged as verified on the movie row.
   */
  async 'verify-video'(payload) {
    const { movieId, fileName, expectedSha256, size } = payload;
    if (!movieId || !fileName) throw new Error('verify-video needs movieId and fileName.');

    const filePath = storedVideoPath(fileName);
    const stat = await fsp.stat(filePath);
    if (Number.isFinite(Number(size)) && stat.size !== Number(size)) {
      throw new Error(`Stored video is ${stat.size} bytes but ${size} were uploaded.`);
    }

    const digest = await hashFile(filePath);
    if (expectedSha256 && digest !== expectedSha256) {
      run('UPDATE movies SET video_verified = 0, video_sha256 = ?, updated_at = ? WHERE id = ?', [digest, new Date().toISOString(), movieId]);
      throw new Error('Stored video checksum does not match the verified upload.');
    }

    run('UPDATE movies SET video_sha256 = ?, video_verified = 1, updated_at = ? WHERE id = ?', [
      digest,
      new Date().toISOString(),
      movieId
    ]);
    logEvent('info', 'job.video_verified', `Stored video verified (${stat.size} bytes)`, {
      movieId,
      detail: { sha256: digest }
    });

    enqueue('probe-video', { movieId, fileName, size: stat.size });
  },

  /** Extract the duration so the details page can show a real runtime. */
  async 'probe-video'(payload) {
    const { movieId, fileName } = payload;
    if (!movieId || !fileName) throw new Error('probe-video needs movieId and fileName.');

    const filePath = storedVideoPath(fileName);
    let seconds;
    try {
      seconds = await probeDuration(filePath);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        // ffprobe is not installed in this image: metadata probing is optional.
        logEvent('info', 'job.probe_skipped', 'ffprobe is not available; keeping the duration from the form.', { movieId });
        return;
      }
      throw err;
    }

    if (!seconds || !Number.isFinite(seconds)) {
      logEvent('info', 'job.probe_empty', 'ffprobe returned no duration; keeping the duration from the form.', { movieId });
      return;
    }

    run('UPDATE movies SET video_duration = ?, updated_at = ? WHERE id = ?', [seconds, new Date().toISOString(), movieId]);
    logEvent('info', 'job.probe_done', `Detected a ${Math.round(seconds)}s video`, { movieId, detail: { seconds } });
  }
};

/** Run exactly one due job. Returns the job that ran, or null when idle. */
export async function runOneJob() {
  const row = get("SELECT * FROM jobs WHERE status = 'pending' AND run_after <= ? ORDER BY run_after ASC LIMIT 1", [Date.now()]);
  if (!row) return null;

  const job = toJob(row);
  run("UPDATE jobs SET status = 'running', updated_at = ? WHERE id = ?", [Date.now(), job.id]);

  const handler = handlers[job.type];
  if (!handler) {
    run("UPDATE jobs SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?", [
      `Unknown job type ${job.type}`,
      Date.now(),
      job.id
    ]);
    return { ...job, status: 'failed' };
  }

  try {
    await handler(job.payload);
    run("UPDATE jobs SET status = 'done', last_error = NULL, updated_at = ? WHERE id = ?", [Date.now(), job.id]);
    return { ...job, status: 'done' };
  } catch (err) {
    const attempts = job.attempts + 1;
    const exhausted = attempts >= job.maxAttempts;
    const delay = BACKOFF_MS[Math.min(attempts, BACKOFF_MS.length - 1)] || 0;
    run('UPDATE jobs SET status = ?, attempts = ?, last_error = ?, run_after = ?, updated_at = ? WHERE id = ?', [
      exhausted ? 'failed' : 'pending',
      attempts,
      String(err.message || err).slice(0, 500),
      Date.now() + delay,
      Date.now(),
      job.id
    ]);
    logEvent(exhausted ? 'error' : 'warn', exhausted ? 'job.failed' : 'job.retry', `${job.type}: ${err.message}`, {
      movieId: job.payload.movieId || null,
      detail: { attempts, maxAttempts: job.maxAttempts, willRetryInMs: exhausted ? 0 : delay }
    });
    return { ...job, status: exhausted ? 'failed' : 'retry', attempts };
  }
}

export function jobStats() {
  const rows = all('SELECT status, COUNT(*) AS count FROM jobs GROUP BY status');
  const stats = { pending: 0, running: 0, done: 0, failed: 0 };
  for (const row of rows) {
    if (row.status in stats) stats[row.status] = Number(row.count) || 0;
  }
  return stats;
}

/** Start the worker loop. Returns a stop function. */
export function startJobs({ intervalMs = 1500 } = {}) {
  recoverJobs();
  let stopped = false;
  let busy = false;

  const tick = async () => {
    if (stopped || busy) return;
    busy = true;
    try {
      for (let i = 0; i < MAX_JOBS_PER_TICK; i += 1) {
        const job = await runOneJob();
        if (!job) break;
      }
    } catch (err) {
      console.error('[jobs] worker error', err);
    } finally {
      busy = false;
    }
  };

  const timer = setInterval(() => void tick(), intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  void tick();

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

/** Wait for the queue to drain (used by tests). */
export async function drainJobs({ timeoutMs = 10000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pending = get("SELECT COUNT(*) AS count FROM jobs WHERE status IN ('pending', 'running')");
    if (Number(pending?.count) === 0) return true;
    await runOneJob();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}
