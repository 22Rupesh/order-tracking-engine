import { Link } from 'react-router-dom';
import { apiUrl } from '../lib/api.js';

const FEATURES = [
  {
    icon: '⚡',
    title: 'Atomic dispatch, zero double-booking',
    text: 'A Redis lock, unique partial indexes and MongoDB transactions make sure one order is never assigned to two riders — even when 100 riders accept at once.',
    tag: 'Redis lock · ACID txn · unique index',
  },
  {
    icon: '📍',
    title: 'Live tracking over SSE',
    text: 'Sub-second order streams send snapshot, status, location, ETA and assignment events with monotonic ids and keepalive comments. Clean unsubscribe, zero leaks.',
    tag: 'GET /api/orders/:id/track',
  },
  {
    icon: '🧺',
    title: 'Smart batching + surge',
    text: 'A second order can share a rider when it is within 1 km of the kitchen and adds at most 2 km of detour. Surge (1.0–2.0×) reacts to live demand per geohash zone.',
    tag: 'Bonus B1 · B2',
  },
  {
    icon: '🔐',
    title: 'Signed payments webhook',
    text: 'HMAC-SHA256 verification over the raw request bytes, timestamp tolerance, idempotent event ids and an atomic PAID + ACCEPTED transition in one transaction.',
    tag: 'POST /api/payments/webhook',
  },
  {
    icon: '🤖',
    title: 'Grounded AI support',
    text: 'Every answer is generated from real order data using four deterministic tools: order status, events, rider ETA and one of seven delay reasons. LLM optional, never required.',
    tag: 'POST /api/support/ask',
  },
  {
    icon: '🛠️',
    title: 'Built for the real world',
    text: 'BullMQ workers, offer expiry with bounded retries, offline sweeper, batched location flusher with a 7-day TTL and Redis sliding-window rate limits.',
    tag: 'Express 5 · BullMQ · MongoDB 8',
  },
];

const STEPS = [
  {
    n: '01',
    title: 'Place an order',
    text: 'Customers pick a kitchen and menu. The server validates items and computes the total with surge and delivery fee. Idempotency-Key makes retries safe.',
    emoji: '🍕',
  },
  {
    n: '02',
    title: 'Pay securely',
    text: 'The provider calls the signed webhook. Payment and order acceptance commit together — a PLACED order becomes PAID + ACCEPTED atomically.',
    emoji: '💳',
  },
  {
    n: '03',
    title: 'Smart dispatch',
    text: 'When the kitchen marks the order READY, a BullMQ job finds the best nearby online rider in expanding radii and offers it with a 30-second window.',
    emoji: '🛵',
  },
  {
    n: '04',
    title: 'Track live to the door',
    text: 'Riders stream location pings; the app gets throttled SSE events, live ETA, and grounded support answers until the order is DELIVERED.',
    emoji: '📍',
  },
];

function HeroArt() {
  return (
    <div className="hero-art" aria-hidden="true">
      <div className="phone-card">
        <div className="phone-head">
          <div>
            <span className="phone-kicker">Order #TL-8241</span>
            <strong>On the way</strong>
          </div>
          <span className="phone-eta">08 min</span>
        </div>
        <svg viewBox="0 0 380 200" className="phone-map">
          <defs>
            <linearGradient id="hero-map" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor="#fff5ec" />
              <stop offset="1" stopColor="#ffe4d8" />
            </linearGradient>
          </defs>
          <rect width="380" height="200" rx="16" fill="url(#hero-map)" />
          <g stroke="#efc4b2" strokeWidth="8" opacity="0.6" strokeLinecap="round">
            <path d="M -10 58 H 390" />
            <path d="M -10 152 H 390" />
            <path d="M 90 -10 V 210" />
            <path d="M 262 -10 V 210" />
          </g>
          <path
            d="M 60 150 C 120 90 160 170 230 105 S 300 70 330 52"
            fill="none"
            stroke="#ffd0c4"
            strokeWidth="10"
            strokeLinecap="round"
          />
          <path
            d="M 60 150 C 120 90 160 170 230 105 S 300 70 330 52"
            fill="none"
            stroke="#e63b2e"
            strokeWidth="3.5"
            strokeDasharray="3 10"
            strokeLinecap="round"
            className="route-dash"
          />
          <g>
            <circle cx="58" cy="150" r="15" fill="#e63b2e" stroke="#fff" strokeWidth="3" />
            <text x="58" y="155" textAnchor="middle" fontSize="14">
              🍳
            </text>
          </g>
          <g>
            <circle cx="332" cy="52" r="15" fill="#241f1c" stroke="#fff" strokeWidth="3" />
            <text x="332" y="57" textAnchor="middle" fontSize="13">
              🏠
            </text>
          </g>
          <g className="hero-rider-dot">
            <circle r="20" fill="#e63b2e" opacity="0.16" className="rider-pulse" />
            <circle r="15" fill="#fff" stroke="#e63b2e" strokeWidth="3.5" />
            <text x="0" y="5" textAnchor="middle" fontSize="14">
              🛵
            </text>
            <animateMotion
              dur="7s"
              repeatCount="indefinite"
              rotate="auto"
              path="M 60 150 C 120 90 160 170 230 105 S 300 70 330 52"
              keyPoints="0;1;0"
              keyTimes="0;0.55;1"
              calcMode="spline"
              keySplines="0.4 0 0.2 1;0.4 0 0.2 1"
            />
          </g>
        </svg>
        <div className="phone-steps">
          <span className="done">Accepted</span>
          <span className="done">Ready</span>
          <span className="active">Picked up</span>
          <span>Delivered</span>
        </div>
        <div className="phone-rider">
          <span className="rider-avatar">A</span>
          <div>
            <strong>Arjun is riding to you</strong>
            <small>24 km/h · 1.2 km away · 4.9 ★</small>
          </div>
          <span className="live-pill">● live</span>
        </div>
        <div className="phone-wire">
          <code>event: location</code>
          <span>12.9742, 77.6013</span>
        </div>
      </div>
      <div className="float-chip chip-a">
        <span className="chip-icon">⚡</span>
        <div>
          <strong>Rider matched</strong>
          <small>in 1.8 seconds</small>
        </div>
      </div>
      <div className="float-chip chip-b">
        <span className="chip-icon">🧺</span>
        <div>
          <strong>Batch +1</strong>
          <small>saved 12 min detour</small>
        </div>
      </div>
      <div className="float-chip chip-c">
        <span className="chip-icon">🔐</span>
        <div>
          <strong>Payment secured</strong>
          <small>HMAC · idempotent</small>
        </div>
      </div>
    </div>
  );
}

export default function Home() {
  return (
    <main className="page home-page">
      <section className="hero">
        <div className="container hero-grid">
          <div className="hero-copy">
            <span className="eyebrow">
              <i className="eyebrow-dot" aria-hidden="true" /> Live order infrastructure
            </span>
            <h1>
              Garam khana.
              <br />
              <span className="accent">Live tracking.</span>
              <br />
              Zero chaos.
            </h1>
            <p className="hero-lede">
              Tomato Live is a complete food-delivery experience — lightning-fast rider matching,
              route batching, surge pricing, signed payments and grounded AI support. Built on
              Express 5, Redis, BullMQ and MongoDB transactions so it stays correct when everything
              happens at once.
            </p>
            <div className="hero-actions">
              <Link to="/demo" className="btn btn-primary btn-big">
                Try the live demo →
              </Link>
              <a href={apiUrl('/docs')} className="btn btn-ghost btn-big">
                Explore API docs
              </a>
            </div>
            <ul className="hero-points">
              <li>No double assignments</li>
              <li>SSE live tracking</li>
              <li>Signed webhook payments</li>
              <li>Grounded AI support</li>
            </ul>
          </div>
          <HeroArt />
        </div>
      </section>

      <section className="stats-band">
        <div className="container stats-grid">
          <div>
            <strong>0</strong>
            <span>double assignments under race tests</span>
          </div>
          <div>
            <strong>100%</strong>
            <span>orders with a full event audit trail</span>
          </div>
          <div>
            <strong>&lt; 2s</strong>
            <span>from READY to first rider offer</span>
          </div>
          <div>
            <strong>2.0×</strong>
            <span>dynamic surge with widened radius</span>
          </div>
        </div>
      </section>

      <section className="section" id="features">
        <div className="container">
          <div className="section-head">
            <span className="eyebrow">What&apos;s inside</span>
            <h2>
              Everything a delivery platform needs.
              <br />
              <span className="accent">Nothing that breaks under load.</span>
            </h2>
            <p>
              Every feature is exercised by automated tests — including concurrency races — and a
              real-HTTP load simulator with 100 riders and 300 orders.
            </p>
          </div>
          <div className="feature-grid">
            {FEATURES.map((feature) => (
              <article key={feature.title} className="feature-card">
                <span className="feature-icon" aria-hidden="true">
                  {feature.icon}
                </span>
                <h3>{feature.title}</h3>
                <p>{feature.text}</p>
                <code className="feature-tag">{feature.tag}</code>
              </article>
            ))}
          </div>
        </div>
      </section>

      <section className="section section-alt" id="how">
        <div className="container">
          <div className="section-head">
            <span className="eyebrow">How it works</span>
            <h2>
              From &ldquo;I&apos;m hungry&rdquo; to <span className="accent">&ldquo;it&apos;s here!&rdquo;</span>
            </h2>
          </div>
          <div className="steps-grid">
            {STEPS.map((step) => (
              <article key={step.n} className="step-card">
                <div className="step-top">
                  <span className="step-num">{step.n}</span>
                  <span className="step-emoji" aria-hidden="true">
                    {step.emoji}
                  </span>
                </div>
                <h3>{step.title}</h3>
                <p>{step.text}</p>
              </article>
            ))}
          </div>
        </div>
      </section>

      <section className="section" id="architecture">
        <div className="container arch-grid">
          <div className="arch-copy">
            <span className="eyebrow">Under the hood</span>
            <h2>
              Built like production, <span className="accent">not a demo.</span>
            </h2>
            <p>
              One deployable Node service runs the REST API, SSE gateway, dispatch workers and
              maintenance sweepers. Everything talks to Redis for speed and MongoDB for durable,
              transactional truth.
            </p>
            <ul className="arch-list">
              <li>
                <strong>Atomic state machine.</strong> Conditional updates and multi-document
                transactions guard every PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED step.
              </li>
              <li>
                <strong>Workers, never inline.</strong> Dispatch and offer timeouts live in BullMQ
                with bounded retries and expiry jobs — HTTP handlers always return fast.
              </li>
              <li>
                <strong>Hot path in Redis.</strong> GEO index, rider metadata hashes, online/dirty
                sets and processed webhook ids keep the pressure off MongoDB.
              </li>
              <li>
                <strong>Proven by tests + simulator.</strong> 80+ automated tests covering races,
                SSE, webhooks and AI support, plus a 100-rider / 300-order simulator reporting zero
                violations.
              </li>
            </ul>
          </div>
          <div className="arch-diagram" aria-label="Architecture overview">
            <div className="arch-box arch-client">
              <span>🖥️</span>
              <div>
                <strong>Web app</strong>
                <small>React 19 + Vite · this website</small>
              </div>
            </div>
            <div className="arch-arrow">↓ REST · SSE</div>
            <div className="arch-box arch-api">
              <span>🚀</span>
              <div>
                <strong>Express 5 API + SSE gateway</strong>
                <small>JWT auth · Zod · rate limits · Swagger</small>
              </div>
            </div>
            <div className="arch-split">
              <div className="arch-arrow">↙</div>
              <div className="arch-arrow">↘</div>
            </div>
            <div className="arch-row">
              <div className="arch-box">
                <span>⚙️</span>
                <div>
                  <strong>BullMQ workers</strong>
                  <small>dispatch · offer timeout · sweepers</small>
                </div>
              </div>
              <div className="arch-box">
                <span>⚡</span>
                <div>
                  <strong>Redis 8</strong>
                  <small>GEO · Pub/Sub · locks · surge · limits</small>
                </div>
              </div>
            </div>
            <div className="arch-arrow">↓ durable state</div>
            <div className="arch-box arch-db">
              <span>🍃</span>
              <div>
                <strong>MongoDB 8 replica set (rs0)</strong>
                <small>transactions · unique indexes · 7-day TTL logs</small>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="cta-band">
        <div className="container cta-inner">
          <div>
            <h2>Hungry? See the whole system run in under a minute.</h2>
            <p>
              The live demo creates a real kitchen, real riders and a real order — then lets the
              kitchen and riders act through the API while you watch.
            </p>
          </div>
          <div className="cta-actions">
            <Link to="/demo" className="btn btn-light btn-big">
              Open the live demo →
            </Link>
            <a href={apiUrl('/docs')} className="btn btn-outline-light btn-big">
              API reference
            </a>
          </div>
        </div>
      </section>
    </main>
  );
}
