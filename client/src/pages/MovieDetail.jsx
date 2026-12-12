import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../api.js';
import Header from '../components/Header.jsx';
import Footer from '../components/Footer.jsx';
import { PosterPlaceholder } from '../components/MovieCard.jsx';

export default function MovieDetail() {
  const { id } = useParams();
  const [movie, setMovie] = useState(null);
  const [state, setState] = useState('loading');
  const [posterBroken, setPosterBroken] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setState('loading');
    api
      .getMovie(id)
      .then((data) => {
        if (cancelled) return;
        setMovie(data.movie);
        setState('ready');
      })
      .catch(() => {
        if (!cancelled) setState('missing');
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  const facts = movie
    ? [
        { label: 'Release year', value: movie.year ? String(movie.year) : '—' },
        { label: 'Language', value: movie.language || 'Telugu' },
        { label: 'Genre', value: movie.genre || '—' },
        { label: 'Duration', value: movie.duration || '—' },
        { label: 'Director', value: movie.director || '—' },
        { label: 'Cast', value: movie.cast || '—' }
      ]
    : [];

  return (
    <div className="app-shell">
      <Header />
      <main className="container main">
        <Link to="/movies" className="back-link">
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
            <path d="M14 6l-6 6 6 6 1.4-1.4L10.8 12l4.6-4.6z" fill="currentColor" />
          </svg>
          Back to movies
        </Link>

        {state === 'loading' ? (
          <div className="detail-grid" aria-hidden="true">
            <div className="detail-poster skeleton" />
            <div>
              <div className="skeleton skeleton-line tall" />
              <div className="skeleton skeleton-line" />
              <div className="skeleton skeleton-line short" />
            </div>
          </div>
        ) : null}

        {state === 'missing' ? (
          <div className="empty-state">
            <h2>Movie not found</h2>
            <p>This movie may have been removed or is not published.</p>
            <Link className="btn btn-primary btn-sm" to="/movies">
              Browse movies
            </Link>
          </div>
        ) : null}

        {state === 'ready' && movie ? (
          <>
            <div className="detail-grid">
              <div className="detail-poster">
                {movie.posterUrl && !posterBroken ? (
                  <img
                    src={movie.posterUrl}
                    alt={`${movie.title} poster`}
                    onError={() => setPosterBroken(true)}
                  />
                ) : (
                  <PosterPlaceholder title={movie.title} />
                )}
              </div>

              <div className="detail-info">
                <h1 className="detail-title">{movie.title}</h1>

                <div className="chips">
                  {movie.year ? <span className="chip chip-accent">{movie.year}</span> : null}
                  {movie.language ? <span className="chip">{movie.language}</span> : null}
                  {movie.genre ? <span className="chip">{movie.genre}</span> : null}
                  {movie.duration ? <span className="chip">{movie.duration}</span> : null}
                </div>

                <p className="detail-description">
                  {movie.description || 'No description has been added for this movie yet.'}
                </p>

                <dl className="facts">
                  {facts.map((fact) => (
                    <div className="fact" key={fact.label}>
                      <dt>{fact.label}</dt>
                      <dd>{fact.value}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            </div>

            <section className="watch-section" aria-label="Movie player">
              <h2 className="section-title">WATCH</h2>
              {movie.videoUrl ? (
                <video
                  className="player"
                  controls
                  playsInline
                  preload="metadata"
                  poster={movie.posterUrl || undefined}
                  src={movie.videoUrl}
                >
                  Your browser does not support the video tag.
                </video>
              ) : (
                <div className="player-unavailable">
                  <p>Streaming video is not available for this title yet.</p>
                </div>
              )}
            </section>
          </>
        ) : null}
      </main>
      <Footer />
    </div>
  );
}
