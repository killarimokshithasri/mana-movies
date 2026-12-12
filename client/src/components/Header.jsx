import { Link, NavLink } from 'react-router-dom';

export default function Header() {
  return (
    <header className="site-header">
      <div className="container header-inner">
        <Link to="/" className="brand" aria-label="MANA TELUGU CINEMA home">
          <span className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true">
              <path d="M8 5v14l11-7z" />
            </svg>
          </span>
          <span className="brand-text">
            MANA <em>TELUGU</em> CINEMA
          </span>
        </Link>

        <nav className="site-nav" aria-label="Main navigation">
          <NavLink to="/" end>
            HOME
          </NavLink>
          <NavLink to="/movies">TELUGU MOVIES</NavLink>
        </nav>
      </div>
    </header>
  );
}
