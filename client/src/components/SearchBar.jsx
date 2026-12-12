export default function SearchBar({ value, onChange, onClear, placeholder = 'Search movies by title, cast or director…' }) {
  return (
    <div className="search-wrap">
      <div className="search-field">
        <svg className="search-icon" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
          <path
            d="M10.5 3a7.5 7.5 0 1 0 4.55 13.46l4.24 4.25 1.42-1.42-4.25-4.24A7.5 7.5 0 0 0 10.5 3Zm0 2a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11Z"
            fill="currentColor"
          />
        </svg>
        <input
          type="search"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          aria-label="Search movies"
          autoComplete="off"
        />
        {value ? (
          <button type="button" className="search-clear" onClick={onClear} aria-label="Clear search">
            <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
              <path d="M6.4 5 5 6.4l5.6 5.6L5 17.6 6.4 19l5.6-5.6L17.6 19 19 17.6 13.4 12 19 6.4 17.6 5 12 10.6 6.4 5Z" fill="currentColor" />
            </svg>
            <span>Clear</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}
