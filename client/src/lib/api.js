// Small browser API client + shared formatting helpers for the Tomato Live website.

// Base URL of the Tomato Live API. Empty in local dev and single-service mode
// (Vite proxies to :4000; Express serves the SPA from the same origin). Set
// VITE_API_BASE_URL (e.g. https://tomato-live-api.onrender.com) when the SPA is
// hosted separately from the backend (Vercel frontend + Render backend).
const RAW_API_BASE = import.meta.env.VITE_API_BASE_URL || '';
export const API_BASE = String(RAW_API_BASE).trim().replace(/\/+$/, '');

/** Resolves an API/docs/health path against VITE_API_BASE_URL, or keeps it same-origin. */
export function apiUrl(path) {
  if (!path) return path;
  if (/^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith('//')) return path;
  if (!API_BASE) return path;
  return `${API_BASE}${path.startsWith('/') ? path : `/${path}`}`;
}

export class ApiError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {number} status
   * @param {unknown} details
   * @param {string | null} requestId
   */
  constructor(code, message, status, details = null, requestId = null) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.details = details;
    this.requestId = requestId;
  }
}

/**
 * Calls the Tomato Live JSON API and unwraps the canonical error envelope.
 */
export async function api(path, { method = 'GET', token, body, headers = {}, signal } = {}) {
  const finalHeaders = { Accept: 'application/json', ...headers };
  if (token) finalHeaders.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    finalHeaders['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(apiUrl(path), { method, headers: finalHeaders, body: payload, signal });
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    const err = data && typeof data === 'object' ? data.error : null;
    throw new ApiError(
      err?.code || `HTTP_${res.status}`,
      err?.message || `Request failed with status ${res.status}`,
      res.status,
      err?.details ?? null,
      err?.request_id ?? res.headers.get('x-request-id')
    );
  }
  return { data, status: res.status, headers: res.headers };
}

export const KEYS = {
  session: 'tomato.session.v1',
  kitchen: 'tomato.kitchen.v1',
  orders: 'tomato.orders.v1',
  activeOrder: 'tomato.activeOrder.v1',
};

export function readJson(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

export function writeJson(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage may be unavailable (private mode) — the demo still works in memory */
  }
}

export function removeKey(key) {
  try {
    window.localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

// Mirrors DEFAULT_MENU in server/src/services/evalService.js so the demo kitchen
// and the order payload use the exact same item names and prices.
export const DEMO_MENU = [
  { name: 'Margherita Pizza', price: 299, emoji: '🍕', desc: 'Wood-fired, extra cheese, basil' },
  { name: 'Garlic Bread', price: 149, emoji: '🥖', desc: 'Buttery, toasted, herb dip' },
  { name: 'Tomato Pasta', price: 249, emoji: '🍝', desc: 'Arrabbiata sauce, fresh basil' },
  { name: 'Coke', price: 60, emoji: '🥤', desc: 'Chilled 300 ml can' },
];

export const STATUS_LABELS = {
  PLACED: 'Placed',
  ACCEPTED: 'Accepted',
  READY: 'Ready',
  PICKED_UP: 'Picked up',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};

export const DELAY_REASON_LABELS = {
  ON_TIME: 'On time',
  PAYMENT_PENDING: 'Payment pending',
  RESTAURANT_PREP_DELAY: 'Restaurant prep delay',
  NO_RIDER_AVAILABLE: 'No rider available',
  RIDER_OFFLINE: 'Rider offline',
  TRAFFIC_OR_DISTANCE: 'Traffic or distance',
  CANCELLED: 'Cancelled',
};

const inr = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function formatMoney(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '₹0.00';
  return inr.format(num);
}

export function shortId(id, tail = 6) {
  if (!id) return '—';
  const str = String(id);
  return str.length <= tail + 1 ? str : `…${str.slice(-tail)}`;
}

export function formatClock(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function formatEta(seconds) {
  if (seconds === null || seconds === undefined) return '—';
  const sec = Number(seconds);
  if (!Number.isFinite(sec)) return '—';
  if (sec <= 0) return 'now';
  if (sec < 60) return '<1 min';
  return `${Math.round(sec / 60)} min`;
}

export function clockNow() {
  return new Date().toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}
