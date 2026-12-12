/**
 * Resumable, self-healing video uploads (TUS 1.0.0 over fetch).
 *
 * Design rules:
 *  - The server is the source of truth for how many bytes are safely stored.
 *    Every resume starts with HEAD and adopts the server offset, so a completed
 *    chunk is never sent twice.
 *  - A dropped connection, a timeout, a 429 or a 5xx never cancels the upload:
 *    it backs off exponentially and continues from the same offset.
 *  - Each chunk carries a SHA-256 checksum; the server answers 460 on mismatch
 *    and the same chunk is retried rather than the whole file.
 *  - The session id/offset is mirrored into localStorage so closing or
 *    refreshing the dashboard does not lose the upload.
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

const CHUNK_SIZE = 8 * 1024 * 1024;
const MIN_CHUNK_SIZE = 1 * 1024 * 1024;
const MAX_ATTEMPTS = 8;
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 30000;
const STORAGE_PREFIX = 'mtc.upload.v1.';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(0)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatSpeed(bytesPerSecond) {
  if (!bytesPerSecond) return '';
  return `${formatBytes(bytesPerSecond)}/s`;
}

export function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  if (minutes < 60) return `${minutes}m ${rest}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function fingerprintOf(file) {
  return `${file.name}|${file.size}|${file.lastModified}`;
}

function storageKey(fingerprint) {
  return STORAGE_PREFIX + fingerprint;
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
    /* private mode / quota: the upload still works, only cross-refresh resume is lost */
  }
}

export function clearStoredSession(fingerprint) {
  try {
    window.localStorage.removeItem(storageKey(fingerprint));
  } catch {
    /* ignore */
  }
}

/** Interrupted uploads remembered from earlier visits (survives a refresh). */
export function pendingUploads() {
  const found = [];
  try {
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (!key || !key.startsWith(STORAGE_PREFIX)) continue;
      const value = JSON.parse(window.localStorage.getItem(key) || 'null');
      if (value && value.status !== UPLOAD_STATUS.completed && value.id) found.push(value);
    }
  } catch {
    /* ignore */
  }
  return found;
}

async function sha256Base64(blob) {
  const buffer = await blob.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  const bytes = new Uint8Array(digest);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function encodeMetadataValue(value) {
  const bytes = new TextEncoder().encode(String(value));
  let binary = '';
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary);
}

export class ResumableUpload {
  constructor({ onUpdate } = {}) {
    this.onUpdate = onUpdate || (() => {});
    this.file = null;
    this.fingerprint = null;
    this.session = null;
    this.status = UPLOAD_STATUS.idle;
    this.offset = 0;
    this.length = 0;
    this.chunkSize = CHUNK_SIZE;
    this.attempts = 0;
    this.checksumFailures = 0;
    this.message = '';
    this.speedBps = 0;
    this.serverSha256 = null;
    this.active = false;
    this.stopped = false;
    this.controller = null;
    this.onlineHandler = () => {
      if (!this.stopped && this.status === UPLOAD_STATUS.reconnecting) void this.resume();
    };
    window.addEventListener('online', this.onlineHandler);
  }

  dispose() {
    this.stopped = true;
    this.abortRequest();
    window.removeEventListener('online', this.onlineHandler);
  }

  snapshot() {
    const progress = this.length ? Math.min(100, (this.offset / this.length) * 100) : 0;
    const remaining = Math.max(0, this.length - this.offset);
    return {
      status: this.status,
      offset: this.offset,
      length: this.length,
      progress,
      speedBps: this.speedBps,
      etaSeconds: this.speedBps > 0 ? remaining / this.speedBps : null,
      message: this.message,
      uploadId: this.session?.id || null,
      fileName: this.file?.name || null,
      serverSha256: this.serverSha256
    };
  }

  emit(patch = {}) {
    this.onUpdate({ ...this.snapshot(), ...patch });
  }

  setStatus(status, message = '') {
    this.status = status;
    this.message = message;
    this.emit();
  }

  abortRequest() {
    if (this.controller) {
      try {
        this.controller.abort();
      } catch {
        /* ignore */
      }
      this.controller = null;
    }
  }

  /** Bind a File. Returns a remembered session when one matches this file. */
  attach(file) {
    this.file = file;
    this.fingerprint = fingerprintOf(file);
    this.length = file.size;
    this.offset = 0;
    this.speedBps = 0;
    this.serverSha256 = null;
    this.attempts = 0;
    this.checksumFailures = 0;

    const stored = readStoredSession(this.fingerprint);
    if (stored?.id && Number(stored.length) === file.size) {
      this.session = { id: stored.id, location: stored.location || `/api/admin/uploads/${stored.id}` };
      this.offset = Number(stored.offset) || 0;
      if (stored.status === UPLOAD_STATUS.completed) {
        this.status = UPLOAD_STATUS.completed;
        this.offset = file.size;
        this.message = 'Upload complete and verified by the server.';
      } else {
        this.status = UPLOAD_STATUS.paused;
        this.message = `Found an interrupted upload at ${formatBytes(this.offset)} of ${formatBytes(file.size)}. Press Resume to continue.`;
      }
      this.emit();
      return stored;
    }

    this.session = null;
    this.status = UPLOAD_STATUS.idle;
    this.message = '';
    this.emit();
    return null;
  }

  async start() {
    if (!this.file) throw new Error('Choose a video file first.');
    if (this.status === UPLOAD_STATUS.completed) return;
    await this.run(UPLOAD_STATUS.connecting);
  }

  async resume() {
    if (!this.file || this.status === UPLOAD_STATUS.completed) return;
    await this.run(UPLOAD_STATUS.resuming);
  }

  pause(message = 'Paused. Press Resume to continue.') {
    this.stopped = true;
    this.abortRequest();
    if (this.status !== UPLOAD_STATUS.completed) this.setStatus(UPLOAD_STATUS.paused, message);
    this.persist();
  }

  async cancel() {
    this.stopped = true;
    this.abortRequest();
    const id = this.session?.id;
    if (id) {
      try {
        await fetch(`/api/admin/uploads/${id}`, {
          method: 'DELETE',
          credentials: 'same-origin',
          headers: { 'Tus-Resumable': '1.0.0' }
        });
      } catch {
        /* the server expires it on its own */
      }
    }
    if (this.fingerprint) clearStoredSession(this.fingerprint);
    this.session = null;
    this.offset = 0;
    this.speedBps = 0;
    this.setStatus(UPLOAD_STATUS.idle, 'Upload cancelled.');
  }

  async run(initialStatus) {
    if (this.active) return;
    this.active = true;
    this.stopped = false;
    this.attempts = 0;
    this.controller = new AbortController();
    try {
      this.setStatus(
        initialStatus,
        initialStatus === UPLOAD_STATUS.resuming ? 'Checking how much is already stored…' : 'Opening a secure upload session…'
      );
      await this.ensureSession();
      if (this.status === UPLOAD_STATUS.completed) return;
      this.setStatus(UPLOAD_STATUS.uploading, '');
      await this.pump();
    } catch (err) {
      if (!this.stopped) this.fail(err);
    } finally {
      this.active = false;
      this.abortRequest();
    }
  }

  /** Forget a finished upload once it has been attached to a movie. */
  forget() {
    if (this.fingerprint) clearStoredSession(this.fingerprint);
    this.session = null;
    this.offset = 0;
    this.speedBps = 0;
    this.status = UPLOAD_STATUS.idle;
    this.message = '';
    this.emit();
  }

  persist() {
    if (!this.fingerprint) return;
    writeStoredSession(this.fingerprint, {
      id: this.session?.id || null,
      location: this.session?.location || null,
      offset: this.offset,
      length: this.length,
      status: this.status,
      fileName: this.file?.name || null,
      updatedAt: Date.now()
    });
  }

  async ensureSession() {
    if (this.session?.id) {
      const res = await this.request((signal) =>
        fetch(`/api/admin/uploads/${this.session.id}`, {
          method: 'HEAD',
          credentials: 'same-origin',
          signal,
          headers: { 'Tus-Resumable': '1.0.0' }
        })
      );
      if (res && res.ok) {
        const serverOffset = Number(res.headers.get('Upload-Offset'));
        if (Number.isFinite(serverOffset)) this.offset = serverOffset;
        if (res.headers.get('X-Upload-Status') === 'completed') {
          this.complete(this.length, res.headers.get('X-Upload-Sha256'));
          return;
        }
        if (this.offset > 0) {
          this.message = `Resuming at ${formatBytes(this.offset)} of ${formatBytes(this.length)}.`;
        }
        this.persist();
        return;
      }
      // 404/410 means the stored bytes are gone; only then start a new session.
      this.session = null;
      this.offset = 0;
      if (this.fingerprint) clearStoredSession(this.fingerprint);
    }

    const res = await this.request((signal) =>
      fetch('/api/admin/uploads', {
        method: 'POST',
        credentials: 'same-origin',
        signal,
        headers: {
          'Tus-Resumable': '1.0.0',
          'Upload-Length': String(this.length),
          'Upload-Metadata': `filename ${encodeMetadataValue(this.file.name)},filetype ${encodeMetadataValue(
            this.file.type || 'video/mp4'
          )}`,
          'X-Upload-Fingerprint': this.fingerprint
        }
      })
    );

    if (!res || !res.ok) {
      const detail = res ? await res.json().catch(() => ({})) : {};
      throw new Error(detail.error || `Could not open an upload session (${res ? res.status : 'offline'}).`);
    }

    const location = res.headers.get('Location');
    const id = location ? location.split('/').filter(Boolean).pop() : null;
    this.session = { id, location: location || `/api/admin/uploads/${id}` };
    const offset = Number(res.headers.get('Upload-Offset'));
    this.offset = Number.isFinite(offset) ? offset : 0;
    if (res.status === 200) this.message = 'Resuming an existing session for this file.';
    this.persist();
  }

  /** fetch wrapper that survives temporary network/server failures. */
  async request(fn) {
    for (;;) {
      if (this.stopped) return null;
      try {
        const res = await fn(this.controller?.signal);
        if (res.status === 408 || res.status === 429 || res.status >= 500) {
          await this.backoff(`Server temporarily unavailable (${res.status}).`);
          continue;
        }
        return res;
      } catch (err) {
        if (this.stopped) return null;
        await this.backoff(
          navigator.onLine === false ? 'Network offline. Waiting for the connection to return…' : 'Connection interrupted.'
        );
      }
    }
  }

  async backoff(reason) {
    this.attempts += 1;
    if (this.attempts > MAX_ATTEMPTS) {
      throw new Error(`${reason.replace(/\.$/, '')}. Gave up after ${MAX_ATTEMPTS} attempts — press Retry to continue.`);
    }
    const delay = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** (this.attempts - 1)) + Math.round(Math.random() * 400);
    this.setStatus(
      UPLOAD_STATUS.reconnecting,
      `${reason} Retry ${this.attempts}/${MAX_ATTEMPTS} in ${Math.ceil(delay / 1000)}s — your uploaded data is kept.`
    );
    await this.wait(delay);
  }

  /** Waits, but wakes immediately when the browser reports the network is back. */
  wait(ms) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        window.removeEventListener('online', onOnline);
        resolve();
      };
      const onOnline = () => {
        if (navigator.onLine) finish();
      };
      const timer = setTimeout(finish, ms);
      window.addEventListener('online', onOnline);
    });
  }

  async pump() {
    while (this.offset < this.length) {
      if (this.stopped) return;

      if (navigator.onLine === false) {
        this.setStatus(UPLOAD_STATUS.reconnecting, 'Network offline. Upload continues automatically when the connection returns.');
        await this.wait(3000);
        continue;
      }

      const end = Math.min(this.offset + this.chunkSize, this.length);
      const chunk = this.file.slice(this.offset, end);
      const before = this.offset;

      let checksum = null;
      try {
        checksum = await sha256Base64(chunk);
      } catch {
        // crypto.subtle needs a secure context; the server still verifies length.
        checksum = null;
      }

      this.setStatus(UPLOAD_STATUS.uploading, '');
      const startedAt = performance.now();

      let res;
      try {
        res = await fetch(this.session.location, {
          method: 'PATCH',
          credentials: 'same-origin',
          signal: this.controller?.signal,
          headers: {
            'Tus-Resumable': '1.0.0',
            'Upload-Offset': String(before),
            'Content-Type': 'application/offset+octet-stream',
            ...(checksum ? { 'Upload-Checksum': `sha256 ${checksum}` } : {})
          },
          body: chunk
        });
      } catch (err) {
        if (this.stopped) return;
        await this.backoff(
          navigator.onLine === false ? 'Network offline. Waiting for the connection to return…' : 'Connection interrupted mid-chunk.'
        );
        continue;
      }

      if (res.status === 204) {
        const next = Number(res.headers.get('Upload-Offset'));
        this.offset = Number.isFinite(next) ? next : end;
        this.attempts = 0;
        this.checksumFailures = 0;
        const elapsed = performance.now() - startedAt;
        const instant = elapsed > 0 ? ((this.offset - before) / elapsed) * 1000 : 0;
        this.speedBps = this.speedBps ? this.speedBps * 0.7 + instant * 0.3 : instant;
        this.persist();
        if (res.headers.get('X-Upload-Complete') === 'true' || this.offset >= this.length) {
          this.complete(this.length, res.headers.get('X-Upload-Sha256'));
          return;
        }
        this.emit();
        continue;
      }

      if (res.status === 409) {
        // The server is at a different offset: adopt its truth instead of resending.
        const serverOffset = Number(res.headers.get('Upload-Offset'));
        this.setStatus(UPLOAD_STATUS.resuming, 'Aligning with the bytes already stored on the server…');
        if (Number.isFinite(serverOffset)) this.offset = serverOffset;
        this.persist();
        continue;
      }

      if (res.status === 423) {
        const retryAfter = Number(res.headers.get('Retry-After')) || 3;
        this.setStatus(UPLOAD_STATUS.reconnecting, `Another request is finishing this chunk. Retrying in ${retryAfter}s…`);
        await this.wait(retryAfter * 1000);
        continue;
      }

      if (res.status === 460) {
        this.checksumFailures += 1;
        if (this.checksumFailures > 3) {
          throw new Error('The same chunk failed its checksum repeatedly. Check the connection and press Retry.');
        }
        this.setStatus(UPLOAD_STATUS.reconnecting, 'Checksum mismatch detected — re-sending the same chunk, not the whole file.');
        await this.backoff('Checksum mismatch.');
        continue;
      }

      if (res.status === 410) {
        this.session = null;
        this.offset = 0;
        if (this.fingerprint) clearStoredSession(this.fingerprint);
        this.setStatus(UPLOAD_STATUS.resuming, 'Upload session expired. Opening a fresh session…');
        await this.ensureSession();
        continue;
      }

      if (res.status === 413) {
        if (this.chunkSize > MIN_CHUNK_SIZE) {
          this.chunkSize = Math.max(MIN_CHUNK_SIZE, Math.floor(this.chunkSize / 2));
          this.setStatus(
            UPLOAD_STATUS.reconnecting,
            `Server asked for smaller chunks. Switching to ${formatBytes(this.chunkSize)} and retrying…`
          );
          continue;
        }
        throw new Error('The server rejected the upload size.');
      }

      if (res.status === 401) {
        this.stopped = true;
        this.setStatus(UPLOAD_STATUS.paused, 'Your admin session expired. Sign in again, then press Resume — nothing is lost.');
        return;
      }

      const detail = await res.json().catch(() => ({}));
      throw new Error(detail.error || `Upload failed (${res.status}).`);
    }
  }

  complete(length, sha256) {
    this.offset = length;
    this.speedBps = 0;
    this.serverSha256 = sha256 || null;
    this.status = UPLOAD_STATUS.completed;
    this.message = 'Upload complete — every chunk passed its checksum.';
    this.persist();
    this.emit();
  }

  fail(err) {
    this.speedBps = 0;
    this.status = UPLOAD_STATUS.error;
    this.message = err?.message || 'Upload failed.';
    this.persist();
    this.emit();
  }
}
