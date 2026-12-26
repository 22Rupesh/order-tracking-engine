import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  api,
  apiUrl,
  DEMO_MENU,
  KEYS,
  formatClock,
  formatMoney,
  readJson,
  removeKey,
  shortId,
  writeJson,
} from '../lib/api.js';
import { useAutopilot } from '../lib/useAutopilot.js';
import LiveOrderPanel from '../components/LiveOrderPanel.jsx';
import SupportCard from '../components/SupportCard.jsx';

function errorText(err) {
  if (!err) return 'Something went wrong';
  if (err.code && err.message) return `${err.code}: ${err.message}`;
  return err.message || 'Something went wrong';
}

function AuthPanel({ onAuthed }) {
  const [mode, setMode] = useState('register');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);

  async function register(body, busyKey) {
    setBusy(busyKey);
    setError(null);
    try {
      const { data } = await api('/api/auth/register', {
        method: 'POST',
        body: { role: 'customer', ...body },
      });
      onAuthed({ token: data.token, user: data.user, email: data.user.email });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  async function login() {
    setBusy('login');
    setError(null);
    try {
      const { data } = await api('/api/auth/login', {
        method: 'POST',
        body: { email: email.trim().toLowerCase(), password },
      });
      onAuthed({ token: data.token, user: data.user, email: data.user.email });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  function submit(event) {
    event.preventDefault();
    const trimmedEmail = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      setError('Enter a valid email address.');
      return;
    }
    if (mode === 'register') {
      if (password.length < 6) {
        setError('Password must be at least 6 characters.');
        return;
      }
      register({ email: trimmedEmail, password, name: name.trim() || undefined }, 'register');
    } else {
      if (!password) {
        setError('Enter your password.');
        return;
      }
      login();
    }
  }

  function quickDemo() {
    const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 46656).toString(36)}`;
    const randomPass = `Demo-${Math.random().toString(36).slice(2, 10)}!`;
    register(
      { email: `demo_${suffix}@tomato.test`, password: randomPass, name: 'Demo Foodie' },
      'quick'
    );
  }

  return (
    <section className="panel auth-panel">
      <div className="panel-head">
        <div>
          <span className="panel-kicker">Step 1</span>
          <h2>Sign in as a customer</h2>
        </div>
        <div className="segmented" role="tablist" aria-label="Authentication mode">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'register'}
            className={mode === 'register' ? 'active' : ''}
            onClick={() => {
              setMode('register');
              setError(null);
            }}
          >
            Create account
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'login'}
            className={mode === 'login' ? 'active' : ''}
            onClick={() => {
              setMode('login');
              setError(null);
            }}
          >
            Sign in
          </button>
        </div>
      </div>

      <form className="auth-form" onSubmit={submit}>
        {mode === 'register' && (
          <label className="field">
            <span>Name (optional)</span>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Riya Sharma"
              autoComplete="name"
              maxLength={100}
            />
          </label>
        )}
        <div className="field-row">
          <label className="field">
            <span>Email</span>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              autoComplete="email"
              required
            />
          </label>
          <label className="field">
            <span>Password</span>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={mode === 'register' ? 'At least 6 characters' : 'Your password'}
              autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
              required
            />
          </label>
        </div>
        {error && <div className="inline-error">{error}</div>}
        <div className="row-actions wrap">
          <button type="submit" className="btn btn-primary" disabled={Boolean(busy)}>
            {busy === 'register'
              ? 'Creating account…'
              : busy === 'login'
                ? 'Signing in…'
                : mode === 'register'
                  ? 'Create account & continue'
                  : 'Sign in'}
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={quickDemo}
            disabled={Boolean(busy)}
          >
            {busy === 'quick' ? 'Creating demo login…' : '⚡ Quick demo account'}
          </button>
        </div>
      </form>
      <p className="hint-line">
        Accounts are stored in this project&apos;s MongoDB (<code>POST /api/auth/register</code>).
        Auth endpoints are rate-limited per IP.
      </p>
    </section>
  );
}

export default function Demo() {
  const [session, setSession] = useState(() => readJson(KEYS.session, null));
  const [kitchen, setKitchen] = useState(() => readJson(KEYS.kitchen, null));
  const [recentOrders, setRecentOrders] = useState(() => readJson(KEYS.orders, []));
  const [activeOrderId, setActiveOrderId] = useState(() => {
    try {
      return window.localStorage.getItem(KEYS.activeOrder) || null;
    } catch {
      return null;
    }
  });
  const [order, setOrder] = useState(null);

  const [cart, setCart] = useState({});
  const [address, setAddress] = useState('221B Tomato Lane, Indiranagar');
  const [notice, setNotice] = useState(null);
  const [kitchenBusy, setKitchenBusy] = useState(false);

  const [placing, setPlacing] = useState(false);
  const [orderError, setOrderError] = useState(null);
  const [paying, setPaying] = useState(false);
  const [payError, setPayError] = useState(null);
  const [cancelling, setCancelling] = useState(false);

  const [autopilotEnabled, setAutopilotEnabled] = useState(true);
  const [autoLog, setAutoLog] = useState([]);
  const [sseEvents, setSseEvents] = useState([]);
  const [sseConnected, setSseConnected] = useState(false);

  const [thread, setThread] = useState([]);
  const [question, setQuestion] = useState('');

  const activeOrderRef = useRef(activeOrderId);
  activeOrderRef.current = activeOrderId;
  const tokenRef = useRef(session?.token || null);
  tokenRef.current = session?.token || null;

  // -------------------------------------------------------------------------
  // localStorage persistence
  // -------------------------------------------------------------------------
  useEffect(() => {
    if (session) writeJson(KEYS.session, session);
    else removeKey(KEYS.session);
  }, [session]);

  useEffect(() => {
    if (kitchen) writeJson(KEYS.kitchen, kitchen);
    else removeKey(KEYS.kitchen);
  }, [kitchen]);

  useEffect(() => {
    writeJson(KEYS.orders, recentOrders.slice(0, 10));
  }, [recentOrders]);

  useEffect(() => {
    try {
      if (activeOrderId) window.localStorage.setItem(KEYS.activeOrder, activeOrderId);
      else window.localStorage.removeItem(KEYS.activeOrder);
    } catch {
      /* ignore */
    }
  }, [activeOrderId]);

  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(() => setNotice(null), 9000);
    return () => clearTimeout(timer);
  }, [notice]);

  // -------------------------------------------------------------------------
  // Autopilot action log
  // -------------------------------------------------------------------------
  const logSeq = useRef(0);
  const addAutoLog = useCallback((text, kind = 'info') => {
    logSeq.current += 1;
    const entry = {
      id: logSeq.current,
      text,
      kind,
      at: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
    };
    setAutoLog((prev) => [entry, ...prev].slice(0, 9));
  }, []);

  // -------------------------------------------------------------------------
  // Order fetching + polling
  // -------------------------------------------------------------------------
  const refreshOrder = useCallback(async () => {
    const id = activeOrderRef.current;
    const token = tokenRef.current;
    if (!id || !token) return null;
    try {
      const { data } = await api(`/api/orders/${id}`, { token });
      if (activeOrderRef.current === id) setOrder(data);
      return data;
    } catch (err) {
      if (activeOrderRef.current === id && (err.status === 403 || err.status === 404)) {
        setActiveOrderId((prev) => (prev === id ? null : prev));
        setOrder(null);
        setNotice({ kind: 'error', text: `${err.code}: ${err.message}` });
      }
      return null;
    }
  }, []);

  useEffect(() => {
    if (!activeOrderId || !session?.token) {
      setOrder(null);
      return undefined;
    }
    let stopped = false;
    setOrder((prev) => (prev && prev.id === activeOrderId ? prev : null));
    refreshOrder();
    const interval = setInterval(() => {
      if (!stopped) refreshOrder();
    }, 1800);
    return () => {
      stopped = true;
      clearInterval(interval);
    };
  }, [activeOrderId, session?.token, refreshOrder]);

  // Reset per-order UI panels when switching orders.
  useEffect(() => {
    setThread([]);
    setSseEvents([]);
    setAutoLog([]);
    setPayError(null);
    setOrderError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeOrderId]);

  // -------------------------------------------------------------------------
  // SSE live tracking (/api/orders/:id/track?token=<jwt>)
  // -------------------------------------------------------------------------
  const refreshRef = useRef(refreshOrder);
  refreshRef.current = refreshOrder;

  useEffect(() => {
    if (!activeOrderId || !session?.token) {
      setSseConnected(false);
      return undefined;
    }
    let disposed = false;
    let es = null;
    const push = (type, detail) => {
      setSseEvents((prev) =>
        [
          {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            type,
            detail,
            at: new Date().toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
              second: '2-digit',
            }),
          },
          ...prev,
        ].slice(0, 7)
      );
    };

    try {
      es = new EventSource(
        apiUrl(
          `/api/orders/${encodeURIComponent(activeOrderId)}/track?token=${encodeURIComponent(session.token)}`
        )
      );
    } catch {
      setSseConnected(false);
      return undefined;
    }

    es.onopen = () => {
      if (!disposed) setSseConnected(true);
    };
    es.onerror = () => {
      if (!disposed) setSseConnected(false);
    };

    es.addEventListener('snapshot', (event) => {
      if (disposed) return;
      try {
        const data = JSON.parse(event.data);
        setOrder((prev) => ({
          ...(prev && prev.id === data.id ? prev : {}),
          ...data,
        }));
        push('snapshot', `status ${data.status} · ${data.payment_status}`);
      } catch {
        /* ignore malformed frame */
      }
    });

    es.addEventListener('status', (event) => {
      if (disposed) return;
      try {
        const data = JSON.parse(event.data);
        setOrder((prev) =>
          prev
            ? {
                ...prev,
                status: data.status,
                payment_status: data.payment_status ?? prev.payment_status,
              }
            : prev
        );
        push(
          'status',
          `${data.previous_status ? `${data.previous_status} → ` : ''}${data.status}${
            data.reason ? ` (${data.reason})` : ''
          }`
        );
        refreshRef.current?.();
      } catch {
        /* ignore */
      }
    });

    es.addEventListener('location', (event) => {
      if (disposed) return;
      try {
        const data = JSON.parse(event.data);
        setOrder((prev) =>
          prev
            ? {
                ...prev,
                rider_location: {
                  lat: data.lat,
                  lng: data.lng,
                  heading: data.heading,
                  speed_kmh: data.speed_kmh,
                  updated_at: data.updated_at,
                },
              }
            : prev
        );
        push('location', `rider at ${Number(data.lat).toFixed(4)}, ${Number(data.lng).toFixed(4)}`);
      } catch {
        /* ignore */
      }
    });

    es.addEventListener('eta', (event) => {
      if (disposed) return;
      try {
        const data = JSON.parse(event.data);
        setOrder((prev) =>
          prev ? { ...prev, eta_seconds: data.eta_seconds, eta_iso: data.eta_iso } : prev
        );
        const minutes =
          data.eta_seconds === null || data.eta_seconds === undefined
            ? '—'
            : data.eta_seconds < 60
              ? '<1 min'
              : `${Math.round(data.eta_seconds / 60)} min`;
        push('eta', `ETA ${minutes}`);
      } catch {
        /* ignore */
      }
    });

    es.addEventListener('assignment', (event) => {
      if (disposed) return;
      try {
        const data = JSON.parse(event.data);
        setOrder((prev) =>
          prev
            ? {
                ...prev,
                assigned_rider_id: data.rider_id,
                assigned_at: data.assigned_at,
                batch_group_id: data.batch_group_id ?? prev.batch_group_id,
                rider_location: data.rider_location ?? prev.rider_location,
                eta_seconds: data.eta_seconds ?? prev.eta_seconds,
                eta_iso: data.eta_iso ?? prev.eta_iso,
              }
            : prev
        );
        push(
          'assignment',
          `rider …${String(data.rider_id || '').slice(-4)} matched${data.batched ? ' · batched' : ''}`
        );
        refreshRef.current?.();
      } catch {
        /* ignore */
      }
    });

    for (const extra of [
      'offer_created',
      'offer_expired',
      'offer_cancelled',
      'dispatch_retry',
      'rider_offline',
      'batch_updated',
    ]) {
      es.addEventListener(extra, (event) => {
        if (disposed) return;
        let detail = '';
        try {
          const data = JSON.parse(event.data);
          if (data.rider_id) detail = `rider …${String(data.rider_id).slice(-4)}`;
          else if (data.attempt) detail = `attempt ${data.attempt}`;
        } catch {
          /* ignore */
        }
        push(extra, detail);
      });
    }

    return () => {
      disposed = true;
      try {
        es?.close();
      } catch {
        /* ignore */
      }
      setSseConnected(false);
    };
  }, [activeOrderId, session?.token]);

  // -------------------------------------------------------------------------
  // Demo autopilot (kitchen + riders) — real API calls from the browser
  // -------------------------------------------------------------------------
  const { phase: autoPhase } = useAutopilot({
    enabled: autopilotEnabled && Boolean(session?.token) && Boolean(activeOrderId),
    orderId: activeOrderId,
    customerToken: session?.token || null,
    kitchen,
    onRefresh: refreshOrder,
    log: addAutoLog,
  });

  // -------------------------------------------------------------------------
  // Auth / kitchen actions
  // -------------------------------------------------------------------------
  function handleAuthed(nextSession) {
    setSession(nextSession);
    setActiveOrderId(null);
    setOrder(null);
    setNotice({
      kind: 'success',
      text: `Signed in as ${nextSession.email}. Next: start the demo kitchen.`,
    });
  }

  function signOut() {
    setSession(null);
    setKitchen(null);
    setActiveOrderId(null);
    setOrder(null);
    setRecentOrders([]);
    setCart({});
    setThread([]);
    setAutoLog([]);
    setSseEvents([]);
    setQuestion('');
    setNotice({ kind: 'success', text: 'Signed out. Demo data cleared.' });
  }

  function resetDemoData() {
    setKitchen(null);
    setActiveOrderId(null);
    setOrder(null);
    setRecentOrders([]);
    setThread([]);
    setAutoLog([]);
    setSseEvents([]);
    setQuestion('');
    setPayError(null);
    setOrderError(null);
    setNotice({ kind: 'success', text: 'Demo data reset. You can start a fresh kitchen.' });
  }

  async function setupKitchen() {
    if (!session || kitchenBusy) return;
    setKitchenBusy(true);
    setNotice(null);
    try {
      const near = {
        lat: Number((12.9716 + (Math.random() - 0.5) * 0.02).toFixed(6)),
        lng: Number((77.5946 + (Math.random() - 0.5) * 0.02).toFixed(6)),
      };
      const { data } = await api('/api/eval/actors', {
        method: 'POST',
        body: { riders: 4, restaurants: 1, customers: 0, near, rider_capacity: 4 },
      });
      const restaurant = data.restaurants?.[0];
      const riders = data.riders || [];
      if (!restaurant || riders.length === 0) {
        throw new Error('Eval actors returned no restaurant/riders');
      }
      const nextKitchen = {
        restaurantId: restaurant.id,
        restaurantToken: restaurant.token,
        riders,
        near,
        createdAt: new Date().toISOString(),
      };
      setKitchen(nextKitchen);
      setActiveOrderId(null);
      setOrder(null);
      setNotice({
        kind: 'success',
        text: 'Demo kitchen is live with 4 online riders. Pick your food below.',
      });
      addAutoLog(
        `Kitchen seeded with 4 online riders near ${near.lat.toFixed(3)}, ${near.lng.toFixed(3)}.`,
        'kitchen'
      );
    } catch (err) {
      const text =
        err.code === 'NOT_FOUND'
          ? 'Demo kitchen is disabled on this server (ENABLE_EVAL_ACTORS=false). Enable it to run the interactive demo.'
          : errorText(err);
      setNotice({ kind: 'error', text });
    } finally {
      setKitchenBusy(false);
    }
  }

  // -------------------------------------------------------------------------
  // Cart + order + payment + cancel
  // -------------------------------------------------------------------------
  const cartCount = useMemo(
    () => Object.values(cart).reduce((sum, qty) => sum + qty, 0),
    [cart]
  );
  const subtotal = useMemo(
    () =>
      DEMO_MENU.reduce((sum, item) => sum + item.price * (cart[item.name] || 0), 0),
    [cart]
  );

  function changeQty(name, delta) {
    setCart((prev) => {
      const next = { ...prev };
      const qty = Math.max(0, (next[name] || 0) + delta);
      if (qty === 0) delete next[name];
      else next[name] = qty;
      return next;
    });
  }

  async function placeOrder() {
    if (!session) {
      setNotice({ kind: 'error', text: 'Sign in first to place an order.' });
      return;
    }
    if (!kitchen) {
      setNotice({ kind: 'error', text: 'Start the demo kitchen first.' });
      return;
    }
    if (cartCount === 0 || placing) return;
    setPlacing(true);
    setOrderError(null);
    setNotice(null);
    try {
      const items = DEMO_MENU.filter((item) => cart[item.name]).map((item) => ({
        name: item.name,
        price: item.price,
        qty: cart[item.name],
      }));
      const dropoff = {
        lat: Number((kitchen.near.lat + 0.013).toFixed(6)),
        lng: Number((kitchen.near.lng + 0.009).toFixed(6)),
        text: address.trim() || 'Home',
      };
      const idempotencyKey =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `idem-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const { data } = await api('/api/orders', {
        method: 'POST',
        token: session.token,
        headers: { 'Idempotency-Key': idempotencyKey },
        body: {
          restaurant_id: kitchen.restaurantId,
          items,
          dropoff,
          delivery_address: dropoff,
        },
      });
      const summary = {
        id: data.id,
        total: data.total,
        status: data.status,
        payment_status: data.payment_status,
        createdAt: data.created_at || new Date().toISOString(),
        items: items.map((item) => `${item.qty}× ${item.name}`).join(', '),
      };
      setRecentOrders((prev) => [summary, ...prev.filter((o) => o.id !== data.id)].slice(0, 10));
      setActiveOrderId(data.id);
      setOrder(data);
      setNotice({
        kind: 'success',
        text: `Order placed for ${formatMoney(data.total)}. Pay below to trigger dispatch.`,
      });
    } catch (err) {
      setOrderError(errorText(err));
    } finally {
      setPlacing(false);
    }
  }

  const activeOrder =
    activeOrderId && order && order.id === activeOrderId ? order : null;

  async function payOrder() {
    if (!session || !activeOrderId || paying) return;
    setPaying(true);
    setPayError(null);
    try {
      const { data } = await api(`/api/web/demo/pay/${activeOrderId}`, {
        method: 'POST',
        token: session.token,
      });
      addAutoLog(
        data.duplicate
          ? 'Payment was already captured earlier — idempotent duplicate.'
          : 'Payment captured via signed webhook — order is now ACCEPTED.',
        'payment'
      );
      setNotice({
        kind: 'success',
        text: data.duplicate
          ? 'This order is already paid.'
          : 'Payment captured! The kitchen and riders are taking over now…',
      });
      const fresh = await refreshOrder();
      if (fresh) {
        setRecentOrders((prev) =>
          prev.map((o) =>
            o.id === fresh.id
              ? { ...o, status: fresh.status, payment_status: fresh.payment_status, total: fresh.total }
              : o
          )
        );
      }
    } catch (err) {
      setPayError(errorText(err));
    } finally {
      setPaying(false);
    }
  }

  async function cancelOrder() {
    if (!session || !activeOrder || cancelling) return;
    if (!['PLACED', 'ACCEPTED'].includes(activeOrder.status)) return;
    setCancelling(true);
    setPayError(null);
    try {
      await api(`/api/orders/${activeOrder.id}/status`, {
        method: 'POST',
        token: session.token,
        body: { status: 'CANCELLED', reason: 'Cancelled by customer in demo' },
      });
      addAutoLog('Order cancelled by the customer.', 'warn');
      setNotice({ kind: 'success', text: 'Order cancelled.' });
      await refreshOrder();
    } catch (err) {
      setNotice({ kind: 'error', text: errorText(err) });
    } finally {
      setCancelling(false);
    }
  }

  function openRecent(id) {
    if (id === activeOrderId) {
      refreshOrder();
      return;
    }
    setActiveOrderId(id);
  }

  // -------------------------------------------------------------------------
  // Grounded support
  // -------------------------------------------------------------------------
  const askQuestion = useCallback(async (raw) => {
    const q = String(raw || '').trim();
    const orderId = activeOrderRef.current;
    const token = tokenRef.current;
    if (!q || !orderId || !token) return;
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setThread((prev) => [{ id, q, loading: true, answer: null, error: null }, ...prev].slice(0, 6));
    setQuestion('');
    try {
      const { data } = await api('/api/support/ask', {
        method: 'POST',
        token,
        body: { order_id: orderId, question: q },
      });
      setThread((prev) =>
        prev.map((item) => (item.id === id ? { ...item, loading: false, answer: data } : item))
      );
    } catch (err) {
      setThread((prev) =>
        prev.map((item) =>
          item.id === id ? { ...item, loading: false, error: errorText(err) } : item
        )
      );
    }
  }, []);

  return (
    <main className="page demo-page">
      <section className="container demo-hero">
        <div>
          <span className="eyebrow">Interactive live demo</span>
          <h1>
            Order something. <span className="accent">Watch the system work.</span>
          </h1>
          <p>
            This page calls the <strong>real API</strong> — accounts, order placement, webhook
            payments, BullMQ dispatch, rider offers, SSE tracking and grounded support. No mocks in
            the browser: the demo kitchen and 4 eval riders are driven by an in-page autopilot using
            public endpoints.
          </p>
        </div>
        <div className="demo-hero-side">
          <ol className="demo-steps-mini">
            <li>
              <b>1</b> Sign in or create a customer account
            </li>
            <li>
              <b>2</b> Start the demo kitchen (1 restaurant + 4 riders)
            </li>
            <li>
              <b>3</b> Add food, place the order, pay (signed demo webhook)
            </li>
            <li>
              <b>4</b> Watch dispatch, rider movement, SSE and AI support live
            </li>
          </ol>
          <div className="row-actions">
            <button type="button" className="btn btn-ghost btn-small" onClick={resetDemoData}>
              Reset demo data
            </button>
            <a className="btn btn-ghost btn-small" href={apiUrl('/docs')}>
              API docs ↗
            </a>
          </div>
        </div>
      </section>

      <section className="container demo-grid">
        <div className="demo-col-left">
          {notice && (
            <div className={`notice notice-${notice.kind}`} role="status">
              <span>{notice.text}</span>
              <button type="button" aria-label="Dismiss notice" onClick={() => setNotice(null)}>
                ×
              </button>
            </div>
          )}

          {!session ? (
            <AuthPanel onAuthed={handleAuthed} />
          ) : (
            <section className="panel session-panel">
              <div className="session-row">
                <span className="avatar" aria-hidden="true">
                  {String(session.email || 'U').slice(0, 1).toUpperCase()}
                </span>
                <div>
                  <span className="panel-kicker">Signed in · customer</span>
                  <strong>{session.email}</strong>
                </div>
                <button type="button" className="btn btn-ghost btn-small" onClick={signOut}>
                  Sign out
                </button>
              </div>
            </section>
          )}

          <section className="panel kitchen-panel">
            <div className="panel-head">
              <div>
                <span className="panel-kicker">Step 2</span>
                <h2>Start the demo kitchen</h2>
              </div>
              {kitchen && <span className="ok-chip">● {kitchen.riders.length} riders online</span>}
            </div>
            {!session ? (
              <p className="panel-lede">Sign in first (step 1), then spin up a restaurant and riders.</p>
            ) : kitchen ? (
              <>
                <div className="kitchen-stats">
                  <div>
                    <span>Restaurant</span>
                    <strong>Eval Restaurant 1</strong>
                    <small className="mono">{shortId(kitchen.restaurantId, 10)}</small>
                  </div>
                  <div>
                    <span>Kitchen area</span>
                    <strong>
                      {kitchen.near.lat.toFixed(3)}, {kitchen.near.lng.toFixed(3)}
                    </strong>
                    <small>drop-off ≈ 1.6 km away</small>
                  </div>
                  <div>
                    <span>Riders</span>
                    <strong>{kitchen.riders.length} online</strong>
                    <small>capacity 4 each</small>
                  </div>
                </div>
                <p className="hint-line">
                  Seeded at {formatClock(kitchen.createdAt)}. Idle riders receive location heartbeats
                  from this page so the offline sweeper keeps them dispatchable.
                </p>
              </>
            ) : (
              <>
                <p className="panel-lede">
                  Calls <code>POST /api/eval/actors</code> to create a fresh restaurant, its default
                  menu and 4 online riders around a random point. Riders are indexed in Redis GEO and
                  ready for dispatch immediately.
                </p>
                <div className="row-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={setupKitchen}
                    disabled={kitchenBusy}
                  >
                    {kitchenBusy ? 'Seeding actors…' : 'Start demo kitchen →'}
                  </button>
                </div>
              </>
            )}
          </section>

          <section className="panel menu-panel">
            <div className="panel-head">
              <div>
                <span className="panel-kicker">Step 3</span>
                <h2>Pick your food</h2>
              </div>
              <span className="cart-chip">
                🛒 {cartCount} item{cartCount === 1 ? '' : 's'}
              </span>
            </div>
            <ul className="menu-list">
              {DEMO_MENU.map((item) => {
                const qty = cart[item.name] || 0;
                return (
                  <li key={item.name} className={qty > 0 ? 'menu-item in-cart' : 'menu-item'}>
                    <span className="menu-emoji" aria-hidden="true">
                      {item.emoji}
                    </span>
                    <div className="menu-info">
                      <strong>{item.name}</strong>
                      <small>{item.desc}</small>
                    </div>
                    <span className="menu-price">{formatMoney(item.price)}</span>
                    <div className="qty">
                      <button
                        type="button"
                        aria-label={`Remove one ${item.name}`}
                        onClick={() => changeQty(item.name, -1)}
                        disabled={qty === 0}
                      >
                        −
                      </button>
                      <span aria-live="polite">{qty}</span>
                      <button
                        type="button"
                        aria-label={`Add one ${item.name}`}
                        onClick={() => changeQty(item.name, 1)}
                      >
                        +
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
            <label className="field">
              <span>Delivery address</span>
              <input
                type="text"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                maxLength={200}
                placeholder="Flat, street, area"
              />
            </label>
            <div className="checkout-row">
              <div>
                <span className="checkout-label">Subtotal</span>
                <strong>{formatMoney(subtotal)}</strong>
                <small>Delivery fee, surge and total are computed by the server.</small>
              </div>
              <button
                type="button"
                className="btn btn-primary btn-big"
                onClick={placeOrder}
                disabled={!session || !kitchen || cartCount === 0 || placing}
              >
                {placing ? 'Placing your order…' : `Place order${cartCount ? ` · ${formatMoney(subtotal)}` : ''}`}
              </button>
            </div>
            {!session && <p className="hint-line">Sign in (step 1) to enable ordering.</p>}
            {session && !kitchen && <p className="hint-line">Start the demo kitchen (step 2) first.</p>}
            {orderError && <div className="inline-error">{orderError}</div>}
          </section>

          <section
            className={`panel pay-panel ${
              activeOrder && activeOrder.payment_status !== 'PAID' && activeOrder.status === 'PLACED'
                ? 'pay-pending-panel'
                : ''
            }`}
          >
            <div className="panel-head">
              <div>
                <span className="panel-kicker">Step 4</span>
                <h2>Payment</h2>
              </div>
              {activeOrder && (
                <span className="mono-chip">order {shortId(activeOrder.id, 8)}</span>
              )}
            </div>

            {!activeOrder ? (
              <p className="panel-lede">Place an order to unlock payment and dispatch.</p>
            ) : activeOrder.payment_status === 'PAID' ? (
              <div className="paid-box">
                <span className="paid-check" aria-hidden="true">
                  ✓
                </span>
                <div>
                  <strong>Payment received · {formatMoney(activeOrder.total)}</strong>
                  <small>
                    Paid at {formatClock(activeOrder.paid_at)}. The webhook applied PAID and{' '}
                    PLACED → ACCEPTED in one MongoDB transaction.
                  </small>
                </div>
              </div>
            ) : activeOrder.status === 'CANCELLED' ? (
              <p className="panel-lede">This order was cancelled before payment.</p>
            ) : (
              <>
                <div className="pay-amount">
                  <div>
                    <span>Amount due</span>
                    <strong>{formatMoney(activeOrder.total)}</strong>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary btn-big"
                    onClick={payOrder}
                    disabled={paying || !session}
                  >
                    {paying ? 'Processing payment…' : `Pay ${formatMoney(activeOrder.total)} (demo) →`}
                  </button>
                </div>
                <p className="hint-line">
                  Demo-only endpoint (<code>POST /api/web/demo/pay/:id</code>, enabled with{' '}
                  <code>ENABLE_EVAL_ACTORS=true</code>). It builds and signs a real HMAC-SHA256
                  webhook server-side with event id <code>evt_demo_{'<orderId>'}</code> — the
                  webhook secret never reaches the browser, and repeat calls are idempotent.
                </p>
                {orderError && <div className="inline-error">{orderError}</div>}
              </>
            )}
            {payError && <div className="inline-error">{payError}</div>}
          </section>

          <section className="panel recent-panel">
            <div className="panel-head">
              <div>
                <span className="panel-kicker">Saved in this browser</span>
                <h2>Recent orders</h2>
              </div>
              {recentOrders.length > 0 && (
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => setRecentOrders([])}
                >
                  Clear
                </button>
              )}
            </div>
            {recentOrders.length === 0 ? (
              <p className="panel-lede">Orders you place here are remembered locally so you can reopen them.</p>
            ) : (
              <ul className="recent-list">
                {recentOrders.map((o) => (
                  <li key={o.id}>
                    <button
                      type="button"
                      className={o.id === activeOrderId ? 'recent-item active' : 'recent-item'}
                      onClick={() => openRecent(o.id)}
                    >
                      <span className="mono">#{shortId(o.id, 8)}</span>
                      <span className="recent-items">{o.items || 'Order'}</span>
                      <span className="recent-meta">
                        {formatMoney(o.total)} · {o.status}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <p className="demo-footnote">
            The interactive demo needs <code>ENABLE_EVAL_ACTORS=true</code> in the server{' '}
            <code>.env</code>. The rest of the website works without it. Looking for raw endpoints?{' '}
            <a href={apiUrl('/docs')}>Open Swagger API docs</a>
            .
          </p>
        </div>

        <div className="demo-col-right">
          <LiveOrderPanel
            order={activeOrder}
            near={kitchen?.near || null}
            activeOrderId={activeOrderId}
            sseConnected={sseConnected}
            sseEvents={sseEvents}
            autopilotEnabled={autopilotEnabled}
            onToggleAutopilot={setAutopilotEnabled}
            autoPhase={autoPhase}
            autoLog={autoLog}
            onCancel={cancelOrder}
            cancelling={cancelling}
          />
          <SupportCard
            order={activeOrder}
            thread={thread}
            question={question}
            setQuestion={setQuestion}
            onAsk={askQuestion}
          />
        </div>
      </section>
    </main>
  );
}
