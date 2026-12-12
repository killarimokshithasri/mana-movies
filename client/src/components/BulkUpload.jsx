import { useCallback, useEffect, useRef, useState } from 'react';
import { saveMovie } from '../api.js';
import { ResumableUpload, UPLOAD_STATUS, formatBytes, formatDuration, formatSpeed } from '../uploader.js';

const ACCEPT = '.mp4,.mkv,.mov,.avi,.webm,.m4v,.mpg,.mpeg,video/*';
const MAX_BYTES = 30 * 1024 * 1024 * 1024;
const CONCURRENCY = 2;

const STATUS_TEXT = {
  [UPLOAD_STATUS.idle]: 'Queued',
  [UPLOAD_STATUS.connecting]: 'Connecting',
  [UPLOAD_STATUS.uploading]: 'Uploading',
  [UPLOAD_STATUS.paused]: 'Paused',
  [UPLOAD_STATUS.reconnecting]: 'Reconnecting',
  [UPLOAD_STATUS.resuming]: 'Resuming',
  [UPLOAD_STATUS.completed]: 'Completed',
  [UPLOAD_STATUS.error]: 'Failed'
};

function titleFromFile(name) {
  const base = String(name || 'video').replace(/\.[^.]+$/, '').replace(/[._-]+/g, ' ').trim();
  return (base || 'Untitled upload').slice(0, 160);
}

/**
 * Queue several videos at once: each file becomes a draft movie, is uploaded with
 * the parallel resumable engine and is attached to its draft only after the
 * server (or bucket) confirms every chunk.
 */
export default function BulkUpload({ onCreated }) {
  const [items, setItems] = useState([]);
  const [storage, setStorage] = useState(null);
  const [running, setRunning] = useState(false);
  const [notice, setNotice] = useState('');
  const uploaders = useRef(new Map());
  const runningRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/admin/storage', { credentials: 'same-origin' })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (!cancelled && data) setStorage(data.storage || null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      uploaders.current.forEach((uploader) => uploader.dispose());
      uploaders.current.clear();
    };
  }, []);

  const patch = useCallback((key, changes) => {
    setItems((current) => current.map((item) => (item.key === key ? { ...item, ...changes } : item)));
  }, []);

  const addFiles = (fileList) => {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const accepted = [];
    const rejected = [];
    files.forEach((file) => {
      if (file.size <= 0) rejected.push(`${file.name} (empty file)`);
      else if (file.size > MAX_BYTES) rejected.push(`${file.name} (larger than 30 GB)`);
      else accepted.push(file);
    });

    const created = accepted.map((file) => {
      const key = `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2, 8)}`;
      const uploader = new ResumableUpload({
        onUpdate: (snapshot) => patch(key, { snap: snapshot })
      });
      uploader.attach(file);
      uploaders.current.set(key, uploader);
      return { key, file, snap: uploader.snapshot(), phase: 'queued', movieId: null, error: '' };
    });

    if (created.length) setItems((current) => [...current, ...created]);
    setNotice(
      rejected.length
        ? `Skipped ${rejected.length} file(s): ${rejected.join(', ')}.`
        : created.length
          ? `Added ${created.length} file(s) to the queue.`
          : ''
    );
  };

  const attachToMovie = async (item) => {
    const uploadId = item.snap.uploadId;
    const formData = new FormData();
    formData.append('title', titleFromFile(item.file.name));
    formData.append('status', 'draft');
    formData.append('uploadId', uploadId);
    const data = await saveMovie({ id: item.movieId, formData, onProgress: () => {} });
    return data?.movie || null;
  };

  const runItem = async (item) => {
    const uploader = uploaders.current.get(item.key);
    if (!uploader) return;
    try {
      let movieId = item.movieId;
      if (!movieId) {
        const formData = new FormData();
        formData.append('title', titleFromFile(item.file.name));
        formData.append('status', 'draft');
        const data = await saveMovie({ formData, onProgress: () => {} });
        movieId = data?.movie?.id || null;
        if (!movieId) throw new Error('Could not create the draft movie entry.');
        patch(item.key, { movieId, phase: 'uploading' });
      }

      await uploader.start();
      const snap = uploader.snapshot();
      if (snap.status !== UPLOAD_STATUS.completed) {
        patch(item.key, {
          phase: snap.status === UPLOAD_STATUS.paused ? 'paused' : 'error',
          error: snap.message || 'Upload did not finish.'
        });
        return;
      }

      patch(item.key, { phase: 'attaching' });
      const movie = await attachToMovie({ ...item, snap, movieId });
      patch(item.key, { phase: 'saved', error: '' });
      if (movie && onCreated) onCreated(movie);
    } catch (err) {
      patch(item.key, { phase: 'error', error: err.message || 'Upload failed.' });
    }
  };

  const startAll = async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    setRunning(true);
    setNotice('');

    const queue = items.filter((item) => ['queued', 'error', 'paused'].includes(item.phase));
    let cursor = 0;

    const worker = async () => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= queue.length) return;
        await runItem(queue[index]);
      }
    };

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length || 1) }, worker));
    runningRef.current = false;
    setRunning(false);
  };

  const pause = (item) => {
    const uploader = uploaders.current.get(item.key);
    if (!uploader) return;
    uploader.pause();
    patch(item.key, { phase: 'paused' });
  };

  const resume = async (item) => {
    const uploader = uploaders.current.get(item.key);
    if (!uploader) return;
    patch(item.key, { phase: 'uploading', error: '' });
    await uploader.resume();
    const snap = uploader.snapshot();
    if (snap.status === UPLOAD_STATUS.completed) {
      patch(item.key, { phase: 'attaching' });
      try {
        const movie = await attachToMovie({ ...item, snap });
        patch(item.key, { phase: 'saved' });
        if (movie && onCreated) onCreated(movie);
      } catch (err) {
        patch(item.key, { phase: 'error', error: err.message });
      }
    } else if (snap.status !== UPLOAD_STATUS.paused) {
      patch(item.key, { phase: 'error', error: snap.message });
    }
  };

  const remove = async (item) => {
    const uploader = uploaders.current.get(item.key);
    if (uploader) await uploader.cancel();
    uploaders.current.delete(item.key);
    setItems((current) => current.filter((entry) => entry.key !== item.key));
  };

  const pending = items.filter((item) => ['queued', 'error', 'paused'].includes(item.phase));
  const saved = items.filter((item) => item.phase === 'saved');

  return (
    <div className="card">
      <h2 className="card-title">Bulk video upload</h2>
      <p className="muted-text">
        Select several videos at once. Each file becomes its own draft movie, uploads in parallel chunks and is only
        attached after every chunk is verified.
      </p>

      {storage ? (
        <div className="storage-card">
          <div>
            <span>Storage</span>
            <strong>{storage.cloudConfigured ? storage.provider || 'Cloud storage' : 'Server storage'}</strong>
          </div>
          <div>
            <span>Max file size</span>
            <strong>{formatBytes(storage.maxVideoBytes || MAX_BYTES)}</strong>
          </div>
          <div>
            <span>Chunk size</span>
            <strong>{formatBytes(storage.chunkBytes || storage.partBytes || 8 * 1024 * 1024)}</strong>
          </div>
          <div>
            <span>Parallel chunks</span>
            <strong>{storage.parallelChunks || 4}</strong>
          </div>
        </div>
      ) : null}

      <div className="bulk-actions">
        <label className="btn btn-outline btn-sm" htmlFor="bulk-input">
          Choose videos from computer
        </label>
        <input
          id="bulk-input"
          className="file-input"
          type="file"
          accept={ACCEPT}
          multiple
          onChange={(event) => {
            addFiles(event.target.files);
            event.target.value = '';
          }}
        />
        <button type="button" className="btn btn-primary btn-sm" onClick={startAll} disabled={running || !pending.length}>
          {running ? 'Uploading…' : `Start upload${pending.length === 1 ? '' : 's'}${pending.length ? ` (${pending.length})` : ''}`}
        </button>
        {saved.length ? <span className="hint">{saved.length} uploaded as drafts — open Manage movies to publish.</span> : null}
      </div>

      {notice ? <p className="hint">{notice}</p> : null}

      {items.length ? (
        <ul className="bulk-list">
          {items.map((item) => {
            const snap = item.snap;
            const percent = Math.round(snap.progress || 0);
            return (
              <li className="bulk-item" key={item.key}>
                <div className="bulk-row">
                  <span className="bulk-name" title={item.file.name}>
                    {item.file.name}
                  </span>
                  <span className={`bulk-state bulk-${item.phase}`}>
                    {item.phase === 'saved' ? 'Saved as draft' : item.phase === 'attaching' ? 'Attaching' : STATUS_TEXT[snap.status] || 'Queued'}
                  </span>
                  <span className="bulk-size">
                    {formatBytes(snap.offset || 0)} / {formatBytes(item.file.size)}
                  </span>
                </div>

                <div className="bar">
                  <div className="bar-fill" style={{ width: `${percent}%` }} />
                </div>

                <div className="bulk-row bulk-meta">
                  <span>{percent}%</span>
                  {snap.speedBps ? <span>{formatSpeed(snap.speedBps)}</span> : null}
                  {snap.etaSeconds ? <span>{formatDuration(snap.etaSeconds)} left</span> : null}
                  <span className="bulk-buttons">
                    {['uploading', 'connecting', 'reconnecting', 'resuming'].includes(item.phase) ||
                    [UPLOAD_STATUS.uploading, UPLOAD_STATUS.connecting, UPLOAD_STATUS.reconnecting, UPLOAD_STATUS.resuming].includes(snap.status) ? (
                      <button type="button" className="btn btn-outline btn-xs" onClick={() => pause(item)}>
                        Pause
                      </button>
                    ) : null}
                    {item.phase === 'paused' || snap.status === UPLOAD_STATUS.error ? (
                      <button type="button" className="btn btn-outline btn-xs" onClick={() => resume(item)}>
                        Resume
                      </button>
                    ) : null}
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => remove(item)}>
                      Remove
                    </button>
                  </span>
                </div>

                {item.error ? <p className="form-error">{item.error}</p> : null}
                {snap.message && snap.status !== UPLOAD_STATUS.uploading ? <p className="hint">{snap.message}</p> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
