import { Link, NavLink } from 'react-router-dom';
import { apiUrl } from '../lib/api.js';
import TomatoLogo from './TomatoLogo.jsx';
import HealthPill from './HealthPill.jsx';

export default function Header() {
  return (
    <header className="site-header">
      <div className="container header-inner">
        <Link to="/" className="brand" aria-label="Tomato Live — home">
          <TomatoLogo size={36} />
          <span className="brand-word">
            Tomato <span className="brand-live">Live</span>
          </span>
        </Link>
        <nav className="main-nav" aria-label="Main navigation">
          <NavLink to="/" end className={({ isActive }) => (isActive ? 'nav-link active' : 'nav-link')}>
            Home
          </NavLink>
          <NavLink
            to="/demo"
            className={({ isActive }) => (isActive ? 'nav-link active' : 'nav-link')}
          >
            Live demo
          </NavLink>
          <a className="nav-link" href={apiUrl('/docs')}>
            API docs
          </a>
        </nav>
        <div className="header-actions">
          <span className="header-health">
            <HealthPill />
          </span>
          <Link to="/demo" className="btn btn-primary btn-small">
            Order now
          </Link>
        </div>
      </div>
    </header>
  );
}
