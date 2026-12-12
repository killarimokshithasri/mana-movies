import { useEffect, useRef, useState } from 'react';
import { formatBytes, saveMovie } from '../api.js';
import {
  ResumableUpload,
  UPLOAD_STATUS,
  formatDuration,
  formatSpeed,
  pendingUploads
} from '../uploader.js';

const EMPTY = {
  title: '',
  description: '',
  year: '',
  language: 'Telugu',
  genre: '',
  director: '',
  cast: '',
  duration: '',
  status: 'draft'
};

const MAX_VIDEO_BYTES = 30 * 1024 * 1024 * 1024;
const IN_FLIGHT = [UPLOAD_STATUS.connecting, UPLOAD_STATUS.uploading, UPLOAD_STATUS.resuming, UPLOAD_STATUS.reconnecting];

const STATUS_LABEL = {
  [UPLOAD_STATUS.idle]: 'Ready',
  [UPLOAD_STATUS.connecting]: 'Connecting…',
  [UPLOAD_STATUS.uploading]: 'Uploading',
  [UPLOAD_STATUS.paused]: 'Paused',
  [UPLOAD_STATUS.reconnecting]: 'Reconnecting',
  [UPLOAD_STATUS.resuming]: 'Resuming',
  [UPLOAD_STATUS.completed]: 'Completed',
  [UPLOAD_STATUS.error]: 'Upload failed'
};

const EMPTY_UPLOAD = {
  status: UPLOAD_STATUS.idle,
  progress: 0,
  offset: 0,
  length: 0,
  speedBps: 0,
  etaSeconds: null,
  message: '',
  uploadId: null,
  fileName: null
};

export default function MovieForm({ movie, onSaved, onCancel }) {
  const editing = Boolean(movie);
  const [fields, setFields] = useState(EMPTY);
  const [posterFile, setPosterFile] = useState(null);
  const [videoFile, setVideoFile] = useState(null);
  const [posterPreview, setPosterPreview] = useState('');
  const [removePoster, setRemovePoster] = useState(false);
  const [removeVideo, setRemoveVideo] = useState(false);
  const [upload, setUpload] = useState(EMPTY_UPLOAD);
  const [interrupted, setInterrupted] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const posterInput = useRef(null);
  const videoInput = useRef(null);
  const uploaderRef = useRef(null);

  useEffect(() => {
    const uploader = new ResumableUpload({ onUpdate: (state) => setUpload(state) });
    uploaderRef.current = uploader;
    setInterrupted(pendingUploads());
    return () => uploader.dispose();
  }, []);

  useEffect(() => {
    if (movie) {
      setFields({
        title: movie.title || '',
        description: movie.description || '',
        year: movie.year ? String(movie.year) : '',
        language: movie.language || 'Telugu',
        genre: movie.genre || '',
        director: movie.director || '',
        cast: movie.cast || '',
        duration: movie.duration || '',
        status: movie.status || 'draft'
      });
      setPosterPreview(movie.posterUrl || '');
    } else {
      setFields(EMPTY);
      setPosterPreview('');
    }
    setPosterFile(null);
    setVideoFile(null);
    setRemovePoster(false);
    setRemoveVideo(false);
    setUpload(EMPTY_UPLOAD);
    setError('');
    setSuccess('');
  }, [movie]);

  useEffect(() => {
    if (!posterFile) return undefined;
    const url = URL.createObjectURL(posterFile);
    setPosterPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [posterFile]);

  const set = (key) => (event) => setFields((prev) => ({ ...prev, [key]: event.target.value }));

  const inFlight = IN_FLIGHT.includes(upload.status);
  const videoUploaded = upload.status === UPLOAD_STATUS.completed && Boolean(upload.uploadId);

  const chooseVideo = (file) => {
    setError('');
    setSuccess('');
    if (!file) return;
    if (file.size === 0) {
      setError('That video file is empty.');
      return;
    }
    if (file.size > MAX_VIDEO_BYTES) {
      setError('Videos can be up to 30 GB. Please split larger files before uploading.');
      return;
    }

    setVideoFile(file);
    setRemoveVideo(false);

    const uploader = uploaderRef.current;
    if (!uploader) return;
    // A remembered session for this exact file resumes from the stored offset.
    uploader.attach(file);
    setInterrupted(pendingUploads());
    void uploader.start();
  };

  const cancelUpload = () => {
    const uploader = uploaderRef.current;
    if (uploader) void uploader.cancel();
    setVideoFile(null);
    setUpload(EMPTY_UPLOAD);
    if (videoInput.current) videoInput.current.value = '';
  };

  const submit = async (event) => {
    event.preventDefault();
    if (busy) return;
    setError('');
    setSuccess('');

    if (!fields.title.trim()) {
      setError('Movie title is required.');
      return;
    }
    if (fields.year) {
      const year = Number(fields.year);
      if (!Number.isInteger(year) || year < 1900 || year > 2100) {
        setError('Release year must be between 1900 and 2100.');
        return;
      }
    }
    if (videoFile && !videoUploaded) {
      setError(
        'The video has not finished uploading. Wait for it to complete, or press Resume — the movie is not saved with a partial video.'
      );
      return;
    }

    const formData = new FormData();
    Object.entries(fields).forEach(([key, value]) => formData.append(key, value));
    if (posterFile) formData.append('poster', posterFile);
    if (removePoster) formData.append('removePoster', '1');
    if (removeVideo) formData.append('removeVideo', '1');
    // The video is never sent again here: the server attaches the upload session
    // whose bytes are already stored and checksum-verified.
    if (videoUploaded) formData.append('uploadId', upload.uploadId);

    setBusy(true);
    try {
      const data = await saveMovie({
        id: editing ? movie.id : undefined,
        formData,
        onProgress: () => {}
      });
      setSuccess(editing ? 'Movie updated successfully.' : 'Movie saved successfully.');
      if (uploaderRef.current) uploaderRef.current.forget();
      setVideoFile(null);
      setPosterFile(null);
      setUpload(EMPTY_UPLOAD);
      if (posterInput.current) posterInput.current.value = '';
      if (videoInput.current) videoInput.current.value = '';
      if (onSaved) onSaved(data.movie);
    } catch (err) {
      setError(err.message || 'Could not save the movie.');
    } finally {
      setBusy(false);
    }
  };

  const percent = Math.round(upload.progress);
  const showUpload = upload.status !== UPLOAD_STATUS.idle;

  return (
    <form className="movie-form" onSubmit={submit}>
      <div className="form-grid">
        <div className="form-main">
          <div className="card">
            <h2 className="card-title">Movie information</h2>

            <label className="field">
              <span className="label">
                Movie title <span className="req">*</span>
              </span>
              <input
                className="input"
                value={fields.title}
                onChange={set('title')}
                maxLength={160}
                placeholder="e.g. Baahubali: The Beginning"
                required
                disabled={busy}
              />
            </label>

            <label className="field">
              <span className="label">Description</span>
              <textarea
                className="input textarea"
                rows={5}
                value={fields.description}
                onChange={set('description')}
                maxLength={4000}
                placeholder="Short synopsis of the movie…"
                disabled={busy}
              />
            </label>

            <div className="form-row">
              <label className="field">
                <span className="label">Release year</span>
                <input
                  className="input"
                  type="number"
                  min="1900"
                  max="2100"
                  value={fields.year}
                  onChange={set('year')}
                  placeholder="2024"
                  disabled={busy}
                />
              </label>
              <label className="field">
                <span className="label">Language</span>
                <input
                  className="input"
                  value={fields.language}
                  onChange={set('language')}
                  maxLength={60}
                  placeholder="Telugu"
                  disabled={busy}
                />
              </label>
            </div>

            <div className="form-row">
              <label className="field">
                <span className="label">Genre</span>
                <input
                  className="input"
                  value={fields.genre}
                  onChange={set('genre')}
                  maxLength={120}
                  placeholder="Action, Drama"
                  disabled={busy}
                />
              </label>
              <label className="field">
                <span className="label">Duration</span>
                <input
                  className="input"
                  value={fields.duration}
                  onChange={set('duration')}
                  maxLength={40}
                  placeholder="2h 45m"
                  disabled={busy}
                />
              </label>
            </div>

            <div className="form-row">
              <label className="field">
                <span className="label">Director</span>
                <input
                  className="input"
                  value={fields.director}
                  onChange={set('director')}
                  maxLength={160}
                  placeholder="S. S. Rajamouli"
                  disabled={busy}
                />
              </label>
              <label className="field">
                <span className="label">Cast</span>
                <input
                  className="input"
                  value={fields.cast}
                  onChange={set('cast')}
                  maxLength={400}
                  placeholder="Prabhas, Rana Daggubati"
                  disabled={busy}
                />
              </label>
            </div>
          </div>

          <div className="card">
            <h2 className="card-title">Media uploads</h2>

            <div className="upload-block">
              <div className="upload-head">
                <span className="label">Movie poster</span>
                <span className="hint">JPG, PNG, WEBP, GIF or AVIF · up to 20 MB</span>
              </div>
              <div className="upload-body">
                <div className="poster-preview">
                  {posterPreview && !removePoster ? (
                    <img src={posterPreview} alt="Poster preview" />
                  ) : (
                    <span>No poster</span>
                  )}
                </div>
                <div className="upload-actions">
                  <input
                    ref={posterInput}
                    id="poster-input"
                    className="file-input"
                    type="file"
                    accept="image/jpeg,image/png,image/webp,image/gif,image/avif"
                    onChange={(event) => {
                      setPosterFile(event.target.files?.[0] || null);
                      setRemovePoster(false);
                    }}
                    disabled={busy}
                  />
                  <label htmlFor="poster-input" className="btn btn-outline btn-sm">
                    Choose poster from computer
                  </label>
                  {posterFile ? <span className="file-name">{posterFile.name}</span> : null}
                  {editing && movie?.hasPoster && !posterFile ? (
                    <label className="checkline">
                      <input
                        type="checkbox"
                        checked={removePoster}
                        onChange={(event) => setRemovePoster(event.target.checked)}
                        disabled={busy}
                      />
                      Remove existing poster
                    </label>
                  ) : null}
                </div>
              </div>
            </div>

            <div className="upload-block">
              <div className="upload-head">
                <span className="label">Movie video file</span>
                <span className="hint">MP4, MKV, MOV, AVI or WEBM · up to 30 GB · parallel resumable upload</span>
              </div>
              <div className="upload-actions">
                <input
                  ref={videoInput}
                  id="video-input"
                  className="file-input"
                  type="file"
                  accept="video/mp4,video/webm,video/ogg,video/quicktime,video/x-m4v,video/mpeg,video/x-matroska,video/x-msvideo,video/avi,.mp4,.mkv,.mov,.avi,.webm,.m4v,.mpg,.mpeg"
                  onChange={(event) => chooseVideo(event.target.files?.[0] || null)}
                  disabled={busy}
                />
                <label htmlFor="video-input" className="btn btn-outline btn-sm">
                  Choose video from computer
                </label>
                {videoFile ? (
                  <span className="file-name">
                    {videoFile.name} · {formatBytes(videoFile.size)}
                  </span>
                ) : editing && movie?.hasVideo ? (
                  <span className="file-name">Current video · {formatBytes(movie.videoSize)}</span>
                ) : (
                  <span className="hint">No video attached</span>
                )}
                {editing && movie?.hasVideo && !videoFile ? (
                  <label className="checkline">
                    <input
                      type="checkbox"
                      checked={removeVideo}
                      onChange={(event) => setRemoveVideo(event.target.checked)}
                      disabled={busy}
                    />
                    Remove existing video
                  </label>
                ) : null}
              </div>

              {showUpload ? (
                <div className={`upload-status is-${upload.status}`}>
                  <div className="upload-status-head">
                    <span className="upload-dot" aria-hidden="true" />
                    <strong>{STATUS_LABEL[upload.status] || upload.status}</strong>
                    <span className="upload-percent">{percent}%</span>
                  </div>
                  <div
                    className="progress-bar"
                    role="progressbar"
                    aria-valuenow={percent}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-label="Video upload progress"
                  >
                    <span style={{ width: `${percent}%` }} />
                  </div>
                  <div className="upload-meta">
                    <span>
                      {formatBytes(upload.offset)} of {formatBytes(upload.length)}
                    </span>
                    {upload.speedBps ? <span>{formatSpeed(upload.speedBps)}</span> : null}
                    {upload.etaSeconds ? <span>{formatDuration(upload.etaSeconds)} left</span> : null}
                  </div>
                  {upload.message ? <p className="upload-msg">{upload.message}</p> : null}
                  <div className="upload-controls">
                    {upload.status === UPLOAD_STATUS.uploading ? (
                      <button
                        type="button"
                        className="btn btn-outline btn-sm"
                        onClick={() => uploaderRef.current?.pause()}
                        disabled={busy}
                      >
                        Pause
                      </button>
                    ) : null}
                    {upload.status === UPLOAD_STATUS.paused || upload.status === UPLOAD_STATUS.error ? (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => void uploaderRef.current?.resume()}
                        disabled={busy}
                      >
                        {upload.status === UPLOAD_STATUS.error ? 'Retry' : 'Resume'}
                      </button>
                    ) : null}
                    {upload.status !== UPLOAD_STATUS.completed ? (
                      <button type="button" className="btn btn-ghost btn-sm" onClick={cancelUpload} disabled={busy}>
                        Cancel upload
                      </button>
                    ) : (
                      <span className="badge badge-published">Checksum verified</span>
                    )}
                  </div>
                </div>
              ) : null}

              {interrupted.length ? (
                <div className="notice notice-warning upload-resume-note">
                  <strong>
                    Interrupted upload{interrupted.length > 1 ? 's' : ''} found on this computer
                  </strong>
                  <ul>
                    {interrupted.map((item) => (
                      <li key={item.id}>
                        {item.fileName || 'video'} —{' '}
                        {item.length ? Math.round((item.offset / item.length) * 100) : 0}% saved (
                        {formatBytes(item.offset)} of {formatBytes(item.length)})
                      </li>
                    ))}
                  </ul>
                  <p>
                    Choose the same file again and it continues from the saved position — completed chunks are
                    never sent twice.
                  </p>
                </div>
              ) : null}
            </div>

            <p className="hint legal-hint">
              Upload only content you own or are authorised to distribute. Videos are sent in verified chunks and
              can resume after a dropped connection, a slow link or a page refresh.
            </p>
          </div>
        </div>

        <aside className="form-side">
          <div className="card">
            <h2 className="card-title">Publish</h2>
            <label className="field">
              <span className="label">Status</span>
              <select className="input select" value={fields.status} onChange={set('status')} disabled={busy}>
                <option value="draft">Draft — hidden from website</option>
                <option value="published">Published — visible to everyone</option>
                <option value="unpublished">Unpublished — hidden from website</option>
              </select>
            </label>

            {videoFile && !videoUploaded ? (
              <p className="hint">Saving is enabled once the video upload reaches 100%.</p>
            ) : null}

            {error ? (
              <div className="notice notice-error" role="alert">
                {error}
              </div>
            ) : null}
            {success ? (
              <div className="notice notice-success" role="status">
                {success}
              </div>
            ) : null}

            <div className="form-actions">
              <button type="submit" className="btn btn-primary btn-block" disabled={busy || inFlight}>
                {busy ? 'Saving…' : editing ? 'Save changes' : 'Save movie'}
              </button>
              {onCancel ? (
                <button type="button" className="btn btn-ghost btn-block" onClick={onCancel} disabled={busy}>
                  Cancel
                </button>
              ) : null}
            </div>
          </div>
        </aside>
      </div>
    </form>
  );
}
