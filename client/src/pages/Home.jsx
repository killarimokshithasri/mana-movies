import Header from '../components/Header.jsx';
import Footer from '../components/Footer.jsx';
import MovieBrowser from '../components/MovieBrowser.jsx';

export default function Home() {
  return (
    <div className="app-shell">
      <Header />
      <main className="container main">
        <MovieBrowser />
      </main>
      <Footer />
    </div>
  );
}
