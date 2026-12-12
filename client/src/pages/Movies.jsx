import Header from '../components/Header.jsx';
import Footer from '../components/Footer.jsx';
import MovieBrowser from '../components/MovieBrowser.jsx';

export default function Movies() {
  return (
    <div className="app-shell">
      <Header />
      <main className="container main">
        <div className="page-head">
          <h1>TELUGU MOVIES</h1>
          <p>Every title published on MANA TELUGU CINEMA.</p>
        </div>
        <MovieBrowser />
      </main>
      <Footer />
    </div>
  );
}
