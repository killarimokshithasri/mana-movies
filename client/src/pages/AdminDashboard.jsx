import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, formatBytes } from '../api.js';
import MovieForm from '../components/MovieForm.jsx';
import BulkUpload from '../components/BulkUpload.jsx';
import { PosterPlaceholder } from '../components/MovieCard.jsx';

const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'add', label: 'Add Movie' },
  { id: 'manage', label: 'Manage Movies' },
  { id: 'account', label: 'Account' }
];

const STATUS_LABEL = { draft: 'Draft', published: 'Published', unpublished: 'Unpublished' };

function formatDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export default function AdminDashboard() {
  const navigate = useNavigate();
  const [session, setSession] = useState(null);
  const [checking, setChecking] = useState(true);
  const [tab, setTab] = useState('overview');
  const [stats, setStats] = useState(null);
  const [movies, setMovies] = useState([]);
  const [total, setTotal] = useState(0);
  const [listLoading, setListLoading] = useState(false);
  const [statusFilter, setStatusFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState(null);
  const [flash, setFlash] = useState('');
  const [error, setError] = useState('');
  const [confirmTarget, setConfirmTarget] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [passwordForm, setPasswordForm] = useState({ current: '', next: '', confirm: '' });
  const [passwordMsg, setPasswordMsg] = useState({ type: '', text: '' });
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [usernameForm, setUsernameForm] = useState({ current: '', next: '' });
  const [usernameMsg, setUsernameMsg] = useState({ type: '', text: '' });
  const [usernameBusy, setUsernameBusy] = useState(false);
  const [health, setHealth] = useState(null);

  const handleAuthError = useCallback(
    (err) => {
      if (err && err.status === 401) {
        navigate('/admin', { replace: true });
        return true;
      }
      return false;
    },
    [navigate]
  );

  useEffect(() => {
    let cancelled = false;
    api
      .session()
      .then((data) => {
        if (!cancelled) {
          setSession(data);
          setChecking(false);
        }
      })
      .catch(() => {
        if (!cancelled) navigate('/admin', { replace: true });
      });
    return () => {
      cancelled = true;
    };
  }, [navigate]);

  useEffect(() => {
    if (!session || tab !== 'overview') return undefined;
    let cancelled = false;
    api
      .adminUploads()
      .then((data) => {
        if (!cancelled) setHealth(data);
      })
      .catch(() => {
        if (!cancelled) setHealth(null);
      });
    return () => {
      cancelled = true;
    };
  }, [session, tab, stats]);

  const loadStats = useCallback(async () => {
    try {
      const data = await api.stats();
      setStats(data.stats);
    } catch (err) {
      handleAuthError(err);
    }
  }, [handleAuthError]);

  const loadMovies = useCallback(async () => {
    setListLoading(true);
    setError('');
    try {
      const data = await api.adminMovies({ status: statusFilter, search: search.trim(), limit: 100 });
      setMovies(data.movies);
      setTotal(data.total);
    } catch (err) {
      if (!handleAuthError(err)) setError(err.message || 'Could not load movies.');
    } finally {
      setListLoading(false);
    }
  }, [statusFilter, search, handleAuthError]);

  useEffect(() => {
    if (!session) return;
    loadStats();
  }, [session, loadStats]);

  useEffect(() => {
    if (!session || tab !== 'manage') return;
    const timer = setTimeout(loadMovies, 200);
    return () => clearTimeout(timer);
  }, [session, tab, loadMovies]);

  const logout = async () => {
    try {
      await api.logout();
    } catch {
      /* ignore */
    }
    navigate('/admin', { replace: true });
  };

  const afterSave = () => {
    setFlash(editing ? 'Movie updated and saved.' : 'Movie saved successfully.');
    setEditing(null);
    setTab('manage');
    loadMovies();
    loadStats();
    setTimeout(() => setFlash(''), 4000);
  };

  const changeStatus = async (movie, status) => {
    setError('');
    try {
      await api.setStatus(movie.id, status);
      setMovies((prev) => prev.map((item) => (item.id === movie.id ? { ...item, status } : item)));
      setFlash(`“${movie.title}” is now ${STATUS_LABEL[status].toLowerCase()}.`);
      loadStats();
      setTimeout(() => setFlash(''), 4000);
    } catch (err) {
      if (!handleAuthError(err)) setError(err.message || 'Could not update status.');
    }
  };

  const confirmDelete = async () => {
    if (!confirmTarget) return;
    setDeleting(true);
    setError('');
    try {
      await api.deleteMovie(confirmTarget.id);
      setMovies((prev) => prev.filter((item) => item.id !== confirmTarget.id));
      setTotal((prev) => Math.max(0, prev - 1));
      setFlash(`“${confirmTarget.title}” was deleted permanently.`);
      setConfirmTarget(null);
      loadStats();
      setTimeout(() => setFlash(''), 4000);
    } catch (err) {
      if (!handleAuthError(err)) setError(err.message || 'Could not delete the movie.');
    } finally {
      setDeleting(false);
    }
  };

  const submitPassword = async (event) => {
    event.preventDefault();
    setPasswordMsg({ type: '', text: '' });
    if (passwordForm.next !== passwordForm.confirm) {
      setPasswordMsg({ type: 'error', text: 'New passwords do not match.' });
      return;
    }
    setPasswordBusy(true);
    try {
      const data = await api.changePassword(passwordForm.current, passwordForm.next);
      setSession((prev) => ({ ...(prev || {}), usingDefaultPassword: data.usingDefaultPassword }));
      setPasswordForm({ current: '', next: '', confirm: '' });
      setPasswordMsg({ type: 'success', text: 'Password updated. Other sessions were signed out.' });
    } catch (err) {
      if (!handleAuthError(err)) {
        setPasswordMsg({ type: 'error', text: err.message || 'Could not update the password.' });
      }
    } finally {
      setPasswordBusy(false);
    }
  };

  const submitUsername = async (event) => {
    event.preventDefault();
    setUsernameMsg({ type: '', text: '' });
    setUsernameBusy(true);
    try {
      const data = await api.changeUsername(usernameForm.current, usernameForm.next.trim());
      setSession((prev) => ({ ...(prev || {}), username: data.username }));
      setUsernameForm({ current: '', next: '' });
      setUsernameMsg({ type: 'success', text: `Username updated. Sign in as “${data.username}” from now on.` });
    } catch (err) {
      if (!handleAuthError(err)) {
        setUsernameMsg({ type: 'error', text: err.message || 'Could not update the username.' });
      }
    } finally {
      setUsernameBusy(false);
    }
  };

  if (checking) {
    return (
      <div className="state-screen">
        <div className="spinner" aria-hidden="true" />
        <p>Checking admin session…</p>
      </div>
    );
  }

  if (!session) return null;

  return (
    <div className="admin-shell">
      <header className="admin-header">
        <div className="admin-header-inner">
          <div className="admin-brand">
            <span className="brand-mark" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor">
                <path d="M8 5v14l11-7z" />
              </svg>
            </span>
            <div>
              <strong>MANA TELUGU CINEMA</strong>
              <span>Admin Dashboard</span>
            </div>
          </div>
          <div className="admin-user">
            <span className="admin-username">{session.username}</span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={logout}>
              Logout
            </button>
          </div>
        </div>
        <nav className="admin-tabs" aria-label="Admin sections">
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`admin-tab${tab === item.id ? ' active' : ''}`}
              onClick={() => {
                setTab(item.id);
                if (item.id !== 'manage') setEditing(null);
              }}
            >
              {item.label}
            </button>
          ))}
        </nav>
      </header>

      <main className="admin-main">
        {session.usingDefaultPassword ? (
          <div className="notice notice-warning">
            You are still using the starter admin password. Set your own in the <strong>Account</strong> tab to
            keep the dashboard secure.
          </div>
        ) : null}

        {flash ? (
          <div className="notice notice-success" role="status">
            {flash}
          </div>
        ) : null}
        {error ? (
          <div className="notice notice-error" role="alert">
            {error}
          </div>
        ) : null}

        {tab === 'overview' ? (
          <section>
            <h1 className="admin-title">Overview</h1>
            <div className="stat-grid">
              <div className="stat-card">
                <span className="stat-label">Total movies</span>
                <strong className="stat-value">{stats ? stats.total : '—'}</strong>
              </div>
              <div className="stat-card">
                <span className="stat-label">Published</span>
                <strong className="stat-value accent">{stats ? stats.published : '—'}</strong>
              </div>
              <div className="stat-card">
                <span className="stat-label">Drafts</span>
                <strong className="stat-value">{stats ? stats.draft : '—'}</strong>
              </div>
              <div className="stat-card">
                <span className="stat-label">Unpublished</span>
                <strong className="stat-value">{stats ? stats.unpublished : '—'}</strong>
              </div>
              <div className="stat-card">
                <span className="stat-label">With video</span>
                <strong className="stat-value">{stats ? stats.withVideo : '—'}</strong>
              </div>
              <div className="stat-card">
                <span className="stat-label">Video storage</span>
                <strong className="stat-value small">{stats ? formatBytes(stats.videoBytes) : '—'}</strong>
              </div>
            </div>

            <div className="card">
              <h2 className="card-title">Quick actions</h2>
              <div className="quick-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    setEditing(null);
                    setTab('add');
                  }}
                >
                  Add a new movie
                </button>
                <button type="button" className="btn btn-outline" onClick={() => setTab('manage')}>
                  Manage movies
                </button>
              </div>
            </div>

            <BulkUpload onCreated={() => loadMovies()} />

            <div className="card">
              <h2 className="card-title">Upload health</h2>
              {health ? (
                <>
                  <div className="health-grid">
                    <div>
                      <span>In progress</span>
                      <strong>{health.uploadStats.inProgress}</strong>
                    </div>
                    <div>
                      <span>Ready to attach</span>
                      <strong>{health.uploadStats.completed}</strong>
                    </div>
                    <div>
                      <span>Attached</span>
                      <strong>{health.uploadStats.finalized}</strong>
                    </div>
                    <div>
                      <span>Jobs waiting</span>
                      <strong>{health.jobs.pending}</strong>
                    </div>
                    <div>
                      <span>Jobs failed</span>
                      <strong>{health.jobs.failed}</strong>
                    </div>
                  </div>
                  {health.uploads.length ? (
                    <ul className="health-list">
                      {health.uploads.slice(0, 5).map((item) => (
                        <li key={item.id}>
                          <span className="health-name">{item.filename}</span>
                          <span className="health-pct">{item.percent}%</span>
                          <span
                            className={`badge ${
                              item.status === 'completed' ? 'badge-published' : 'badge-draft'
                            }`}
                          >
                            {item.status === 'completed' ? 'verified' : item.status}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="admin-sub">
                      No uploads in flight. A dropped connection pauses an upload and it resumes from the last
                      verified chunk — nothing is re-sent.
                    </p>
                  )}
                </>
              ) : (
                <p className="admin-sub">Upload activity unavailable.</p>
              )}
            </div>
          </section>
        ) : null}

        {tab === 'add' ? (
          <section>
            <h1 className="admin-title">Add Movie</h1>
            <p className="admin-sub">Upload a poster and video from your computer, then publish when ready.</p>
            <MovieForm key="new" movie={null} onSaved={afterSave} />
          </section>
        ) : null}

        {tab === 'manage' ? (
          <section>
            <h1 className="admin-title">{editing ? 'Edit Movie' : 'Manage Movies'}</h1>

            {editing ? (
              <MovieForm
                key={editing.id}
                movie={editing}
                onSaved={afterSave}
                onCancel={() => setEditing(null)}
              />
            ) : (
              <>
                <div className="manage-toolbar">
                  <input
                    className="input"
                    type="search"
                    placeholder="Search uploaded movies…"
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                  />
                  <select
                    className="input select"
                    value={statusFilter}
                    onChange={(event) => setStatusFilter(event.target.value)}
                    aria-label="Filter by status"
                  >
                    <option value="all">All statuses</option>
                    <option value="published">Published</option>
                    <option value="draft">Draft</option>
                    <option value="unpublished">Unpublished</option>
                  </select>
                  <button type="button" className="btn btn-outline btn-sm" onClick={loadMovies}>
                    Refresh
                  </button>
                </div>

                {listLoading ? <p className="admin-sub">Loading movies…</p> : null}

                {!listLoading && movies.length === 0 ? (
                  <div className="empty-state">
                    <h2>No movies yet</h2>
                    <p>Uploaded movies appear here. Use the Add Movie tab to create your first entry.</p>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => {
                        setEditing(null);
                        setTab('add');
                      }}
                    >
                      Add movie
                    </button>
                  </div>
                ) : null}

                {movies.length > 0 ? (
                  <>
                    <p className="admin-sub">{total} movie(s)</p>
                    <div className="manage-list">
                      {movies.map((movie) => (
                        <article className="manage-item" key={movie.id}>
                          <div className="manage-poster">
                            {movie.posterUrl ? (
                              <img src={movie.posterUrl} alt="" />
                            ) : (
                              <PosterPlaceholder title={movie.title} />
                            )}
                          </div>
                          <div className="manage-body">
                            <h3 className="manage-title">{movie.title}</h3>
                            <p className="manage-meta">
                              {[movie.year, movie.language, movie.genre].filter(Boolean).join(' • ') || 'No details'}
                            </p>
                            <p className="manage-meta small">
                              Updated {formatDate(movie.updatedAt)} ·{' '}
                              {movie.hasVideo ? `Video ${formatBytes(movie.videoSize)}` : 'No video'}
                            </p>
                            <span className={`badge badge-${movie.status}`}>{STATUS_LABEL[movie.status]}</span>
                          </div>
                          <div className="manage-actions">
                            <select
                              className="input select select-sm"
                              value={movie.status}
                              onChange={(event) => changeStatus(movie, event.target.value)}
                              aria-label={`Status for ${movie.title}`}
                            >
                              <option value="draft">Draft</option>
                              <option value="published">Published</option>
                              <option value="unpublished">Unpublished</option>
                            </select>
                            <button
                              type="button"
                              className="btn btn-outline btn-sm"
                              onClick={() => setEditing(movie)}
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              onClick={() => setConfirmTarget(movie)}
                            >
                              Delete
                            </button>
                          </div>
                        </article>
                      ))}
                    </div>
                  </>
                ) : null}
              </>
            )}
          </section>
        ) : null}

        {tab === 'account' ? (
          <section>
            <h1 className="admin-title">Account</h1>
            <div className="card narrow">
              <h2 className="card-title">Change admin username</h2>
              <form onSubmit={submitUsername}>
                <label className="field">
                  <span className="label">New username</span>
                  <input
                    className="input"
                    type="text"
                    autoComplete="username"
                    value={usernameForm.next}
                    onChange={(event) =>
                      setUsernameForm((prev) => ({ ...prev, next: event.target.value }))
                    }
                    required
                  />
                </label>
                <label className="field">
                  <span className="label">Current password</span>
                  <input
                    className="input"
                    type="password"
                    autoComplete="current-password"
                    value={usernameForm.current}
                    onChange={(event) =>
                      setUsernameForm((prev) => ({ ...prev, current: event.target.value }))
                    }
                    required
                  />
                </label>
                {usernameMsg.text ? (
                  <div
                    className={`notice ${usernameMsg.type === 'error' ? 'notice-error' : 'notice-success'}`}
                    role="status"
                  >
                    {usernameMsg.text}
                  </div>
                ) : null}
                <button type="submit" className="btn btn-primary" disabled={usernameBusy}>
                  {usernameBusy ? 'Updating…' : 'Update username'}
                </button>
              </form>
            </div>
            <div className="card narrow">
              <h2 className="card-title">Change admin password</h2>
              <form onSubmit={submitPassword}>
                <label className="field">
                  <span className="label">Current password</span>
                  <input
                    className="input"
                    type="password"
                    autoComplete="current-password"
                    value={passwordForm.current}
                    onChange={(event) =>
                      setPasswordForm((prev) => ({ ...prev, current: event.target.value }))
                    }
                    required
                  />
                </label>
                <label className="field">
                  <span className="label">New password (min 8 characters)</span>
                  <input
                    className="input"
                    type="password"
                    autoComplete="new-password"
                    value={passwordForm.next}
                    onChange={(event) => setPasswordForm((prev) => ({ ...prev, next: event.target.value }))}
                    required
                  />
                </label>
                <label className="field">
                  <span className="label">Confirm new password</span>
                  <input
                    className="input"
                    type="password"
                    autoComplete="new-password"
                    value={passwordForm.confirm}
                    onChange={(event) =>
                      setPasswordForm((prev) => ({ ...prev, confirm: event.target.value }))
                    }
                    required
                  />
                </label>
                {passwordMsg.text ? (
                  <div
                    className={`notice ${passwordMsg.type === 'error' ? 'notice-error' : 'notice-success'}`}
                    role="status"
                  >
                    {passwordMsg.text}
                  </div>
                ) : null}
                <button type="submit" className="btn btn-primary" disabled={passwordBusy}>
                  {passwordBusy ? 'Updating…' : 'Update password'}
                </button>
              </form>
            </div>
          </section>
        ) : null}
      </main>

      {confirmTarget ? (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="confirm-title">
          <div className="modal">
            <h2 id="confirm-title">Delete movie permanently?</h2>
            <p>
              “<strong>{confirmTarget.title}</strong>” and its uploaded poster and video will be removed from the
              website and the dashboard. This cannot be undone.
            </p>
            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setConfirmTarget(null)}
                disabled={deleting}
              >
                Cancel
              </button>
              <button type="button" className="btn btn-danger" onClick={confirmDelete} disabled={deleting}>
                {deleting ? 'Deleting…' : 'Delete permanently'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
