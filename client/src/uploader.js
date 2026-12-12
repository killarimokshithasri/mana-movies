/**
 * Resumable, parallel video uploads (TUS 1.0.0 with absolute-offset parts, plus
 * S3-compatible multipart when cloud storage is configured).
 *
 * Design rules:
 *  - The server (or the bucket) is the source of truth for stored bytes. Every
 *    resume starts with HEAD / a part listing and adopts the reported position,
 *    so a completed chunk is never counted twice.
 *  - Several chunks are in flight at once; each carries its absolute offset, so
 *    a dropped connection only costs the chunks that were in flight.
 *  - A dropped connection, timeout, 429 or 5xx never cancels the upload: it
 *    backs off exponentially and continues from the same offset.
 *  - A file already in progress on this computer is re-used instead of creating a
 *    second upload for the same bytes.
 */

export const UPLOAD_STATUS = {
  idle: 'idle',
  connecting: 'connecting',
  uploading: 'uploading',
  paused: 'paused',
  reconnecting: 'reconnecting',
  resuming: 'resuming',
  completed: 'completed',
  error: 'error'
};

const STORAGE_PREFIX = 'mtc.upload.';
const DEFAULT_CHUNK = 8 * 1024 * 1024;
const MAX_PARALLEL = 4;
const MAX_ATTEMPTS = 7;

export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size >= 100 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`;
}

export function formatSpeed(bytesPerSecond) {
  const value = Number(bytesPerSecond) || 0;
  if (value <= 0) return '—';
  return `${formatBytes(value)}/s`;
}

export function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  if (minutes) return `${minutes}m ${String(secs).padStart(2, '0')}s`;
  return `${secs}s`;
}

/** Stable identity of a file on this computer, used to resume the same upload. */
export function fingerprintOf(file) {
  return `${file.name}:${file.size}:${file.lastModified || 0}`;
}

function storageKey(fingerprint) {
  return `${STORAGE_PREFIX}${fingerprint}`;
}

export function readStoredSession(fingerprint) {
  try {
    const raw = window.localStorage.getItem(storageKey(fingerprint));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeStoredSession(fingerprint, data) {
  try {
    window.localStorage.setItem(storageKey(fingerprint), JSON.stringify(data));
  } catch {
    /* storage full or blocked - resuming still works through the server offset */
  }
}

export function clearStoredSession(fingerprint) {
  try {
    window.localStorage.removeItem(storageKey(fingerprint));
  } catch {
    /* ignore */
  }
}

/** Uploads this browser knows about, so the dashboard can offer to resume them. */
export function pendingUploads() {
  const items = [];
  try {
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (!key || !key.startsWith(STORAGE_PREFIX)) continue;
      const value = JSON.parse(window.localStorage.getItem(key) || 'null');
      if (!value || !value.id) continue;
      if (value.offset >= value.length) continue;
      items.push({
        id: value.id,
        fileName: value.fileName,
        offset: Number(value.offset) || 0,
        length: Number(value.length) || 0,
        mode: value.mode || 'tus',
        fingerprint: key.slice(STORAGE_PREFIX.length)
      });
    }
  } catch {
    return items;
  }
  return items.sort((a, b) => (a.fileName || '').localeCompare(b.fileName || ''));
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function sha256Base64(blob) {
  const buffer = await blob.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  let binary = '';
  const bytes = new Uint8Array(digest);
  for (let index = 0; index < bytes.length; index += 1) binary += String.fromCharCode(bytes[index]);
  return btoa(binary);
}

function encodeMetadataValue(value) {
  return btoa(unescape(encodeURIComponent(String(value))));
}

function retryable(status) {
  return status === 0 || status === 408 || status === 425 || status === 429 || status >= 500;
}

export class ResumableUpload {
  constructor({ onUpdate } = {}) {
    this.onUpdate = onUpdate || (() => {});
    this.file = null;
    this.fingerprint = null;
    this.controllers = new Set();
    this.stopped = false;
    this.sample = { at: 0, bytes: 0 };
    this.plan = null;
    this.state = {
      status: UPLOAD_STATUS.idle,
      message: '',
      offset: 0,
      length: 0,
      uploadId: null,
      progress: 0,
      speedBps: 0,
      etaSeconds: 0,
      mode: null,
      parts: 0,
      fileName: ''
    };
  }

  snapshot() {
    return { ...this.state };
  }

  emit(patch = {}) {
    const next = { ...this.state, ...patch };
    const length = Number(next.length) || 0;
    const offset = Math.min(Number(next.offset) || 0, length || Number.MAX_SAFE_INTEGER);
    next.offset = offset;
    next.progress = length ? Math.min(100, Math.round((offset / length) * 1000) / 10) : 0;

    const now = Date.now();
    if (next.status === UPLOAD_STATUS.uploading) {
      if (!this.sample.at || now - this.sample.at > 1200) {
        const deltaBytes = offset - this.sample.bytes;
        const deltaMs = this.sample.at ? now - this.sample.at : 0;
        if (deltaMs > 0 && deltaBytes > 0) {
          const instant = (deltaBytes * 1000) / deltaMs;
          next.speedBps = this.state.speedBps ? Math.round(this.state.speedBps * 0.6 + instant * 0.4) : Math.round(instant);
        }
        this.sample = { at: now, bytes: offset };
      }
      if (next.speedBps > 0 && length > offset) next.etaSeconds = Math.round((length - offset) / next.speedBps);
    }
    if (next.status === UPLOAD_STATUS.completed) {
      next.speedBps = 0;
      next.etaSeconds = 0;
      next.progress = 100;
    }

    this.state = next;
    this.persist();
    this.onUpdate(this.snapshot());
    return this.state;
  }

  setStatus(status, message = '') {
    return this.emit({ status, message });
  }

  abortRequest() {
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }

  attach(file) {
    this.file = file;
    this.fingerprint = fingerprintOf(file);
    const stored = readStoredSession(this.fingerprint);
    const same = stored && Number(stored.length) === file.size;
    this.plan = null;
    return this.emit({
      status: UPLOAD_STATUS.idle,
      message: '',
      length: file.size,
      fileName: file.name,
      offset: same ? Math.min(Number(stored.offset) || 0, file.size) : 0,
      uploadId: same ? stored.id : null,
      mode: same ? stored.mode || null : null,
      parts: same ? Number(stored.parts) || 0 : 0,
      speedBps: 0,
      etaSeconds: 0
    });
  }

  async start() {
    if (!this.file) throw new Error('Choose a video file first.');
    this.stopped = false;
    return this.run(UPLOAD_STATUS.connecting);
  }

  async resume() {
    if (!this.file) throw new Error('Choose the same video file again to resume.');
    this.stopped = false;
    return this.run(UPLOAD_STATUS.resuming);
  }

  pause(message = 'Paused. Press Resume to continue.') {
    this.stopped = true;
    this.abortRequest();
    return this.setStatus(UPLOAD_STATUS.paused, message);
  }

  async cancel() {
    this.stopped = true;
    this.abortRequest();
    const { uploadId, mode } = this.state;
    if (uploadId) {
      const url = mode === 's3' ? `/api/admin/storage/sessions/${uploadId}` : `/api/admin/uploads/${uploadId}`;
      await fetch(url, { method: 'DELETE', credentials: 'same-origin' }).catch(() => {});
    }
    if (this.fingerprint) clearStoredSession(this.fingerprint);
    return this.emit({ status: UPLOAD_STATUS.idle, message: '', offset: 0, uploadId: null, speedBps: 0, etaSeconds: 0, progress: 0, parts: 0 });
  }

  forget() {
    if (this.fingerprint) clearStoredSession(this.fingerprint);
    this.plan = null;
    this.file = null;
    this.fingerprint = null;
    return this.emit({ status: UPLOAD_STATUS.idle, message: '', offset: 0, length: 0, uploadId: null, progress: 0, speedBps: 0, etaSeconds: 0, parts: 0, mode: null, fileName: '' });
  }

  dispose() {
    this.stopped = true;
    this.abortRequest();
    this.onUpdate = () => {};
  }

  persist() {
    if (!this.fingerprint || !this.state.uploadId) return;
    writeStoredSession(this.fingerprint, {
      id: this.state.uploadId,
      mode: this.state.mode || 'tus',
      length: this.state.length,
      offset: this.state.offset,
      parts: this.state.parts,
      fileName: this.state.fileName,
      updatedAt: Date.now()
    });
  }

  async run(initialStatus) {
    try {
      this.setStatus(initialStatus, initialStatus === UPLOAD_STATUS.resuming ? 'Reconnecting to your saved upload…' : 'Preparing upload…');
      await this.ensureSession();
      if (this.stopped) return this.snapshot();
      this.setStatus(UPLOAD_STATUS.uploading, this.state.mode === 's3' ? 'Uploading directly to cloud storage' : 'Uploading');
      if (this.state.mode === 's3') await this.pumpCloud();
      else await this.pumpTus();
      return this.snapshot();
    } catch (err) {
      if (err?.name === 'AbortError' || this.stopped) return this.snapshot();
      return this.fail(err);
    }
  }

  fail(err) {
    const message = err?.message || 'The upload could not continue.';
    return this.setStatus(UPLOAD_STATUS.error, message);
  }

  async request(url, options = {}, { expectJson = true } = {}) {
    const controller = new AbortController();
    this.controllers.add(controller);
    try {
      const response = await fetch(url, { credentials: 'same-origin', ...options, signal: controller.signal });
      const text = await response.text();
      let body = null;
      if (expectJson && text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = null;
        }
      }
      if (!response.ok) {
        const error = new Error((body && (body.error || body.message)) || `Request failed (${response.status}).`);
        error.status = response.status;
        error.body = body;
        throw error;
      }
      return { response, body, text };
    } finally {
      this.controllers.delete(controller);
    }
  }

  async backoff(attempt, reason) {
    const wait = Math.min(20000, 700 * 2 ** attempt) + Math.round(Math.random() * 400);
    this.setStatus(UPLOAD_STATUS.reconnecting, `${reason} Retrying in ${Math.round(wait / 1000)}s…`);
    await sleep(wait);
    this.setStatus(UPLOAD_STATUS.uploading, 'Uploading');
  }

  async withRetry(task, label = 'Request failed.') {
    let attempt = 0;
    for (;;) {
      if (this.stopped) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      try {
        return await task();
      } catch (err) {
        if (err?.name === 'AbortError' || this.stopped) throw err;
        const status = Number(err.status) || 0;
        attempt += 1;
        if (!retryable(status) || attempt >= MAX_ATTEMPTS) {
          if (status === 460) err.message = 'A chunk failed its checksum check and was rejected. Press Retry to resend it.';
          throw err;
        }
        await this.backoff(attempt, `${label} ${err.message}`);
      }
    }
  }

  /** Detect the storage mode once, then create or reattach the session. */
  async ensureSession() {
    const file = this.file;
    if (!this.state.mode) {
      const { body } = await this.withRetry(() => this.request('/api/admin/storage'), 'Could not read storage settings.');
      const storage = body?.storage || {};
      this.plan = {
        mode: storage.cloudConfigured ? 's3' : 'tus',
        chunkBytes: Number(storage.chunkBytes) || DEFAULT_CHUNK,
        parallel: Math.min(MAX_PARALLEL, Number(storage.parallelChunks) || MAX_PARALLEL),
        maxVideoBytes: Number(storage.maxVideoBytes) || 0
      };
      this.emit({ mode: this.plan.mode });
    } else if (!this.plan) {
      this.plan = { mode: this.state.mode, chunkBytes: DEFAULT_CHUNK, parallel: MAX_PARALLEL, maxVideoBytes: 0 };
    }

    if (this.plan.maxVideoBytes && file.size > this.plan.maxVideoBytes) {
      throw new Error(`This file is ${formatBytes(file.size)}; the maximum allowed is ${formatBytes(this.plan.maxVideoBytes)}.`);
    }

    if (this.state.uploadId) {
      const resumed = await this.reconcile();
      if (resumed) return this.snapshot();
    }

    if (this.plan.mode === 's3') await this.createCloudSession();
    else await this.createTusSession();
    return this.snapshot();
  }

  /** Ask the server where it really is. Returns false when the session is gone. */
  async reconcile() {
    const { uploadId, mode } = this.state;
    if (mode === 's3') {
      try {
        const { body } = await this.withRetry(() => this.request(`/api/admin/storage/sessions/${uploadId}`), 'Could not check the saved upload.');
        const stored = body?.parts || [];
        this.plan = { ...(this.plan || {}), mode: 's3', chunkBytes: Number(body?.partSize) || DEFAULT_CHUNK, parallel: (this.plan && this.plan.parallel) || MAX_PARALLEL };
        this.remoteParts = new Set(stored.map((part) => Number(part.partNumber)));
        const storedBytes = stored.reduce((total, part) => total + (Number(part.bytes) || 0), 0);
        this.emit({ offset: storedBytes, parts: stored.length, length: Number(body?.length) || this.state.length });
        if (body?.status === 'completed') {
          this.complete(this.state.length, null);
          return true;
        }
        return true;
      } catch (err) {
        if (err.status === 404 || err.status === 410) {
          if (this.fingerprint) clearStoredSession(this.fingerprint);
          this.emit({ uploadId: null, offset: 0, parts: 0 });
          return false;
        }
        throw err;
      }
    }

    try {
      const { response } = await this.withRetry(
        () =>
          this.request(`/api/admin/uploads/${uploadId}`, {
            method: 'HEAD',
            headers: { 'Tus-Resumable': '1.0.0' }
          }, { expectJson: false }),
        'Could not check the saved upload.'
      );
      const offset = Number(response.headers.get('upload-offset')) || 0;
      const total = Number(response.headers.get('upload-length')) || this.state.length;
      const parts = Number(response.headers.get('x-upload-parts')) || 0;
      this.emit({ offset, length: total, parts });
      return true;
    } catch (err) {
      if (err.status === 404 || err.status === 410) {
        if (this.fingerprint) clearStoredSession(this.fingerprint);
        this.emit({ uploadId: null, offset: 0, parts: 0 });
        return false;
      }
      throw err;
    }
  }

  async createTusSession() {
    const file = this.file;
    const metadata = [
      `kind ${encodeMetadataValue('video')}`,
      `filename ${encodeMetadataValue(file.name)}`,
      `filetype ${encodeMetadataValue(file.type || 'application/octet-stream')}`,
      `fingerprint ${encodeMetadataValue(this.fingerprint)}`,
      `partsize ${encodeMetadataValue(String(DEFAULT_CHUNK))}`
    ].join(',');

    const { response } = await this.withRetry(
      () =>
        this.request('/api/admin/uploads', {
          method: 'POST',
          headers: {
            'Tus-Resumable': '1.0.0',
            'Upload-Length': String(file.size),
            'Upload-Metadata': metadata
          }
        }),
      'Could not start the upload.'
    );

    const location = response.headers.get('location') || '';
    const uploadId = location.split('/').filter(Boolean).pop();
    if (!uploadId) throw new Error('The server did not return an upload id.');
    const offset = Number(response.headers.get('upload-offset')) || 0;
    this.emit({ uploadId, offset, length: file.size, parts: 0, mode: 'tus' });
  }

  async createCloudSession() {
    const file = this.file;
    const { body } = await this.withRetry(
      () =>
        this.request('/api/admin/storage/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            filename: file.name,
            filetype: file.type || 'application/octet-stream',
            length: file.size,
            fingerprint: this.fingerprint
          })
        }),
      'Could not start the cloud upload.'
    );
    this.remoteParts = new Set();
    this.plan = {
      ...(this.plan || {}),
      mode: 's3',
      chunkBytes: Number(body?.partSize) || DEFAULT_CHUNK,
      parallel: Math.min(MAX_PARALLEL, Number(body?.parallelChunks) || MAX_PARALLEL)
    };
    this.emit({ uploadId: body.uploadId, offset: 0, parts: 0, mode: 's3', length: file.size });
  }

  /** Parallel absolute-offset chunks against the TUS endpoint. */
  async pumpTus() {
    const file = this.file;
    const chunkBytes = (this.plan && this.plan.chunkBytes) || DEFAULT_CHUNK;
    const parallel = Math.min(MAX_PARALLEL, (this.plan && this.plan.parallel) || MAX_PARALLEL);
    let next = this.state.offset;
    let confirmed = next;
    let active = 0;
    let failure = null;

    await new Promise((resolve, reject) => {
      const launch = () => {
        if (this.stopped) return;
        if (failure) {
          if (active === 0) reject(failure);
          return;
        }
        while (active < parallel && next < file.size) {
          const start = next;
          const end = Math.min(file.size, start + chunkBytes);
          next = end;
          active += 1;
          this.sendTusChunk(start, end, Math.floor(start / chunkBytes) + 1)
            .then((offset) => {
              confirmed = Math.max(confirmed, offset);
              this.emit({ offset: Math.max(this.state.offset, confirmed), status: UPLOAD_STATUS.uploading, message: 'Uploading' });
            })
            .catch((err) => {
              failure = failure || err;
            })
            .finally(() => {
              active -= 1;
              if (active === 0 && (next >= file.size || failure)) {
                if (failure) reject(failure);
                else resolve();
                return;
              }
              launch();
            });
        }
        if (active === 0 && next >= file.size) resolve();
      };
      launch();
    });

    if (this.state.status === UPLOAD_STATUS.completed) return this.snapshot();
    // Everything is stored; ask the server to verify and seal the upload.
    const sealed = await this.withRetry(
      () =>
        this.request(`/api/admin/uploads/${this.state.uploadId}`, {
          method: 'HEAD',
          headers: { 'Tus-Resumable': '1.0.0' }
        }, { expectJson: false }),
      'Could not confirm the finished upload.'
    );
    const total = Number(sealed.response.headers.get('upload-length')) || file.size;
    if (Number(sealed.response.headers.get('upload-offset')) >= total) {
      return this.complete(total, null);
    }
    throw new Error('The server has not confirmed every chunk yet. Press Resume to continue.');
  }

  async sendTusChunk(start, end, partNumber) {
    const file = this.file;
    const blob = file.slice(start, end);
    const checksum = await sha256Base64(blob);

    return this.withRetry(async () => {
      const controller = new AbortController();
      this.controllers.add(controller);
      try {
        const response = await fetch(`/api/admin/uploads/${this.state.uploadId}`, {
          method: 'PATCH',
          credentials: 'same-origin',
          signal: controller.signal,
          headers: {
            'Tus-Resumable': '1.0.0',
            'Upload-Offset': String(start),
            'Upload-Checksum': `sha256 ${checksum}`,
            'X-Part-Number': String(partNumber),
            'Content-Type': 'application/offset+octet-stream'
          },
          body: blob
        });
        if (!response.ok) {
          let message = `Chunk rejected (${response.status}).`;
          try {
            const body = await response.json();
            if (body && body.error) message = body.error;
          } catch {
            /* keep default */
          }
          const error = new Error(message);
          error.status = response.status;
          throw error;
        }
        if (response.headers.get('x-upload-complete') === '1') {
          this.complete(file.size, response.headers.get('x-upload-sha256'));
        }
        const offset = Number(response.headers.get('upload-offset'));
        return Number.isFinite(offset) && offset > 0 ? offset : end;
      } finally {
        this.controllers.delete(controller);
      }
    }, `Chunk ${partNumber} failed.`);
  }

  /** Parallel parts straight to the bucket with presigned URLs. */
  async pumpCloud() {
    const file = this.file;
    const partSize = (this.plan && this.plan.chunkBytes) || DEFAULT_CHUNK;
    const parallel = Math.min(MAX_PARALLEL, (this.plan && this.plan.parallel) || MAX_PARALLEL);
    const totalParts = Math.ceil(file.size / partSize);
    if (!this.remoteParts) this.remoteParts = new Set();

    const pending = [];
    for (let partNumber = 1; partNumber <= totalParts; partNumber += 1) {
      if (!this.remoteParts.has(partNumber)) pending.push(partNumber);
    }

    let cursor = 0;
    let doneBytes = this.remoteParts.size * partSize;
    this.emit({ offset: Math.min(doneBytes, file.size) });

    await new Promise((resolve, reject) => {
      let active = 0;
      let failure = null;
      const launch = () => {
        if (this.stopped) return;
        if (failure) {
          if (active === 0) reject(failure);
          return;
        }
        while (active < parallel && cursor < pending.length) {
          const partNumber = pending[cursor];
          cursor += 1;
          active += 1;
          this.sendCloudPart(partNumber, partSize, file.size)
            .then((bytes) => {
              this.remoteParts.add(partNumber);
              doneBytes += bytes;
              this.emit({ offset: Math.min(doneBytes, file.size), parts: this.remoteParts.size, status: UPLOAD_STATUS.uploading, message: 'Uploading to cloud storage' });
            })
            .catch((err) => {
              failure = failure || err;
            })
            .finally(() => {
              active -= 1;
              if (active === 0 && (cursor >= pending.length || failure)) {
                if (failure) reject(failure);
                else resolve();
                return;
              }
              launch();
            });
        }
        if (active === 0 && cursor >= pending.length) resolve();
      };
      launch();
    });

    const { body } = await this.withRetry(
      () => this.request(`/api/admin/storage/sessions/${this.state.uploadId}/complete`, { method: 'POST' }),
      'Could not finalise the cloud upload.'
    );
    return this.complete(Number(body?.size) || file.size, null);
  }

  async sendCloudPart(partNumber, partSize, fileSize) {
    const file = this.file;
    const start = (partNumber - 1) * partSize;
    const end = Math.min(fileSize, start + partSize);
    const blob = file.slice(start, end);

    return this.withRetry(async () => {
      const { body } = await this.request(`/api/admin/storage/sessions/${this.state.uploadId}/parts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ partNumber })
      });
      if (!body || !body.url) throw new Error('Cloud storage did not return an upload URL.');
      const controller = new AbortController();
      this.controllers.add(controller);
      try {
        const response = await fetch(body.url, { method: 'PUT', body: blob, signal: controller.signal });
        if (!response.ok) {
          const error = new Error(`Cloud storage rejected part ${partNumber} (${response.status}).`);
          error.status = response.status;
          throw error;
        }
        return end - start;
      } finally {
        this.controllers.delete(controller);
      }
    }, `Part ${partNumber} failed.`);
  }

  complete(length, sha256) {
    if (this.fingerprint) clearStoredSession(this.fingerprint);
    this.sample = { at: 0, bytes: 0 };
    return this.emit({
      status: UPLOAD_STATUS.completed,
      message: 'Upload completed and verified',
      offset: length,
      length,
      progress: 100,
      speedBps: 0,
      etaSeconds: 0,
      sha256: sha256 || null
    });
  }
}
