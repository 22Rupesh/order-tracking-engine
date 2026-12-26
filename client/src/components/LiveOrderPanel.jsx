import MapView from './MapView.jsx';
import { STATUS_LABELS, formatClock, formatEta, formatMoney, shortId } from '../lib/api.js';

const FLOW = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'];

const PHASE_LABELS = {
  idle: 'Autopilot idle',
  paused: 'Autopilot paused',
  watching: 'Autopilot watching order…',
  'waiting-payment': 'Waiting for payment…',
  'kitchen-preparing': 'Kitchen is preparing your order…',
  dispatching: 'Matching a nearby rider…',
  'rider-assigned': 'Rider assigned — heading to kitchen',
  'rider-to-kitchen': 'Rider is reaching the kitchen',
  'on-the-way': 'Rider picked up — on the way to you',
  completed: 'Delivered — demo complete 🎉',
  cancelled: 'Order cancelled',
};

function eventLabel(ev) {
  if (!ev) return '';
  if (ev.type === 'STATUS_CHANGED') {
    const to = STATUS_LABELS[ev.to] || ev.to || '';
    const from = STATUS_LABELS[ev.from] || ev.from || '';
    return `Status ${from} → ${to}`;
  }
  if (ev.type === 'PAYMENT_RECEIVED') return 'Payment received';
  if (ev.type === 'OFFER_ACCEPTED') return 'Rider accepted the offer';
  if (ev.type === 'ORDER_BATCHED') return 'Order batched on a shared route';
  return String(ev.type || '').replace(/_/g, ' ').toLowerCase();
}

function eventDetail(ev) {
  if (!ev) return '';
  if (ev.reason) return String(ev.reason).replace(/_/g, ' ').toLowerCase();
  if (ev.type === 'OFFER_ACCEPTED' && ev.metadata?.batched) return 'batched';
  if (ev.actor_role) return `by ${ev.actor_role.replace('_', ' ')}`;
  return '';
}

export default function LiveOrderPanel({
  order,
  near,
  activeOrderId,
  sseConnected,
  sseEvents,
  autopilotEnabled,
  onToggleAutopilot,
  autoPhase,
  autoLog,
  onCancel,
  cancelling,
}) {
  if (!activeOrderId) {
    return (
      <section className="panel live-panel">
        <div className="panel-head">
          <div>
            <span className="panel-kicker">Right now</span>
            <h2>Live order</h2>
          </div>
        </div>
        <div className="empty-state">
          <div className="empty-emoji" aria-hidden="true">
            🛵💨
          </div>
          <h3>Nothing on the road yet</h3>
          <p>
            Sign in, start the demo kitchen, place an order and press <strong>Pay</strong>. The
            restaurant and riders will act by themselves and everything will stream in here live.
          </p>
        </div>
      </section>
    );
  }

  if (!order || order.id !== activeOrderId) {
    return (
      <section className="panel live-panel">
        <div className="panel-head">
          <div>
            <span className="panel-kicker">Order {shortId(activeOrderId, 8)}</span>
            <h2>Loading your live order…</h2>
          </div>
        </div>
        <div className="skeleton-lines">
          <span />
          <span />
          <span />
        </div>
      </section>
    );
  }

  const status = order.status;
  const cancelled = status === 'CANCELLED';
  const currentIndex = FLOW.indexOf(status);
  const rider = order.rider_location;

  return (
    <section className="panel live-panel">
      <div className="panel-head">
        <div>
          <span className="panel-kicker">Order {shortId(order.id, 8)}</span>
          <h2>
            <span className={`status-badge status-${status.toLowerCase()}`}>{STATUS_LABELS[status] || status}</span>
            <span className={`pay-chip pay-${String(order.payment_status).toLowerCase()}`}>
              {order.payment_status === 'PAID' ? 'Paid' : 'Payment pending'}
            </span>
          </h2>
        </div>
        <span className={`sse-pill ${sseConnected ? 'sse-on' : 'sse-off'}`}>
          <i aria-hidden="true" />
          {sseConnected ? 'SSE live' : 'SSE connecting…'}
        </span>
      </div>

      {cancelled ? (
        <div className="cancel-banner">
          <strong>Order cancelled</strong>
          <span>
            {order.cancel_reason || 'No reason given'} · {formatClock(order.cancelled_at)}
          </span>
        </div>
      ) : (
        <ol className="stepper" aria-label="Order progress">
          {FLOW.map((step, i) => {
            const state = i < currentIndex ? 'done' : i === currentIndex ? 'current' : 'todo';
            return (
              <li key={step} className={`step step-${state}`}>
                <span className="step-dot">{i < currentIndex ? '✓' : i + 1}</span>
                <span className="step-label">{STATUS_LABELS[step]}</span>
              </li>
            );
          })}
        </ol>
      )}

      <div className="order-metrics">
        <div className="metric">
          <span>Total</span>
          <strong>{formatMoney(order.total)}</strong>
          <small>
            Sub {formatMoney(order.subtotal)} · Fee {formatMoney(order.delivery_fee)} · Surge ×
            {Number(order.surge_multiplier ?? 1).toFixed(2)}
          </small>
        </div>
        <div className="metric">
          <span>Estimated arrival</span>
          <strong>
            {cancelled ? '—' : status === 'DELIVERED' ? 'Delivered' : formatEta(order.eta_seconds)}
          </strong>
          <small>
            {status === 'DELIVERED'
              ? `at ${formatClock(order.delivered_at)}`
              : order.eta_iso
                ? `by ${formatClock(order.eta_iso)}`
                : 'ETA appears once accepted'}
          </small>
        </div>
        <div className="metric">
          <span>Rider</span>
          <strong>{order.assigned_rider_id ? `…${String(order.assigned_rider_id).slice(-6)}` : 'Not assigned yet'}</strong>
          <small>
            {rider
              ? `Speed ${Math.round(Number(rider.speed_kmh || 0))} km/h · ${formatClock(rider.updated_at)}`
              : order.batch_group_id
                ? `Batch ${shortId(order.batch_group_id, 4)}`
                : 'Dispatch starts when READY'}
          </small>
        </div>
      </div>

      <MapView near={near} dropoff={order.dropoff} rider={rider} status={status} />

      <div className="autopilot-box">
        <div className="autopilot-head">
          <label className="switch-row">
            <input
              type="checkbox"
              checked={autopilotEnabled}
              onChange={(e) => onToggleAutopilot(e.target.checked)}
            />
            <span className="switch" aria-hidden="true" />
            <span>
              <strong>Demo autopilot</strong>
              <small>Kitchen + 4 eval riders act through the real API</small>
            </span>
          </label>
          <span className={`phase-pill phase-${String(autoPhase || 'idle').replace(/[^a-z-]/g, '')}`}>
            {PHASE_LABELS[autoPhase] || 'Autopilot on'}
          </span>
        </div>
        {!autopilotEnabled && (
          <p className="hint-line">
            Autopilot is paused — switch it back on to let the demo kitchen and riders advance this
            order automatically.
          </p>
        )}
        {autoLog.length > 0 && (
          <ul className="auto-log">
            {autoLog.map((entry) => (
              <li key={entry.id} className={`auto-log-${entry.kind}`}>
                <time>{entry.at}</time>
                <span>{entry.text}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="panel-columns">
        <div>
          <h3 className="subhead">Audit timeline</h3>
          <ul className="event-list">
            {(order.events || []).slice(-10).map((ev) => (
              <li key={ev.id} className={`event-item event-${String(ev.type).toLowerCase()}`}>
                <i aria-hidden="true" />
                <div>
                  <span className="event-title">{eventLabel(ev)}</span>
                  <small>
                    {formatClock(ev.created_at)}
                    {eventDetail(ev) ? ` · ${eventDetail(ev)}` : ''}
                  </small>
                </div>
              </li>
            ))}
            {(!order.events || order.events.length === 0) && (
              <li className="event-empty">Events appear as the order moves through the state machine.</li>
            )}
          </ul>
        </div>
        <div>
          <h3 className="subhead">SSE wire</h3>
          <ul className="sse-feed">
            {sseEvents.map((ev) => (
              <li key={ev.id}>
                <span className={`sse-type sse-type-${ev.type}`}>{ev.type}</span>
                <span className="sse-detail">{ev.detail}</span>
                <time>{ev.at}</time>
              </li>
            ))}
            {sseEvents.length === 0 && (
              <li className="event-empty">Listening to /api/orders/:id/track…</li>
            )}
          </ul>
        </div>
      </div>

      {(status === 'PLACED' || status === 'ACCEPTED') && (
        <div className="cancel-row">
          <button
            type="button"
            className="btn btn-ghost btn-danger btn-small"
            onClick={onCancel}
            disabled={cancelling}
          >
            {cancelling ? 'Cancelling…' : 'Cancel order'}
          </button>
          <span className="hint-inline">Customers can cancel while the order is PLACED or ACCEPTED.</span>
        </div>
      )}
    </section>
  );
}
