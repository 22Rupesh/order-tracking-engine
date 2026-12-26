import { useEffect, useState } from 'react';
import { apiUrl } from '../lib/api.js';

/**
 * Polls GET /healthz (from the configured API origin when hosted separately).
 */
export default function HealthPill() {
  const [state, setState] = useState({ status: 'loading', data: null });

  useEffect(() => {
    let cancelled = false;
    let timer = null;
    const check = async () => {
      try {
        const res = await fetch(apiUrl('/healthz'), { headers: { Accept: 'application/json' } });
        const data = await res.json().catch(() => null);
        if (cancelled) return;
        setState({ status: res.ok && data?.status === 'ok' ? 'ok' : 'warn', data });
      } catch {
        if (!cancelled) setState({ status: 'down', data: null });
      } finally {
        if (!cancelled) timer = setTimeout(check, 20000);
      }
    };
    check();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, []);

  const label =
    state.status === 'ok'
      ? 'All systems live'
      : state.status === 'loading'
        ? 'Checking system…'
        : state.status === 'warn'
          ? 'System degraded'
          : 'API offline';
  const title = state.data
    ? `mongo: ${state.data.mongo} · redis: ${state.data.redis} · workers: ${state.data.workers}`
    : 'GET /healthz';

  return (
    <span className={`health-pill health-${state.status}`} title={title}>
      <span className="health-dot" aria-hidden="true" />
      <span className="health-text">{label}</span>
    </span>
  );
}
