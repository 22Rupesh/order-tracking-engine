import { Link } from 'react-router-dom';
import { apiUrl } from '../lib/api.js';
import TomatoLogo from './TomatoLogo.jsx';

export default function Footer() {
  return (
    <footer className="site-footer">
      <div className="container footer-inner">
        <div className="footer-brand">
          <div className="brand footer-logo">
            <TomatoLogo size={30} />
            <span className="brand-word">
              Tomato <span className="brand-live">Live</span>
            </span>
          </div>
          <p>
            Concurrency-safe food delivery: atomic dispatch, live SSE tracking, signed payments and
            grounded support — built on Express, Redis, BullMQ and MongoDB.
          </p>
        </div>
        <div className="footer-links">
          <div>
            <h4>Explore</h4>
            <Link to="/">Home</Link>
            <Link to="/demo">Live demo</Link>
            <a href={apiUrl('/docs')}>Swagger API docs</a>
            <a href={apiUrl('/docs/openapi.json')}>OpenAPI 3.1 JSON</a>
          </div>
          <div>
            <h4>Live checks</h4>
            <a href={apiUrl('/healthz')}>Health check</a>
            <a href={apiUrl('/docs/openapi.json')}>OpenAPI spec</a>
            <a href={apiUrl('/api/eval/actors')}>Eval actors hook</a>
          </div>
        </div>
      </div>
      <div className="container footer-bottom">
        <span>© {new Date().getFullYear()} Tomato Live. Built for hungry people and busy kitchens.</span>
        <span className="footer-tech">ReactJS 19 · Vite 8 · Express 5 · Redis · BullMQ · MongoDB 8 · SSE</span>
      </div>
    </footer>
  );
}
