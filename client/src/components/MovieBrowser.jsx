import { useEffect, useState } from 'react';
import { api } from '../api.js';
import SearchBar from './SearchBar.jsx';
import MovieCard from './MovieCard.jsx';

const PAGE_SIZE = 12;

export default function MovieBrowser({ emptyHint }) {
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [movies, setMovies] = useState([]);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');

  // Instant search: debounce keystrokes, then reset to the first page.
  useEffect(() => {
    const timer = setTimeout(() => {
      setSearch(query.trim());
      setPage(1);
    }, 250);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    let cancelled = false;
    if (page === 1) setLoading(true);
    else setLoadingMore(true);
    setError('');

    api
      .listMovies({ search, page, limit: PAGE_SIZE })
      .then((data) => {
        if (cancelled) return;
        setMovies((prev) => (page === 1 ? data.movies : [...prev, ...data.movies]));
        setTotal(data.total);
        setTotalPages(data.totalPages);
      })
      .catch((err) => {
        if (!cancelled) setError(err.message || 'Could not load movies.');
      })
      .finally(() => {
        if (cancelled) return;
        setLoading(false);
        setLoadingMore(false);
      });

    return () => {
      cancelled = true;
    };
  }, [search, page]);

  const clearSearch = () => {
    setQuery('');
    setSearch('');
    setPage(1);
  };

  const showSkeletons = loading && movies.length === 0;
  const showEmpty = !loading && !error && movies.length === 0;

  return (
    <section className="browser" aria-label="Movie browser">
      <SearchBar value={query} onChange={setQuery} onClear={clearSearch} />

      {search ? (
        <p className="search-summary" role="status">
          {loading ? 'Searching…' : `${total} ${total === 1 ? 'movie' : 'movies'} found for “${search}”`}
        </p>
      ) : null}

      {error ? (
        <div className="notice notice-error" role="alert">
          <p>{error}</p>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPage((p) => p)}>
            Try again
          </button>
        </div>
      ) : null}

      {showSkeletons ? (
        <div className="movie-grid" aria-hidden="true">
          {Array.from({ length: 8 }).map((_, index) => (
            <div className="movie-card skeleton-card" key={index}>
              <div className="poster-wrap skeleton" />
              <div className="skeleton skeleton-line" />
              <div className="skeleton skeleton-line short" />
            </div>
          ))}
        </div>
      ) : null}

      {!showSkeletons && movies.length > 0 ? (
        <div className="movie-grid">
          {movies.map((movie) => (
            <MovieCard key={movie.id} movie={movie} />
          ))}
        </div>
      ) : null}

      {showEmpty ? (
        <div className="empty-state">
          <div className="empty-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="30" height="30" fill="currentColor">
              <path d="M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm1 2v10h14V7H5Zm2 2h4v2H7V9Zm6 0h4v2h-4V9Z" />
            </svg>
          </div>
          {search ? (
            <>
              <h2>No movies found</h2>
              <p>
                Nothing matched “<strong>{search}</strong>”. Check the spelling or try a different title.
              </p>
              <button type="button" className="btn btn-primary btn-sm" onClick={clearSearch}>
                Clear search
              </button>
            </>
          ) : (
            <>
              <h2>No movies published yet</h2>
              <p>{emptyHint || 'Movies published by the admin will appear here.'}</p>
            </>
          )}
        </div>
      ) : null}

      {movies.length > 0 && page < totalPages ? (
        <div className="load-more">
          <button
            type="button"
            className="btn btn-outline"
            onClick={() => setPage((prev) => prev + 1)}
            disabled={loadingMore}
          >
            {loadingMore ? 'Loading…' : 'Load More'}
          </button>
          <span className="load-more-info">
            Showing {movies.length} of {total}
          </span>
        </div>
      ) : null}
    </section>
  );
}
