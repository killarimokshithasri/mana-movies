import { useState } from 'react';
import { Link } from 'react-router-dom';

export function PosterPlaceholder({ title = 'MTC', className = '' }) {
  const initials = String(title)
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0])
    .join('')
    .toUpperCase();
  return (
    <div className={`poster-placeholder ${className}`.trim()} aria-hidden="true">
      <span>{initials || 'MTC'}</span>
    </div>
  );
}

export default function MovieCard({ movie }) {
  const [broken, setBroken] = useState(false);
  const showPoster = Boolean(movie.posterUrl) && !broken;
  const meta = [movie.year, movie.language, movie.duration].filter(Boolean);

  return (
    <Link className="movie-card" to={`/movies/${movie.id}`} aria-label={`${movie.title} details`}>
      <div className="poster-wrap">
        {showPoster ? (
          <img
            src={movie.posterUrl}
            alt={`${movie.title} poster`}
            loading="lazy"
            decoding="async"
            onError={() => setBroken(true)}
          />
        ) : (
          <PosterPlaceholder title={movie.title} />
        )}
        {movie.hasVideo ? (
          <span className="poster-play" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor">
              <path d="M8 5v14l11-7z" />
            </svg>
          </span>
        ) : null}
      </div>
      <div className="movie-card-body">
        <h3 className="movie-card-title">{movie.title}</h3>
        <p className="movie-card-meta">{meta.length ? meta.join(' • ') : 'Telugu'}</p>
      </div>
    </Link>
  );
}
